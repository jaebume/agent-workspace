import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { agent, audit, markUsed, sha, user } from './auth.js'
import { first, id, pool, rows, write } from './db.js'
import type { Db } from './db.js'
import { idempotent } from './domain.js'
import { missing, parse, Problem, strict } from './problem.js'
import { coreMemoryNames, memoryAgents, memoryLimits, memoryScope, validName, secretLines } from './memory-policy.js'

const base = '/api/v1/agent/memory'
const version = z.number().int().positive().max(4294967295)
const numberParam = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(version)
const history = strict({ before: numberParam.optional(), version: numberParam.optional() })
const empty = strict({})
const tag = (n: number) => '"v' + n + '"'
const links = {
  core: base + '/docs?include=content&set=core', trash: base + '/docs?set=trash',
  history: base + '/versions/{name}', restore: base + '/restore/{name}', shared: base + '/shared',
}
const documentLinks = (name: string) => ({
  self: base + '/docs/' + name, history: base + '/versions/' + name, restore: base + '/restore/' + name,
})
const hints = (version: number, bytes: number) => ({ etag: tag(version), sizeWarning: bytes >= memoryLimits.warnAtBytes })
type Actor = Awaited<ReturnType<typeof agent>>
type Meta = {
  ownerAgentId: string; name: string; version: number; operation: string; restoredFrom: number | null
  sizeBytes: number; sha256: string | null; updatedAt: Date
}
type Full = Meta & { content: string | null }
const columns = `d.agent_id ownerAgentId,d.name,v.version,v.operation,v.restored_from restoredFrom,
  v.size_bytes sizeBytes,v.sha256,v.created_at updatedAt`
const current = `FROM agent_memory_docs d JOIN agent_memory_versions v ON v.doc_id=d.id AND v.version=d.current_version`
const own = 'd.agent_id=? AND d.owner_user_id=?'
const shared = `JOIN agents a ON a.id=d.agent_id AND a.owner_user_id=d.owner_user_id
  WHERE d.owner_user_id=? AND a.enabled=1 AND a.delivery_mode<>'manual' AND a.id IN (?)
    AND d.name LIKE 'shared/%' AND d.deleted=0`
function view(row: Meta) {
  return { ...row, ...hints(row.version, row.sizeBytes), shared: row.name.startsWith('shared/'),
    state: row.operation === 'delete' ? 'deleted' : 'active', untrusted: true }
}
const personal = (row: Meta) => ({ ...view(row), links: documentLinks(row.name) })
function nameOf(req: FastifyRequest, prefix = '') {
  const name = prefix + (req.params as Record<string, string>)['*']
  if (!validName(name) || /%|\\/.test(req.url.split('?')[0])) throw new Problem(400, 'invalid_memory_name')
  if (secretLines(name).length) throw new Problem(422, 'secret_detected')
  return name
}
async function authorize(req: FastifyRequest, reply: FastifyReply) {
  const actor = await agent(req, reply, memoryScope)
  if (!memoryAgents.includes(actor.id)) throw new Problem(403, 'forbidden_scope')
  return actor
}
async function checkContent(content: string, actor: Actor) {
  if (Buffer.byteLength(content) > memoryLimits.maxBytes) throw new Problem(413, 'memory_doc_too_large')
  if (!content.trim() || !content.isWellFormed()) throw new Problem(400, 'invalid_content')
  const lines = secretLines(content)
  if (lines.length) {
    await audit(pool, 'agent', actor.id, 'memory.secret_rejected', 'denied', undefined, { lines })
    throw new Problem(422, 'secret_detected', 'secret_detected', { lines })
  }
}

function condition(req: FastifyRequest) {
  const match = req.headers['if-match']
  const create = req.headers['if-none-match']
  if (match === undefined && create === undefined) throw new Problem(428, 'precondition_required')
  if (req.method === 'PUT' && match === undefined && create === '*') return 0
  if (create !== undefined || !match || !/^"v[1-9]\d{0,9}"$/.test(match)) throw new Problem(400, 'invalid_precondition')
  return Number(match.slice(2, -1))
}

async function lockWriter(db: Db, actor: Actor, reply: FastifyReply) {
  // Lock even for first writes: two distinct names must not both claim the last available slot.
  if (!await first(db, `SELECT id FROM agents WHERE id=? AND owner_user_id=? AND enabled=1
    AND delivery_mode<>'manual' FOR UPDATE`, [actor.id, actor.ownerId])) throw new Problem(403, 'forbidden_scope')
  if (!await first(db, `SELECT id FROM agent_credentials WHERE id=? AND agent_id=? AND revoked_at IS NULL
    AND expires_at>UTC_TIMESTAMP(6) AND JSON_LENGTH(scopes)=1 AND JSON_CONTAINS(scopes,'"agent:memory"') FOR UPDATE`,
  [actor.credentialId, actor.id])) throw new Problem(401, 'invalid_token')
  const limit = await first<{ wait: number }>(db, `SELECT 3601-TIMESTAMPDIFF(SECOND,created_at,UTC_TIMESTAMP(6)) wait
    FROM agent_memory_versions WHERE credential_id=? AND created_at>UTC_TIMESTAMP(6)-INTERVAL 1 HOUR
    ORDER BY created_at DESC LIMIT 1 OFFSET 29`, [actor.credentialId])
  if (limit) {
    reply.header('Retry-After', String(limit.wait))
    throw new Problem(429, 'memory_write_rate_limited')
  }
}

