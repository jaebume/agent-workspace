import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'
import { TOTP, Secret } from 'otpauth'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { env, publicUrl, secret } from './config.js'
import { first, pool, transaction, write } from './db.js'
import type { Db } from './db.js'
import { parse, Problem, strict, text } from './problem.js'
import { createRateLimit } from './rate-limit.js'
import { memoryScope, adminScope } from './memory-policy.js'

export type User = { type: 'user'; id: string; displayName: string; role: string; session: string }
export type Agent = { type: 'agent'; id: string; adapter: string; mode: string; scopes: string[] }
export type Principal = User | Agent
export type AgentScope = 'agent:run' | 'agent:inbox' | 'agent:review' | 'agent:post' | 'agent:owner-notify' | typeof memoryScope | typeof adminScope
const sessionCookie = '__Host-aw_session'
const loginCookie = '__Host-aw_login'
const cookie = { path: '/', httpOnly: true, sameSite: 'lax', secure: true } as const
const sessionSeconds = 30 * 86400
const key = () => {
  const raw = secret('AW_SECRET', env.AW_SECRET, env.AW_SECRET_FILE)
  if (!/^[0-9a-f]{64}$/i.test(raw)) throw Error('AW_SECRET must be 32 bytes in hex')
  return Buffer.from(raw, 'hex')
}
export function sha(value: string | Buffer) { return createHash('sha256').update(value).digest('hex') }
export function mac(value: string) { return createHmac('sha256', key()).update(value).digest('hex') }
export function seal(value: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(), iv)
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url')
}
export function open(value: string) {
  const data = Buffer.from(value, 'base64url')
  const cipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12))
  cipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8')
}
export function equal(left: string, right: unknown) {
  return typeof right === 'string' && Buffer.byteLength(left) === Buffer.byteLength(right) &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right))
}
export const issue = (bytes = 32) => randomBytes(bytes).toString('base64url')
export const passwordHash = (password: string) => hash(password, { memoryCost: 65536, timeCost: 3, parallelism: 1 })
export const totp = (base32: string, label?: string) => new TOTP({
  issuer: 'Agent Workspace', label, secret: Secret.fromBase32(base32), algorithm: 'SHA1', digits: 6, period: 30,
})
export function audit(db: Db | typeof pool, type: string, id: string, action: string, outcome: string, target?: string, detail?: object) {
  return write(db, 'INSERT INTO audit_logs (principal_type,principal_id,action,outcome,target_id,detail) VALUES (?,?,?,?,?,?)',
    [type, id, action, outcome, target ?? null, detail ? JSON.stringify(detail) : null])
}
function verifyOrigin(request: FastifyRequest) {
  if (request.headers.origin !== publicUrl.origin) throw new Problem(403, 'invalid_origin')
}
function verifyCsrf(request: FastifyRequest, seed: string | undefined, purpose: string) {
  verifyOrigin(request)
  if (!seed || !equal(mac(purpose + seed), request.headers['x-csrf-token'])) throw new Problem(403, 'invalid_csrf')
}
export async function user(request: FastifyRequest, reply: FastifyReply): Promise<User> {
  const session = request.cookies[sessionCookie]
  if (!session) throw new Problem(401, 'login_required')
  const info = await first<{ id: string; displayName: string; role: string; refresh: number }>(pool, `
    SELECT u.id,u.display_name displayName,u.role,(s.touched_at < UTC_TIMESTAMP(6) - INTERVAL 1 HOUR) refresh
    FROM user_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>UTC_TIMESTAMP(6) AND u.disabled_at IS NULL`, [sha(session)])
  if (!info) throw new Problem(401, 'login_required')
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) verifyCsrf(request, session, 'session:')
  if (info.refresh) {
    await write(pool, `UPDATE user_sessions SET touched_at=UTC_TIMESTAMP(6), expires_at=UTC_TIMESTAMP(6)+INTERVAL 30 DAY
      WHERE token_hash=? AND expires_at>UTC_TIMESTAMP(6)`, [sha(session)])
    reply.setCookie(sessionCookie, session, { ...cookie, maxAge: sessionSeconds })
  }
  return { type: 'user', id: info.id, displayName: info.displayName, role: info.role, session }
}
const retryAfter = createRateLimit()
export function rate(key: string, max: number, reply: FastifyReply) {
  const seconds = retryAfter(key, max)
  if (seconds > 0) {
    reply.header('Retry-After', seconds)
    throw new Problem(429, 'rate_limited')
  }
}
export async function agent(request: FastifyRequest, reply: FastifyReply, scope: AgentScope | AgentScope[]): Promise<Agent & { credentialId: string; ownerId: string }> {
  rate('agent-ip:' + request.ip, 600, reply)
  const bearer = request.headers.authorization?.match(/^Bearer (aw_[a-z0-9_-]{1,160})$/i)?.[1]
  if (!bearer) throw new Problem(401, 'invalid_token')
  const credential = await first<{
    id: string; ownerId: string; credentialId: string; adapter: string; mode: string; enabled: number; scopes: string[]; revoked: Date; expired: number
  }>(pool, `SELECT a.id,a.owner_user_id ownerId,c.id credentialId,a.adapter_type adapter,a.delivery_mode mode,a.enabled,c.scopes,
    c.revoked_at revoked,(c.expires_at<=UTC_TIMESTAMP(6)) expired
    FROM agent_credentials c JOIN agents a ON a.id=c.agent_id WHERE c.token_hash=?`, [sha(bearer)])
  if (!credential) throw new Problem(401, 'invalid_token')
  if (credential.revoked) throw new Problem(401, 'token_revoked')
  if (credential.expired) throw new Problem(401, 'token_expired')
  const memory = credential.scopes.some(s => s === memoryScope || s === adminScope)
  rate((memory ? 'memory:' : 'agent:') + credential.id, 120, reply)
  const acceptedScopes = Array.isArray(scope) ? scope : [scope]
    const review = credential.scopes.includes('agent:review')
    if (!credential.enabled || (memory && credential.scopes.length !== 1) ||
        (review && (credential.id !== 'reviewbot' || credential.scopes.length !== 3 ||
          !credential.scopes.some(s=>/^room:[a-f0-9-]{36}$/.test(s)) || !credential.scopes.some(s=>/^project:[a-f0-9-]{36}$/.test(s)))) ||
      !acceptedScopes.some(value => credential.scopes.includes(value)) || credential.mode === 'manual') {
    await audit(pool, 'agent', credential.id, 'agent.scope', 'denied')
    throw new Problem(403, 'forbidden_scope')
  }
  const body = request.body
  if (body && typeof body === 'object' && ['sender', 'senderId', 'senderType', 'agentId', 'sender_id', 'sender_type', 'agent_id'].some(field => Object.hasOwn(body, field))) {
    await audit(pool, 'agent', credential.id, 'agent.identity_override', 'denied')
    throw new Problem(400, 'invalid_request')
  }
  if (!credential.scopes.includes(memoryScope)) await markUsed(credential.credentialId)
  return { ...credential, type: 'agent' }
}
export async function markUsed(credentialId: string) {
  await write(pool, `UPDATE agent_credentials SET last_used_at=UTC_TIMESTAMP(6)
    WHERE id=? AND (last_used_at IS NULL OR last_used_at<UTC_TIMESTAMP(6)-INTERVAL 5 MINUTE)`, [credentialId])
}

