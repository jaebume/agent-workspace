import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { categorySql } from './room-desk.js'
import { chatEmoji, isChatImage } from '../shared/chat.js'
import type { ChatEmoji, Reaction } from '../shared/chat.js'
import { agent, user } from './auth.js'
import type { Principal } from './auth.js'
import { first, pool, rows, transaction, write } from './db.js'
import { events, fileColumns, fileData, idempotent, jobPolicy, replyInstruction, roomFor } from './domain.js'
import type { Version } from './domain.js'
import { missing, param, parse, Problem, strict, text } from './problem.js'

export const messageColumns = `m.id,m.room_seq roomSeq,m.sender_type senderType,${categorySql} category,
  (SELECT fix.id FROM messages fix WHERE m.deleted_at IS NULL AND fix.room_id=m.room_id AND fix.reply_to_id=m.id
    AND fix.sender_type=m.sender_type AND fix.sender_id=m.sender_id AND fix.deleted_at IS NULL AND fix.body LIKE '[정정%'
    ORDER BY fix.room_seq DESC LIMIT 1) correctionId,m.sender_id senderId,
  CASE WHEN m.deleted_at IS NULL THEN m.body ELSE '' END body,m.reply_to_id replyToId,
  m.created_at createdAt,m.edited_at editedAt,m.deleted_at deletedAt,
  COALESCE(u.display_name,a.display_name,'시스템') senderName,a.verification,
  p.id parentId,COALESCE(pu.display_name,pa.display_name,'시스템') parentName,
  CASE WHEN p.deleted_at IS NULL THEN LEFT(p.body,160) ELSE '' END parentBody,p.deleted_at parentDeletedAt`
export const messageJoins = `LEFT JOIN users u ON m.sender_type='user' AND u.id=m.sender_id
  LEFT JOIN agents a ON m.sender_type='agent' AND a.id=m.sender_id
  LEFT JOIN messages p ON p.id=m.reply_to_id AND p.room_id=m.room_id
  LEFT JOIN users pu ON p.sender_type='user' AND pu.id=p.sender_id
  LEFT JOIN agents pa ON p.sender_type='agent' AND pa.id=p.sender_id`
export const addressedToAgent = `(EXISTS(SELECT 1 FROM message_mentions mm WHERE mm.message_id=m.id AND mm.agent_id=?)
  OR EXISTS(SELECT 1 FROM messages original WHERE original.id=m.reply_to_id AND original.room_id=m.room_id
    AND original.sender_type='agent' AND original.sender_id=?))`
// A single lookup distinguishes no job (NULL) from a pending/failed call (0)
// and a successful call (1). Classify for this reader, not for the whole room.
export const agentMessageFlags = `EXISTS(SELECT 1 FROM message_mentions mm
  WHERE mm.message_id=m.id AND mm.agent_id=?) mentioned,
  (p.sender_type='agent' AND p.sender_id=?) directReply,
  (SELECT MAX(j.status='succeeded') FROM jobs j WHERE j.source_message_id=m.id
   AND j.room_id=m.room_id AND j.assignee_agent_id=?) callSucceeded`

export type ChatMessage = {
  id: string; roomSeq: bigint; body: string; senderName: string; replyToId: string | null;
  deletedAt: Date | null; parentId: string | null; parentName: string; parentBody: string; parentDeletedAt: Date | null;
  mentioned?: number; directReply?: number | null; callSucceeded?: number | null;
}

export async function describeMessages<T extends ChatMessage>(page: T[], roomId: string, principal: Principal) {
  const ids = page.filter(message => !message.deletedAt).map(message => message.id)
  const [files, reactions] = ids.length ? await Promise.all([
    rows<Version & { messageId: string }>(pool, `SELECT ${fileColumns},ma.message_id messageId FROM message_attachments ma
      JOIN artifact_versions v ON v.id=ma.artifact_version_id JOIN artifacts a ON a.id=v.artifact_id
      WHERE ma.message_id IN (?) AND a.room_id=? AND a.deleted_at IS NULL ORDER BY v.created_at,v.id`, [ids, roomId]),
    rows<{ messageId: string; emoji: ChatEmoji; n: bigint; mine: number }>(pool, `SELECT message_id messageId,emoji,COUNT(*) n,
      MAX(principal_type=? AND principal_id=?) mine FROM message_reactions WHERE message_id IN (?) GROUP BY message_id,emoji`,
    [principal.type, principal.id, ids]),
  ]) : [[], []]
  const fileApi = principal.type === 'agent' ? '/api/v1/agent/rooms/' + roomId + '/files/' : '/api/v1/files/'
  const filesByMessage = Map.groupBy(files, item => item.messageId)
  const reactionsByMessage = Map.groupBy(reactions, item => item.messageId)
  return page.map(({ parentId, parentName, parentBody, parentDeletedAt, mentioned, directReply, callSucceeded, ...message }) => ({
    ...message, roomSeq: message.roomSeq.toString(),
    replyTo: parentId ? { id: parentId, senderName: parentName, body: parentBody, deleted: Boolean(parentDeletedAt) } : null,
    ...(principal.type === 'agent' && {
      untrusted: true, addressedToMe: Boolean(mentioned || directReply), answeredByMe: Boolean(callSucceeded),
      addressKind: callSucceeded != null ? 'call' : mentioned ? 'notify' : directReply ? 'reply' : null,
    }),
    attachments: (filesByMessage.get(message.id) ?? []).map(file => ({
      ...(principal.type === 'agent' && { downloadUrl: fileApi + file.artifactVersionId }),
      ...fileData(file), previewUrl: isChatImage(file.mime) ? fileApi + file.artifactVersionId + '?preview=1' : null,
    })),
    reactions: (reactionsByMessage.get(message.id) ?? [])
      .map((item): Reaction => ({ emoji: item.emoji, count: Number(item.n), mine: Boolean(item.mine) })),
  }))
}

