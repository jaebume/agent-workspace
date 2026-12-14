import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { sha, user } from './auth.js'
import { first, pool, rows, waitForCommit } from './db.js'
import { parse, strict } from './problem.js'

const cursorInput = z.string().regex(/^\d{1,19}$/)
export function streamRoutes(app: FastifyInstance) {
  const shutdown = new AbortController()
  const connections = new Set<ServerResponse>()
  app.addHook('preClose', async () => {
    shutdown.abort()
    for (const connection of connections) connection.destroy()
  })
  app.get('/api/v1/events', async (req, reply) => {
    const principal = await user(req, reply)
    const { after } = parse(strict({ after: cursorInput.optional() }), req.query)
    const resume = req.headers['last-event-id'] ?? after
    let cursor = resume === undefined ? null : BigInt(parse(cursorInput, resume))
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, shutdown.signal])
    const raw = reply.raw
    connections.add(raw)
    raw.once('close', () => { connections.delete(raw); controller.abort() })
    reply.header('Content-Type', 'text/event-stream; charset=utf-8')
    reply.header('Cache-Control', 'no-cache, no-transform')
    reply.header('X-Accel-Buffering', 'no')
    reply.hijack()
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) raw.setHeader(name, value)
    }
    raw.writeHead(200)
    const send = async (line: string) => {
      if (signal.aborted) return
      if (!raw.write(line)) await once(raw, 'drain', { signal })
    }
    let lastPing = Date.now()
    const sessionHash = sha(principal.session)
    try {
      await send('retry: 1500\n: connected\n\n')
      while (!signal.aborted) {
        // Recheck the original session before each batch, including reconnects.
        const bounds = await first<{ seq: bigint; oldest: bigint | null }>(pool, `
          SELECT c.last_seq seq,(SELECT MIN(seq) FROM events) oldest
          FROM stream_counter c JOIN user_sessions s ON s.token_hash=? AND s.user_id=?
          JOIN users u ON u.id=s.user_id
          WHERE c.id=1 AND s.expires_at>UTC_TIMESTAMP(6) AND u.disabled_at IS NULL`,
          [sessionHash, principal.id])
        if (!bounds) break
        if (cursor === null) {
          cursor = bounds.seq
          await send('id: ' + cursor + '\nevent: ready\ndata: {}\n\n')
        } else if (cursor > bounds.seq || bounds.seq - cursor > 500n ||
          (cursor < bounds.seq && (bounds.oldest === null || cursor < bounds.oldest - 1n))) {
          cursor = bounds.seq
          await send('id: ' + cursor + '\nevent: resync\ndata: {}\n\n')
        } else if (cursor < bounds.seq) {
          const events = await rows<{ seq: bigint; room_id: string | null; type: string; subject_id: string; payload: object; allowed: number }>(
            pool, `SELECT e.seq,e.room_id,e.type,e.subject_id,e.payload,EXISTS(
              SELECT 1 FROM room_members m JOIN rooms r ON r.id=m.room_id JOIN projects p ON p.id=r.project_id
              WHERE m.room_id=e.room_id AND m.principal_type='user' AND m.principal_id=?
              AND r.archived_at IS NULL AND p.archived_at IS NULL) allowed
              FROM events e WHERE e.seq>? AND e.seq<=? ORDER BY e.seq LIMIT 500`, [principal.id, cursor, bounds.seq])
          for (const event of events) {
            if (signal.aborted) break
            if (event.seq !== cursor + 1n) {
              cursor = bounds.seq
              await send('id: ' + cursor + '\nevent: resync\ndata: {}\n\n')
              break
            }
            cursor = event.seq
            if (event.allowed) await send('id: ' + cursor + '\ndata: ' + JSON.stringify({
              type: event.type, roomId: event.room_id, subjectId: event.subject_id, payload: event.payload,
            }) + '\n\n')
          }
        }
        if (Date.now() - lastPing >= 15000) {
          await send(': ping\n\n')
          lastPing = Date.now()
        }
        await waitForCommit(1000, signal)
      }
    } catch {
      if (!signal.aborted) req.log.warn('Event stream interrupted')
    } finally {
      raw.end()
    }
  })
}
