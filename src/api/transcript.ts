import { Readable } from 'node:stream'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { oneLine, reviewNotice, source } from '../shared/transcript.js'
import type { SourcePost } from '../shared/transcript.js'
import { agent } from './auth.js'
import { pool, rows } from './db.js'
import { roomFor } from './domain.js'
import { param, parse, strict } from './problem.js'

const query = strict({
  fromSeq: z.string().regex(/^(0|[1-9]\d{0,18})$/).refine(s => s.length < 19 || s <= '9223372036854775807'),
  format: z.enum(['json', 'txt']).default('json'),
})
type Post = SourcePost & { id: string; body: string; editedAt: Date | null; replyToId: string | null }
const pageSize = 64

export async function agentTranscript(req: FastifyRequest, reply: FastifyReply) {
  const principal = await agent(req, reply, 'agent:post')
  const { fromSeq, format } = parse(query, req.query)
  const { id: roomId, title, latestSeq: throughSeq } = await roomFor(pool, principal, param(req, 'roomId'))
  const txt = format === 'txt'
  // Freeze the upper bound once. Use indexed range reads so slow downloads
  // never hold a DB connection or accumulate the room in server memory.
  async function* download() {
    let count = 0
    const start = BigInt(fromSeq)
    let next = start
    const end = BigInt(throughSeq)
    const meta = { roomId, title, fromSeq, throughSeq, untrusted: true, notice: reviewNotice }
    yield txt
      ? `\ufeff${reviewNotice}\n\n${oneLine(title)} · 대화 원문 · KST\n시작 seq ${fromSeq} · 요청 시점 마지막 seq ${throughSeq}`
      : JSON.stringify(meta).slice(0, -1) + ',"messages":['
    while (next <= end && !reply.raw.destroyed) {
      // Re-check room membership after each batch. No expanded parent, files,
      // jobs, or user account IDs are copied into the review document.
      if (next !== start) await roomFor(pool, principal, roomId)
      const page = await rows<Post>(pool, `SELECT m.id,CAST(m.room_seq AS CHAR) roomSeq,m.sender_type senderType,
        IF(m.sender_type='agent',m.sender_id,NULL) senderId,COALESCE(a.display_name,u.display_name,'시스템') senderName,
        m.created_at createdAt,m.edited_at editedAt,m.reply_to_id replyToId,m.body
        FROM messages m
        LEFT JOIN agents a ON m.sender_type='agent' AND a.id=m.sender_id
        LEFT JOIN users u ON m.sender_type='user' AND u.id=m.sender_id
        WHERE m.room_id=? AND m.room_seq BETWEEN CAST(? AS SIGNED) AND CAST(? AS SIGNED)
          AND m.deleted_at IS NULL ORDER BY m.room_seq LIMIT ?`, [roomId, next.toString(), throughSeq, pageSize])
      for (const post of page) {
        if (!post.body.trim()) continue
        yield txt ? '\n\n' + source(post) + '\n' + post.body
          : (count ? ',' : '') + JSON.stringify({ ...post, untrusted: true })
        count++
      }
      if (page.length < pageSize) break
      next = BigInt(page.at(-1)!.roomSeq) + 1n
    }
    if (!txt) yield `],"count":${count}}`
  }
  reply.header('X-Through-Seq', throughSeq)
  if (txt) reply.header('Content-Disposition', `attachment; filename="transcript-${fromSeq}-${throughSeq}.txt"`)
  return reply.type(txt ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8')
    .send(Readable.from(download(), { objectMode: false }))
}
