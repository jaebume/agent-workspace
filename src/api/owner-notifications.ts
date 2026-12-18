import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { notificationName } from '../shared/owner-notification.js'
import { agent, audit } from './auth.js'
import { env, publicUrl } from './config.js'
import { first, pool, rows, transaction, write } from './db.js'
import type { Db } from './db.js'
import type { replyAuthors } from './domain.js'
import { missing, param, parse, Problem, strict, uuid } from './problem.js'

const prefix = '/api/v1/agent/owner-notifications'
const relations = `FROM owner_reply_notifications n
  JOIN messages m ON m.id=n.message_id AND m.sender_type='agent'
  JOIN agents sender ON sender.id=m.sender_id
  JOIN rooms r ON r.id=m.room_id
  JOIN projects p ON p.id=r.project_id AND p.owner_user_id=n.owner_id
  JOIN room_members member ON member.room_id=r.id AND member.principal_type='user' AND member.principal_id=n.owner_id
  JOIN users owner ON owner.id=n.owner_id AND owner.role='owner' AND owner.disabled_at IS NULL
  WHERE n.relay_agent_id=? AND m.deleted_at IS NULL AND r.archived_at IS NULL AND p.archived_at IS NULL`

// A relay replying to its own root cannot auto-call anyone (replyAgent skips self).
// Match the actual addressee of that explicit call, including the exact run for /complete.
// The root must have no jobs. It may have passive addresses for other readers.
const reviewReply = `EXISTS (
  SELECT 1 FROM room_members relay
  JOIN jobs j ON j.room_id=relay.room_id AND j.created_by_type='agent' AND j.created_by_id=relay.principal_id
  JOIN message_mentions mm ON mm.message_id=j.source_message_id AND mm.agent_id=j.assignee_agent_id
  LEFT JOIN job_runs jr ON jr.job_id=j.id AND jr.status='succeeded'
  WHERE relay.room_id=r.id AND relay.principal_type='agent' AND relay.principal_id=a.id AND relay.can_post=1
    AND j.project_id=p.id AND j.kind='reply' AND j.source_message_id=m.reply_to_id
    AND j.assignee_agent_id=m.sender_id AND m.sender_id<>a.id
    AND NOT EXISTS (SELECT 1 FROM jobs root_job WHERE root_job.source_message_id=?)
    AND ((m.job_run_id IS NULL AND j.status IN ('queued','running','succeeded'))
      OR (j.status='succeeded' AND jr.id=m.job_run_id))
)`

export async function queueOwnerReply(db: Db, roomId: string, messageId: string,
  authors: Awaited<ReturnType<typeof replyAuthors>> | undefined) {
  const relayId = env.AW_OWNER_NOTIFY_AGENT_ID
  if (!relayId || !authors || authors.root.deletedAt) return false
  const { root, parent } = authors
  const ownerThread = root.type === 'user'
  // At depth 1, parent.parentId is the standalone notice ID. Only the child carries calls.
  if (!ownerThread && (root.type !== 'agent' || root.id !== relayId || root.depth !== 1 || root.jobRunId ||
    parent.type !== 'agent' || parent.id !== relayId || parent.deletedAt || parent.jobRunId)) return false
  const result = await write(db, `INSERT INTO owner_reply_notifications (message_id,relay_agent_id,owner_id)
    SELECT m.id,a.id,owner.id FROM rooms r JOIN projects p ON p.id=r.project_id
    JOIN messages m ON m.room_id=r.id AND m.id=? AND m.sender_type='agent' AND m.deleted_at IS NULL
    JOIN users owner ON owner.id=p.owner_user_id AND owner.disabled_at IS NULL AND owner.role='owner'
    JOIN room_members member ON member.room_id=r.id AND member.principal_type='user' AND member.principal_id=owner.id
    JOIN agents a ON a.owner_user_id=owner.id AND a.enabled=1 AND a.delivery_mode<>'manual'
    WHERE r.id=? AND a.id=? AND ${ownerThread ? 'owner.id=?' : reviewReply}
    ON DUPLICATE KEY UPDATE message_id=VALUES(message_id)`,
  [messageId, roomId, relayId, ownerThread ? root.id : parent.parentId])
  return result.affectedRows > 0
}

async function relayPrincipal(req: FastifyRequest, reply: FastifyReply) {
  const principal = await agent(req, reply, 'agent:owner-notify')
  if (principal.id !== env.AW_OWNER_NOTIFY_AGENT_ID) throw new Problem(403, 'forbidden_scope')
  return principal
}