async function change(req: FastifyRequest, reply: FastifyReply) {
  const actor = await authorize(req, reply)
  const name = nameOf(req)
  parse(empty, req.query)
  const expected = condition(req)
  const operation = req.method === 'PUT' ? 'put' : req.method === 'POST' ? 'restore' : 'delete'
  const input = operation === 'put' ? parse(strict({ content: z.string() }), req.body).content : null
  const source = operation === 'restore' ? parse(strict({ version }), req.body).version : null
  if (operation === 'delete' && req.body !== undefined) throw new Problem(400, 'invalid_request')
  if (input !== null) await checkContent(input, actor)
  const result = await idempotent(req, actor, async db => {
    await lockWriter(db, actor, reply)
    const doc = await first<{ id: string; version: number; deleted: number; sha256: string | null }>(db,
      `SELECT d.id,v.version,d.deleted,v.sha256 ${current} WHERE ${own} AND d.name=? FOR UPDATE`, [actor.id, actor.ownerId, name])
    const previous = doc?.version ?? 0
    if (previous !== expected) throw new Problem(412, 'version_conflict', 'version_conflict', { currentVersion: previous })
    if (doc?.deleted && !source) throw new Problem(409, 'memory_deleted')
    const docId = doc?.id ?? id()
    let content = input
    if (source) {
      const original = await first<{ content: string | null }>(db,
        'SELECT content FROM agent_memory_versions WHERE doc_id=? AND version=?', [docId, source])
      if (!original) throw new Problem(404, 'version_not_found')
      if (original.content === null) throw new Problem(409, 'deleted_version')
      content = original.content
      await checkContent(content, actor)
    }
    const hash = content === null ? null : sha(content)
    const sizeBytes = content === null ? 0 : Buffer.byteLength(content)
    const meta = { ownerAgentId: actor.id, name, sizeBytes, sha256: hash }
    if (operation === 'put' && doc?.sha256 === hash) return { status: 200, body: { ...meta, version: previous, created: false } }
    if ((!doc || doc.deleted) && await first(db, `SELECT id FROM agent_memory_docs
      WHERE agent_id=? AND deleted=0 LIMIT 1 OFFSET ?`, [actor.id, memoryLimits.maxActiveDocs - 1])) throw new Problem(409, 'memory_doc_limit')
    if (!doc) await write(db, 'INSERT INTO agent_memory_docs (id,agent_id,owner_user_id,name) VALUES (?,?,?,?)',
      [docId, actor.id, actor.ownerId, name])
    const next = previous + 1
    await write(db, `INSERT INTO agent_memory_versions
      (doc_id,version,operation,restored_from,content,size_bytes,sha256,credential_id) VALUES (?,?,?,?,?,?,?,?)`,
    [docId, next, operation, source, content, sizeBytes, hash, actor.credentialId])
    await write(db, 'UPDATE agent_memory_docs SET current_version=?,deleted=? WHERE id=?', [next, operation === 'delete' ? 1 : 0, docId])
    await audit(db, 'agent', actor.id, 'memory.' + operation, 'allowed', docId,
      { name, fromVersion: previous, toVersion: next, restoredFrom: source, sizeBytes })
    return { status: doc ? 200 : 201, body: { ...meta, version: next, created: !doc } }
  })
  const body = { ...result.body, ...hints(result.body.version, result.body.sizeBytes) }
  return reply.code(result.status).header('ETag', body.etag).send(body)
}

