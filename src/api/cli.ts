import { open as openFile, readFile, readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Secret } from 'otpauth'
import { generateVAPIDKeys } from 'web-push'
import { z } from 'zod'
import { audit, issue, mac, open, passwordHash, seal, sha, totp } from './auth.js'
import { env } from './config.js'
import { direct, first, id, pool, transaction, write } from './db.js'
import type { Db } from './db.js'
import { agentId, parse, strict, text } from './problem.js'
import { memoryAgents, memoryScope, adminScope } from './memory-policy.js'

const seedInput = strict({
  agents: z.array(strict({ id: agentId, name: text(100), adapter: z.enum(['openclaw', 'http_bridge', 'manual', 'mock']),
    mode: z.enum(['realtime', 'scheduled', 'manual']), scheduleHint: text(100).optional(), ttlSec: z.number().int().min(60).max(604800).default(86400) })),
  projects: z.array(strict({
    name: text(200), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/), description: text(2000).optional(),
    rooms: z.array(strict({ title: text(200), kind: z.enum(['dm', 'project']).default('project'), agentIds: z.array(agentId) })),
  })),
})
async function migrate() {
  if (env.DB_USER !== 'aw_migrate') throw Error('Migration requires DB_USER=aw_migrate')
  const db = await direct(true)
  const lockName = 'agent-workspace:' + env.DB_NAME
  try {
    const lock = await db.query<{ acquired: number }[]>('SELECT GET_LOCK(?,5) acquired', [lockName])
    if (Number(lock[0]?.acquired) !== 1) throw Error('Migration or backup in progress')
    await db.query(`CREATE TABLE IF NOT EXISTS aw_schema_migrations (
      name VARCHAR(100) PRIMARY KEY, checksum CHAR(64) NOT NULL, applied_at DATETIME(6) NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
    const folder = resolve('db/migrations')
    for (const name of (await readdir(folder)).filter(name => /^\d{4}-[\w-]+\.sql$/.test(name)).sort()) {
      const sql = await readFile(join(folder, name), 'utf8')
      const checksum = sha(sql.replace(/\r\n/g, '\n'))
      const before = (await db.query<{ checksum: string; applied_at: Date | null }[]>(
        'SELECT checksum,applied_at FROM aw_schema_migrations WHERE name=?', [name]))[0]
      if (before) {
        if (!before.applied_at || before.checksum !== checksum) throw Error('Migration requires operator review: ' + name)
        continue
      }
      await db.query('INSERT INTO aw_schema_migrations (name,checksum) VALUES (?,?)', [name, checksum])
      await db.query(sql)
      await db.query('UPDATE aw_schema_migrations SET applied_at=UTC_TIMESTAMP(6) WHERE name=?', [name])
      console.log('Applied ' + name)
    }
  } finally {
    await db.end()
  }
}
async function outputFile(filename: string, action: (handle: Awaited<ReturnType<typeof openFile>>) => Promise<void>) {
  if (!filename) throw Error('A private output path is required')
  const handle = await openFile(filename, 'wx', 0o600)
  try { await action(handle) } finally { await handle.close() }
}
async function owner(db: Db) {
  const info = await first<{ id: string }>(db, "SELECT id FROM users WHERE role='owner' AND disabled_at IS NULL LIMIT 1")
  if (!info) throw Error('Create an owner first')
  return info.id
}
async function verifyOwner(db: Db, codeFile: string) {
  const userId = await owner(db)
  const code = (await readFile(codeFile, 'utf8')).trim()
  const settings = await first<{ secret_ciphertext: string; last_step: bigint }>(db,
    'SELECT secret_ciphertext,last_step FROM user_mfa WHERE user_id=? FOR UPDATE', [userId])
  if (!settings) throw Error('Owner TOTP enrollment missing')
  const timestamp = Date.now()
  const offset = totp(open(settings.secret_ciphertext)).validate({ token: code, window: 1, timestamp })
  const step = Math.floor(timestamp / 30000) + (offset ?? 0)
  if (offset === null || step <= Number(settings.last_step)) throw Error('TOTP invalid or already used')
  await write(db, 'UPDATE user_mfa SET last_step=? WHERE user_id=?', [step, userId])
  return userId
}
async function bootstrap(login: string, display: string, passwordFile: string, target: string) {
  const subject = parse(z.string().regex(/^[a-zA-Z0-9_.@-]{3,64}$/), login).toLowerCase()
  const name = parse(text(100), display)
  const password = parse(z.string().min(14).max(512), (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, ''))
  const hash = await passwordHash(password)
  const secret = new Secret({ size: 20 }).base32
  const codes = Array.from({ length: 10 }, () => randomBytes(10).toString('hex'))
  await outputFile(target, async handle => {
    await transaction(async db => {
      await first(db, 'SELECT id FROM claim_gate WHERE id=1 FOR UPDATE')
      if (await first(db, "SELECT id FROM users WHERE role='owner' LIMIT 1")) throw Error('Owner already initialized')
      const userId = id()
      await write(db, "INSERT INTO users (id,display_name,role) VALUES (?,?,'owner')", [userId, name])
      await write(db, "INSERT INTO user_identities (provider,subject,user_id,password_hash) VALUES ('local',?,?,?)", [subject, userId, hash])
      await write(db, 'INSERT INTO user_mfa (user_id,secret_ciphertext) VALUES (?,?)', [userId, seal(secret)])
      for (const code of codes) await write(db, 'INSERT INTO recovery_codes (user_id,code_hash) VALUES (?,?)', [userId, mac('recovery:' + code)])
      await handle.writeFile(JSON.stringify({ login: subject, totpUri: totp(secret, subject).toString(), recoveryCodes: codes }, null, 2))
      await handle.sync()
    }, false)
  })
  console.log('Owner created. Enrollment stored in ' + basename(target))
}
async function seed(filename: string) {
  const data = parse(seedInput, JSON.parse(await readFile(filename, 'utf8')))
  if (data.agents.some(a => (a.mode === 'manual') !== (a.adapter === 'manual'))) throw Error('Manual mode requires the manual adapter')
  await transaction(async db => {
    await first(db, 'SELECT id FROM claim_gate WHERE id=1 FOR UPDATE')
    const ownerId = await owner(db)
    for (const agent of data.agents) {
      await write(db, `INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode,schedule_hint,default_job_ttl_sec,verification)
        VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id`,
      [agent.id, agent.name, ownerId, agent.adapter, agent.mode, agent.scheduleHint ?? null, agent.ttlSec,
        agent.adapter === 'mock' ? 'mock' : 'unverified'])
    }
    for (const project of data.projects) {
      await write(db, `INSERT INTO projects (id,owner_user_id,slug,name,description) VALUES (?,?,?,?,?)
        ON DUPLICATE KEY UPDATE id=id`, [id(), ownerId, project.slug, project.name, project.description ?? null])
      const row = (await first<{ id: string }>(db, 'SELECT id FROM projects WHERE slug=? AND owner_user_id=?', [project.slug, ownerId]))!
      for (const room of project.rooms) {
        const previous = await first<{ id: string }>(db, 'SELECT id FROM rooms WHERE project_id=? AND title=? AND kind=?', [row.id, room.title, room.kind])
        if (previous) continue
        const roomId = id()
        await write(db, 'INSERT INTO rooms (id,project_id,kind,title) VALUES (?,?,?,?)', [roomId, row.id, room.kind, room.title])
        await write(db, "INSERT INTO room_members (room_id,principal_type,principal_id) VALUES (?,'user',?)", [roomId, ownerId])
        for (const member of new Set(room.agentIds)) {
          if (!(await first(db, 'SELECT id FROM agents WHERE id=? AND owner_user_id=?', [member, ownerId]))) throw Error('Unrecognized room member')
          await write(db, "INSERT INTO room_members (room_id,principal_type,principal_id) VALUES (?,'agent',?)", [roomId, member])
        }
      }
    }
  })
  console.log('Seed loaded')
}
async function tokenCreate(agent: string, codeFile: string, target: string, lifetime: string, purpose: 'chat' | 'relay' | 'memory' | 'admin' = 'chat') {
  const grant = parse(agentId, agent)
  const relay = purpose === 'relay'
  const memory = purpose === 'memory' || purpose === 'admin'
  if (purpose === 'memory' && !memoryAgents.includes(grant)) throw Error('Not a memory target')
  if (purpose === 'admin' && grant !== 'memory-admin') throw Error('Not the memory administrator')
  if (relay && grant !== env.AW_OWNER_NOTIFY_AGENT_ID) throw Error('Agent is not configured as the owner notification relay')
  const days = parse(z.coerce.number().int().min(1).max(memory ? 180 : 365), lifetime ?? (memory ? '180' : '90'))
  await outputFile(target, async handle => {
    await transaction(async db => {
      const ownerId = await verifyOwner(db, codeFile)
      if (!(await first(db, "SELECT id FROM agents WHERE id=? AND owner_user_id=? AND enabled=1 AND delivery_mode<>'manual' FOR UPDATE", [grant, ownerId]))) {
        throw Error('Agent is unavailable')
      }
      const token = 'aw_' + grant + '_' + issue()
      const credentialId = id()
      const scopes = memory ? [purpose === 'admin' ? adminScope : memoryScope] : relay ? ['agent:owner-notify'] : ['agent:inbox', 'agent:run']
      if (memory && await first(db, `SELECT id FROM agent_credentials WHERE agent_id=? AND revoked_at IS NULL
        AND expires_at>UTC_TIMESTAMP(6) AND JSON_CONTAINS(scopes,?) LIMIT 1 OFFSET 1`, [grant, JSON.stringify(scopes[0])])) {
        throw Error('Two active memory credentials already exist')
      }
      await write(db, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL ? DAY)`,
      [credentialId, grant, ('aw_' + grant).slice(0, 23) + '_' + sha(token).slice(0, 8), sha(token), JSON.stringify(scopes), days])
      await audit(db, 'user', ownerId, memory ? 'memory.token_issue' : 'agent.token_issue', 'allowed', credentialId, memory ? { grant, days, scopes } : undefined)
      await handle.writeFile(token + '\n')
      await handle.sync()
      console.log('Credential ID ' + credentialId)
    }, false)
  })
}
async function tokenRevoke(credential: string, codeFile: string) {
  await transaction(async db => {
    const ownerId = await verifyOwner(db, codeFile)
    const updated = await write(db, `UPDATE agent_credentials c JOIN agents a ON a.id=c.agent_id SET c.revoked_at=UTC_TIMESTAMP(6)
      WHERE c.id=? AND a.owner_user_id=? AND c.revoked_at IS NULL`, [credential, ownerId])
    if (!updated.affectedRows) throw Error('Active credential not found')
    await audit(db, 'user', ownerId, 'agent.token_revoke', 'allowed', credential)
  })
  console.log('Credential revoked')
}
async function enablePost(list: string, codeFile: string) {
  const grants = parse(z.array(agentId).min(1).max(20), list.split(','))
  if (new Set(grants).size !== grants.length) throw Error('Duplicate agent')
  const result = await transaction(async db => {
    const ownerId = await verifyOwner(db, codeFile)
    const changed = []
    for (const grant of grants) {
      if (!(await first(db, "SELECT id FROM agents WHERE id=? AND owner_user_id=? AND enabled=1 AND delivery_mode<>'manual' FOR UPDATE", [grant, ownerId]))) throw Error('Agent unavailable')
      const credentials = await db.query<{ id: string; scopes: string[] }[]>(`SELECT id,scopes FROM agent_credentials
        WHERE agent_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(6)
        AND JSON_CONTAINS(scopes,'"agent:inbox"')
        AND JSON_CONTAINS(scopes,'"agent:run"')
        AND NOT JSON_CONTAINS(scopes,'"agent:review"')
        AND NOT JSON_CONTAINS(scopes,'"agent:owner-notify"')
        AND NOT JSON_CONTAINS(scopes,'"agent:memory"')
        AND NOT JSON_CONTAINS(scopes,'"agent:memory-admin"') FOR UPDATE`, [grant])
      if (!credentials.length) throw Error('No active credential')
      for (const credential of credentials) {
        const previousScopes = [...credential.scopes]
        const scopes = [...new Set([...previousScopes, 'agent:post'])]
        await write(db, 'UPDATE agent_credentials SET scopes=? WHERE id=?', [JSON.stringify(scopes), credential.id])
        await audit(db, 'user', ownerId, 'agent.post_enable', 'allowed', credential.id)
        changed.push({ agentId: grant, credentialId: credential.id, previousScopes, scopes })
      }
    }
    return changed
  }, false)
  console.log(JSON.stringify({ changed: result }))
}
const [, , command, a, b, c, d] = process.argv
try {
  switch (command) {
    case 'migrate': await migrate(); break
    case 'bootstrap': await bootstrap(a, b, c, d); break
    case 'seed': await seed(a); break
    case 'token-issue': await tokenCreate(a, b, c, d); break
    case 'notify-token-issue': await tokenCreate(a, b, c, d, 'relay'); break
    case 'memory-token-issue': await tokenCreate(a, b, c, d, 'memory'); break
    case 'memory-admin-issue': await tokenCreate(a, b, c, d, 'admin'); break
    case 'token-revoke': await tokenRevoke(a, b); break
    case 'post-enable': await enablePost(a, b); break
    case 'vapid':
      await outputFile(a, async handle => { await handle.writeFile(JSON.stringify(generateVAPIDKeys(), null, 2)) })
      break
    default: throw Error('Commands: migrate, bootstrap, seed, token-issue, notify-token-issue, memory-token-issue, memory-admin-issue, token-revoke, post-enable, vapid')
  }
} catch (error) {
  const err = error as Error & { code?: string }
  console.error(err.code ?? err.message)
  process.exitCode = 1
} finally {
  await pool.end()
}