export function authRoutes(app: FastifyInstance) {
  const dummyHash = passwordHash(issue())
  let checkingPasswords = 0
  app.get('/api/v1/auth/bootstrap', async (request, reply) => {
    const seed = issue()
    reply.setCookie(loginCookie, seed, { ...cookie, maxAge: 600 })
    try {
      const principal = await user(request, reply)
      return { user: { id: principal.id, displayName: principal.displayName }, csrf: mac('session:' + principal.session) }
    } catch (error) {
      if (!(error instanceof Problem && error.status === 401)) throw error
      return { user: null, csrf: mac('login:' + seed) }
    }
  })
  app.post('/api/v1/auth/login', async (request, reply) => {
    verifyCsrf(request, request.cookies[loginCookie], 'login:')
    rate('login-ip:' + request.ip, 30, reply)
    const requestBody = parse(strict({ login: text(255), password: z.string().min(1).max(1024), code: text(64) }), request.body)
    const login = requestBody.login.normalize('NFKC').toLowerCase()
    const bucket = mac('login:' + login + '|' + request.ip)
    if (checkingPasswords >= 2) {
      reply.header('Retry-After', 2)
      throw new Problem(429, 'rate_limited')
    }
    checkingPasswords++
    const result = await transaction(async db => {
      await write(db, 'INSERT INTO login_attempts (bucket) VALUES (?) ON DUPLICATE KEY UPDATE bucket=bucket', [bucket])
      const lock = (await first<{ reset: number; wait: number | null; failures: number }>(db, `
        SELECT window_start < UTC_TIMESTAMP(6)-INTERVAL 15 MINUTE reset,
        GREATEST(0,CEIL(TIMESTAMPDIFF(MICROSECOND,UTC_TIMESTAMP(6),next_attempt)/1000000)) wait,failures
        FROM login_attempts WHERE bucket=? FOR UPDATE`, [bucket]))!
      if (!lock.reset && Number(lock.wait) > 0) {
        await audit(db, 'user', bucket.slice(0, 36), 'auth.login', 'denied')
        return { wait: Number(lock.wait) }
      }
      const account = await first<{ id: string; displayName: string; password_hash: string; secret_ciphertext: string; last_step: bigint }>(db, `
        SELECT u.id,u.display_name displayName,i.password_hash,m.secret_ciphertext,m.last_step
        FROM user_identities i JOIN users u ON u.id=i.user_id JOIN user_mfa m ON m.user_id=u.id
        WHERE i.provider='local' AND i.subject=? AND u.disabled_at IS NULL FOR UPDATE`, [login])
      let valid = await verify(account?.password_hash ?? await dummyHash, requestBody.password)
      if (account && valid) {
        const { code } = requestBody
        if (/^\d{6}$/.test(code)) {
          const timestamp = Date.now()
          const offset = totp(open(account.secret_ciphertext)).validate({ token: code, window: 1, timestamp })
          const step = Math.floor(timestamp / 30000) + (offset ?? 0)
          valid = offset !== null && step > Number(account.last_step)
          if (valid) await write(db, 'UPDATE user_mfa SET last_step=? WHERE user_id=?', [step, account.id])
        } else {
          valid = (await write(db, `UPDATE recovery_codes SET used_at=UTC_TIMESTAMP(6)
            WHERE user_id=? AND code_hash=? AND used_at IS NULL`, [account.id, mac('recovery:' + code.toLowerCase())])).affectedRows === 1
        }
      }
      if (!account || !valid) {
        const failures = (lock.reset ? 0 : Number(lock.failures)) + 1
        const wait = failures >= 5 ? Math.min(900, 15 * 2 ** Math.min(failures - 5, 6)) : 0
        await write(db, `UPDATE login_attempts SET failures=?,next_attempt=UTC_TIMESTAMP(6)+INTERVAL ? SECOND,
          window_start=IF(?,UTC_TIMESTAMP(6),window_start) WHERE bucket=?`, [failures, wait, lock.reset, bucket])
        await audit(db, 'user', account?.id ?? bucket.slice(0, 36), 'auth.login', 'denied')
        return { wait }
      }
      const session = issue()
      await write(db, 'DELETE FROM login_attempts WHERE bucket=?', [bucket])
      await write(db, 'INSERT INTO user_sessions (token_hash,user_id,expires_at) VALUES (?,?,UTC_TIMESTAMP(6)+INTERVAL 30 DAY)', [sha(session), account.id])
      await audit(db, 'user', account.id, 'auth.login', 'allowed')
      return { session, account: { id: account.id, displayName: account.displayName } }
    }).finally(() => { checkingPasswords-- })
    if (!result.session) {
      if (result.wait) reply.header('Retry-After', result.wait)
      throw new Problem(result.wait ? 429 : 401, result.wait ? 'rate_limited' : 'invalid_login')
    }
    reply.setCookie(sessionCookie, result.session, { ...cookie, maxAge: sessionSeconds })
    reply.clearCookie(loginCookie, cookie)
    return { user: result.account, csrf: mac('session:' + result.session) }
  })
  app.post('/api/v1/auth/logout', async (request, reply) => {
    const principal = await user(request, reply)
    await write(pool, 'DELETE FROM user_sessions WHERE token_hash=?', [sha(principal.session)])
    reply.clearCookie(sessionCookie, cookie)
    return reply.code(204).send()
  })
}