function notification(item: Notice) {
  const link = new URL('/', publicUrl)
  link.searchParams.set('room', item.roomId)
  link.searchParams.set('message', item.messageId)
  return { messageId: item.messageId, createdAt: item.createdAt, link: link.href,
    senderId: item.senderId, senderName: notificationName(item.senderName) || item.senderId }
}

type Notice = { roomId: string; messageId: string; createdAt: Date; senderId: string; senderName: string }
type Delivery = Notice & { deliveryId: string | null; remainingMs: bigint | null; receipt: string | null }
const fields = 'r.id roomId,n.message_id messageId,n.created_at createdAt,m.sender_id senderId,sender.display_name senderName'
const remainingMs = 'TIMESTAMPDIFF(MICROSECOND,UTC_TIMESTAMP(6),n.claimed_at+INTERVAL 90 SECOND) DIV 1000'
export function ownerNotificationRoutes(app: FastifyInstance) {
  app.get(prefix, async (req, reply) => {
    const principal = await relayPrincipal(req, reply)
    const items = await rows<Notice>(pool, `SELECT ${fields} ${relations}
      AND n.delivery_id IS NULL ORDER BY n.created_at,n.message_id LIMIT 10`, [principal.id])
    const staleClaims = await rows<{ messageId: string; claimedAt: Date }>(pool, `SELECT n.message_id messageId,n.claimed_at claimedAt ${relations}
      AND n.delivery_id IS NOT NULL AND n.receipt IS NULL
      AND n.claimed_at<=UTC_TIMESTAMP(6)-INTERVAL 90 SECOND
      ORDER BY n.claimed_at,n.message_id`, [principal.id])
    return { notifications: items.map(notification), staleClaims }
  })
  app.put(prefix + '/:messageId/claim', async (req, reply) => {
    const principal = await relayPrincipal(req, reply)
    const messageId = param(req, 'messageId')
    const { deliveryId, renewUnsent } = parse(strict({ deliveryId: uuid, renewUnsent: z.boolean().optional() }), req.body)
    return transaction(async db => {
      const item = await first<Delivery>(db, `SELECT ${fields},n.delivery_id deliveryId,n.receipt,
        ${remainingMs} remainingMs ${relations} AND n.message_id=? FOR UPDATE`, [principal.id, messageId])
      if (!item) throw missing()
      if (item.deliveryId && item.deliveryId !== deliveryId) throw new Problem(409, 'notification_claimed')
      if (!item.deliveryId || (renewUnsent === true && item.deliveryId === deliveryId && item.receipt === null &&
          item.remainingMs !== null && Number(item.remainingMs) <= 0)) {
        await write(db, `UPDATE owner_reply_notifications SET delivery_id=?,claimed_at=UTC_TIMESTAMP(6)
          WHERE message_id=? AND receipt IS NULL AND (delivery_id IS NULL OR
            (delivery_id=? AND claimed_at<=UTC_TIMESTAMP(6)-INTERVAL 90 SECOND))`, [deliveryId, messageId, deliveryId])
        item.remainingMs = (await first<{ remainingMs: bigint }>(db, `SELECT ${remainingMs} remainingMs
          FROM owner_reply_notifications n WHERE n.message_id=?`, [messageId]))!.remainingMs
      }
      return { ...notification(item), remainingMs: Math.max(0, Number(item.remainingMs)), delivered: item.receipt !== null }
    })
  })
  app.put(prefix + '/:messageId/ack', async (req, reply) => {
    const principal = await relayPrincipal(req, reply)
    const messageId = param(req, 'messageId')
    const { deliveryId, receipt } = parse(strict({ deliveryId: uuid, receipt: z.string().regex(/^\d{17,22}$/) }), req.body)
    await transaction(async db => {
      const item = await first<{ deliveryId: string | null; receipt: string | null }>(db, `SELECT n.delivery_id deliveryId,n.receipt
        FROM owner_reply_notifications n WHERE n.relay_agent_id=? AND n.message_id=? FOR UPDATE`, [principal.id, messageId])
      if (!item) throw missing()
      if (item.deliveryId !== deliveryId || (item.receipt && item.receipt !== receipt)) throw new Problem(409, 'notification_claimed')
      if (!item.receipt) {
        await write(db, 'UPDATE owner_reply_notifications SET receipt=?,delivered_at=UTC_TIMESTAMP(6) WHERE message_id=?', [receipt, messageId])
        await audit(db, 'agent', principal.id, 'agent.owner_notification_ack', 'allowed', messageId)
      }
    })
    return reply.code(204).send()
  })
}
