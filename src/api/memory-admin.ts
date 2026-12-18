import { open, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { agent, audit, issue, sha } from './auth.js'
import { env } from './config.js'
import { first, id, pool, rows, write } from './db.js'
import { idempotent } from './domain.js'
import { adminScope, memoryAgents, memoryScope } from './memory-policy.js'
import { agentId, missing, param, parse, Problem, strict } from './problem.js'

const base = '/api/v1/agent/memory-admin/credentials'
const memoryOnly = `JSON_LENGTH(c.scopes)=1 AND JSON_CONTAINS(c.scopes,'"agent:memory"')`
const active = 'c.revoked_at IS NULL AND c.expires_at>UTC_TIMESTAMP(6)'
const empty = strict({})
async function administrator(req: FastifyRequest, reply: FastifyReply) {
  const actor = await agent(req, reply, adminScope)
  if (actor.id !== 'memory-admin') throw new Problem(403, 'forbidden_scope')
  parse(empty, req.query)
  parse(empty, req.body ?? {})
  return actor
}

export function memoryAdminRoutes(app: FastifyInstance) {
  const directory = env.MEMORY_ADMIN_OUTBOX
  if (!directory) return
  app.get(base, async (req, reply) => {
    const actor = await administrator(req, reply)
    const credentials = await rows(pool, `SELECT c.id credentialId,c.agent_id agentId,c.expires_at expiresAt,
      c.created_at createdAt,c.last_used_at lastUsedAt,c.revoked_at revokedAt
      FROM agent_credentials c JOIN agents a ON a.id=c.agent_id
      WHERE a.owner_user_id=? AND a.id IN (?) AND ${memoryOnly} ORDER BY c.created_at DESC`, [actor.ownerId, memoryAgents])
    await audit(pool, 'agent', actor.id, 'memory.credentials', 'allowed')
    return { credentials }
  })

  app.post(base + '/:agentId/rotate', async (req, reply) => {
    const actor = await administrator(req, reply)
    const target = parse(agentId, (req.params as { agentId: string }).agentId)
    if (!memoryAgents.includes(target)) throw new Problem(403, 'forbidden_scope')
    const result = await idempotent(req, actor, async db => {
      if (!await first(db, `SELECT id FROM agents WHERE id=? AND owner_user_id=? AND enabled=1
        AND delivery_mode<>'manual' FOR UPDATE`, [target, actor.ownerId])) throw missing()
      const current = await rows<{ id: string }>(db, `SELECT c.id FROM agent_credentials c
        WHERE c.agent_id=? AND ${memoryOnly} AND ${active} FOR UPDATE`, [target])
      if (current.length >= 2) throw new Problem(409, 'credential_limit')
      if (await first(db, `SELECT id FROM audit_logs WHERE action='memory.token_rotate' AND outcome='allowed'
        AND created_at>UTC_TIMESTAMP(6)-INTERVAL 1 DAY AND JSON_VALUE(detail,'$.agentId')=?`, [target])) {
        throw new Problem(429, 'rotation_rate_limited')
      }
      const credentialId = id()
      const deliveryFile = target + '-' + credentialId + '.token'
      const token = 'aw_' + target + '_' + issue()
      const hash = sha(token)
      await write(db, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 180 DAY)`,
      [credentialId, target, 'aw_' + target + '_' + hash.slice(0, 8), hash, JSON.stringify([memoryScope])])
      const info = await first<{ expiresAt: Date }>(db, 'SELECT expires_at expiresAt FROM agent_credentials WHERE id=?', [credentialId])
      await audit(db, 'agent', actor.id, 'memory.token_rotate', 'allowed', credentialId, { agentId: target })
      // Never retry filesystem effects on deadlock. An orphan after rollback is not a valid credential.
      if (!isAbsolute(directory) || (process.platform !== 'win32' && ((await stat(directory)).mode & 0o077))) {
        throw new Problem(503, 'unsafe_outbox')
      }
      const handle = await open(join(directory, deliveryFile), 'wx', 0o600)
      try { await handle.writeFile(token + '\n'); await handle.sync() } finally { await handle.close() }
      return { status: 201, body: { credentialId, agentId: target, deliveryFile, expiresAt: info!.expiresAt } }
    }, false)
    return reply.code(result.status).send(result.body)
  })

  app.post(base + '/:credentialId/revoke', async (req, reply) => {
    const actor = await administrator(req, reply)
    const credentialId = param(req, 'credentialId')
    const result = await idempotent(req, actor, async db => {
      const old = await first<{ agentId: string }>(db, `SELECT c.agent_id agentId FROM agent_credentials c
        JOIN agents a ON a.id=c.agent_id WHERE c.id=? AND a.id IN (?) AND a.owner_user_id=?
        AND ${memoryOnly} AND c.revoked_at IS NULL FOR UPDATE`, [credentialId, memoryAgents, actor.ownerId])
      if (!old) throw missing()
      if (!await first(db, `SELECT c.id FROM agent_credentials c JOIN agent_credentials prior ON prior.id=?
        WHERE c.agent_id=? AND ${memoryOnly} AND ${active} AND c.created_at>prior.created_at
        AND c.last_used_at IS NOT NULL FOR UPDATE`, [credentialId, old.agentId])) throw new Problem(409, 'replacement_unused')
      await write(db, 'UPDATE agent_credentials SET revoked_at=UTC_TIMESTAMP(6) WHERE id=?', [credentialId])
      await audit(db, 'agent', actor.id, 'memory.token_revoke', 'allowed', credentialId, old)
      return { status: 200, body: { credentialId, revoked: true } }
    })
    return reply.code(result.status).send(result.body)
  })
}