export function chatRoutes(app: FastifyInstance) {
  for (const agentRoute of [false, true]) {
    const path = '/api/v1/' + (agentRoute ? 'agent/' : '') + 'rooms/:roomId/messages/:messageId'
    app.get(path, async (req, reply) => {
      const principal = agentRoute ? await agent(req, reply, 'agent:post') : await user(req, reply)
      const room = await roomFor(pool, principal, param(req, 'roomId'))
      const messageId = param(req, 'messageId')
      const flags = agentRoute ? ',' + agentMessageFlags : ''
      const args = agentRoute ? [principal.id, principal.id, principal.id, room.id, messageId] : [room.id, messageId]
      const message = await first<ChatMessage>(pool, `SELECT ${messageColumns}${flags} FROM messages m ${messageJoins}
        WHERE m.room_id=? AND m.id=?`, args)
      if (!message) throw missing()
      return (await describeMessages([message], room.id, principal))[0]
    })
    for (const method of ['PUT', 'DELETE'] as const) {
      app.route({ method, url: path + '/reactions/:emoji', handler: async (req, reply) => {
        const principal = agentRoute ? await agent(req, reply, 'agent:post') : await user(req, reply)
        const roomId = param(req, 'roomId')
        const messageId = param(req, 'messageId')
        const emoji = parse(z.enum(chatEmoji), (req.params as { emoji: string }).emoji)
        await transaction(async db => {
          const room = await roomFor(db, principal, roomId, true)
          if (!room.can_post) throw new Problem(403, 'post_forbidden')
          if (!(await first(db, `SELECT id FROM messages WHERE id=? AND room_id=? AND deleted_at IS NULL`, [messageId, room.id]))) throw missing()
          const args = [messageId, principal.type, principal.id, emoji]
          const update = method === 'PUT'
            ? await write(db, `INSERT INTO message_reactions (message_id,principal_type,principal_id,emoji) VALUES (?,?,?,?)
                ON DUPLICATE KEY UPDATE emoji=VALUES(emoji)`, args)
            : await write(db, `DELETE FROM message_reactions WHERE message_id=? AND principal_type=? AND principal_id=? AND emoji=?`, args)
          if (update.affectedRows) await events(db, room, [{ type: 'message.updated', id: messageId }])
        })
        return reply.code(204).send()
      } })
    }
    for (const method of ['PATCH', 'DELETE'] as const) {
      app.route({ method, url: path, handler: async (req, reply) => {
        const principal = agentRoute ? await agent(req, reply, 'agent:post') : await user(req, reply)
        const roomId = param(req, 'roomId')
        const messageId = param(req, 'messageId')
        const body = method === 'PATCH' ? parse(strict({ body: text(16000) }), req.body).body : null
        await roomFor(pool, principal, roomId)
        await idempotent(req, principal, async db => {
          const room = await roomFor(db, principal, roomId, true)
          if (!room.can_post) throw new Problem(403, 'post_forbidden')
          const message = await first<{ body: string; deleted_at: Date | null }>(db, `SELECT body,deleted_at FROM messages
            WHERE id=? AND room_id=? AND sender_type=? AND sender_id=? FOR UPDATE`, [messageId, roomId, principal.type, principal.id])
          if (!message || (message.deleted_at && body !== null)) throw missing()
          if (!message.deleted_at && body !== message.body) {
            if (body === null) {
              await write(db, "UPDATE messages SET body='삭제된 메시지입니다.',deleted_at=UTC_TIMESTAMP(6) WHERE id=?", [messageId])
              await write(db, 'DELETE FROM message_attachments WHERE message_id=?', [messageId])
            } else {
              await write(db, 'UPDATE messages SET body=?,edited_at=UTC_TIMESTAMP(6) WHERE id=?', [body, messageId])
            }
            const calls = await rows<{ id: string; agentId: string; mode: string }>(db, `
              SELECT j.id,j.assignee_agent_id agentId,a.delivery_mode mode FROM jobs j
              JOIN agents a ON a.id=j.assignee_agent_id
              WHERE j.room_id=? AND j.source_message_id=? AND j.kind='reply' AND j.status='queued'
                AND j.task_id IS NULL AND j.parent_job_id IS NULL AND JSON_EXTRACT(j.constraints_json,'$.work') IS NULL
                AND j.created_by_type=? AND j.created_by_id=? FOR UPDATE`,
            [room.id, messageId, principal.type, principal.id])
            const status = body === null ? 'cancelled' : 'queued'
            for (const call of calls) {
              if (body === null) {
                await write(db, "UPDATE jobs SET status='cancelled',updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='queued'", [call.id])
              } else {
                const instruction = jobPolicy(call.agentId, call.mode).preamble + '\n\n' + replyInstruction(principal.type, body)
                await write(db, "UPDATE jobs SET instruction=?,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND status='queued'", [instruction, call.id])
              }
            }
            await events(db, room, [{ type: 'message.updated', id: messageId },
              ...calls.map(call => ({ type: 'job.updated', id: call.id, data: { status } }))])
          }
          return { status: 204, body: null }
        })
        return reply.code(204).send()
      } })
    }
  }
}
