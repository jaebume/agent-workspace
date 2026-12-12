import { EventEmitter } from 'node:events'
import mariadb from 'mariadb'
import type { Connection, UpsertResult } from 'mariadb'
import { v7 } from 'uuid'
import { env, secret } from './config.js'

export const id = v7
function options() {
  return {
    host: env.DB_HOST, port: env.DB_PORT, socketPath: env.DB_SOCKET, database: env.DB_NAME, user: env.DB_USER,
    password: secret('DB_PASSWORD', env.DB_PASSWORD, env.DB_PASSWORD_FILE),
    collation: 'UTF8MB4_UNICODE_CI', timezone: '+00:00', insertIdAsNumber: false,
    foundRows: false, sessionVariables: { time_zone: '+00:00', tx_isolation: 'READ-COMMITTED' },
  }
}
export const direct = (multi = false) => mariadb.createConnection({ ...options(), multipleStatements: multi })
export type Db = Connection
export const pool = mariadb.createPool({ ...options(), connectionLimit: 10, acquireTimeout: 5000 })
export async function rows<T>(db: Db | typeof pool, sql: string, args: unknown[] = []) {
  return await db.query<T[]>(sql, args)
}
export async function first<T>(db: Db | typeof pool, sql: string, args: unknown[] = []) {
  return (await rows<T>(db, sql, args))[0]
}
export function write(db: Db | typeof pool, sql: string, args: unknown[] = []) {
  return db.query<UpsertResult>(sql, args)
}
export const signals = new EventEmitter().setMaxListeners(0)
// Only wake targeted long polls after the transaction that created the jobs is visible.
// A pooled connection has at most one active transaction. Discard marks even on retries.
const newAssignments = new WeakMap<Db, Set<string>>()
export function notifyInboxAfterCommit(db: Db, agentId: string) {
  const ids = newAssignments.get(db)
  if (ids) ids.add(agentId)
  else newAssignments.set(db, new Set([agentId]))
}
export async function transaction<T>(fn: (db: Db) => Promise<T>, retryDeadlock = true): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const db = await pool.getConnection()
    try {
      await db.beginTransaction()
      const output = await fn(db)
      await db.commit()
      signals.emit('commit')
      for (const agentId of newAssignments.get(db) ?? []) signals.emit('inbox:' + agentId)
      return output
    } catch (error) {
      await db.rollback().catch(() => {})
      if (!(retryDeadlock && attempt === 0 && (error as { errno?: number }).errno === 1213)) throw error
    } finally {
      newAssignments.delete(db)
      db.release()
    }
  }
}
export function waitForCommit(milliseconds: number, signal: AbortSignal, inboxAgent?: string) {
  const event = inboxAgent ? 'inbox:' + inboxAgent : 'commit'
  return new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(done, milliseconds)
    function done() {
      clearTimeout(timer)
      signals.off(event, done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signals.once(event, done)
    signal.addEventListener('abort', done, { once: true })
  })
}
export async function counter(db: Db, sql: string, args: unknown[]) {
  await write(db, sql, args)
  return (await first<{ seq: bigint }>(db, 'SELECT LAST_INSERT_ID() seq'))!.seq
}