export function memoryRoutes(app: FastifyInstance) {
  app.get('/api/v1/memory', async (req, reply) => {
    const owner = await user(req, reply)
    if (owner.role !== 'owner') throw new Problem(403, 'forbidden_scope')
    const args = [owner.id, memoryAgents]
    const [agents, credentials, docs] = await Promise.all([
      rows(pool, `SELECT id,display_name name,enabled,delivery_mode mode FROM agents
        WHERE owner_user_id=? AND id IN (?) ORDER BY id`, args),
      rows(pool, `SELECT c.agent_id agentId,c.expires_at expiresAt,c.last_used_at lastUsedAt FROM agent_credentials c
        JOIN agents a ON a.id=c.agent_id WHERE a.owner_user_id=? AND a.id IN (?)
        AND c.revoked_at IS NULL AND c.expires_at>UTC_TIMESTAMP(6) AND JSON_LENGTH(c.scopes)=1
        AND JSON_CONTAINS(c.scopes,'"agent:memory"') ORDER BY c.expires_at`, args),
      rows<Meta>(pool, `SELECT ${columns} ${current} JOIN agents a ON a.id=d.agent_id AND a.owner_user_id=d.owner_user_id
        WHERE d.owner_user_id=? AND d.agent_id IN (?) ORDER BY v.created_at DESC`, args),
    ])
    return { agents, credentials, docs: docs.map(view) }
  })
  app.get(base + '/docs', async (req, reply) => {
    const actor = await authorize(req, reply)
    const { includeDeleted, include, set } = parse(strict({
      includeDeleted: z.literal('1').optional(), include: z.literal('content').optional(),
      set: z.enum(['core', 'trash']).optional(),
    }), req.query)
    if (set && includeDeleted) throw new Problem(400, 'invalid_request')
    // One statement gives a consistent snapshot. Core must distinguish tombstones from never-created docs.
    const filter = set === 'core' ? 'AND d.name IN (?)' : set === 'trash' ? 'AND d.deleted=1'
      : includeDeleted ? '' : 'AND d.deleted=0'
    const args = [actor.id, actor.ownerId, ...(set === 'core' ? [coreMemoryNames] : [])]
    const list = await rows<Meta>(pool, `SELECT ${columns}${include ? ',v.content' : ''} ${current}
      WHERE ${own} ${filter} ORDER BY d.name`, args)
    const docs = set === 'core' ? coreMemoryNames.map(name => {
      const row = list.find(d => d.name === name)
      return row ? personal(row) : { ownerAgentId: actor.id, name, state: 'missing', untrusted: true,
        links: documentLinks(name), ...(include ? { content: null } : {}) }
    }) : list.map(personal)
    await markUsed(actor.credentialId)
    return { ownerAgentId: actor.id, docs, links, limits: memoryLimits, archivePattern: 'archive/YYYY-MM.md' }
  })
  app.get(base + '/docs/*', async (req, reply) => {
    const actor = await authorize(req, reply)
    parse(empty, req.query)
    const row = await first<Full>(pool, `SELECT ${columns},v.content ${current} WHERE ${own} AND d.name=?`,
      [actor.id, actor.ownerId, nameOf(req)])
    if (!row) throw new Problem(404, 'memory_not_found', 'memory_not_found', { ownerAgentId: actor.id })
    await markUsed(actor.credentialId)
    reply.header('ETag', tag(row.version))
    return personal(row)
  })
  app.put(base + '/docs/*', change)
  app.delete(base + '/docs/*', change)
  app.post(base + '/restore/*', change)
  app.get(base + '/versions/*', async (req, reply) => {
    const actor = await authorize(req, reply)
    const { version, before } = parse(history, req.query)
    const args = [actor.id, actor.ownerId, nameOf(req)]
    const from = `FROM agent_memory_docs d JOIN agent_memory_versions v ON v.doc_id=d.id WHERE ${own} AND d.name=?`
    if (version) {
      if (before) throw new Problem(400, 'invalid_request')
      const row = await first<Full>(pool, `SELECT ${columns},v.content ${from} AND v.version=?`, [...args, version])
      if (!row) throw new Problem(404, 'version_not_found')
      return view(row)
    }
    const list = await rows<Meta>(pool, `SELECT ${columns} ${from} AND v.version<? ORDER BY v.version DESC LIMIT 20`,
      [...args, before ?? 4294967296])
    return { versions: list.map(view) }
  })
  app.get(base + '/shared', async (req, reply) => {
    const actor = await authorize(req, reply)
    parse(empty, req.query)
    const list = await rows<Meta>(pool, `SELECT ${columns} ${current} ${shared} ORDER BY d.agent_id,d.name`,
      [actor.ownerId, memoryAgents])
    return { docs: list.map(view) }
  })
  app.get(base + '/shared/:agentId/*', async (req, reply) => {
    const actor = await authorize(req, reply)
    parse(empty, req.query)
    const owner = (req.params as { agentId: string }).agentId
    if (!memoryAgents.includes(owner)) throw missing()
    const row = await first<Full>(pool, `SELECT ${columns},v.content ${current} ${shared} AND d.agent_id=? AND d.name=?`,
      [actor.ownerId, memoryAgents, owner, nameOf(req, 'shared/')])
    if (!row) throw missing()
    if (actor.id !== owner) await audit(pool, 'agent', actor.id, 'memory.read_shared', 'allowed', owner, { name: row.name, version: row.version })
    return view(row)
  })
}
