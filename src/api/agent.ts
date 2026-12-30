import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import manifest from '../../package.json' with { type: 'json' }
import { ask, questionInput, category, categorySql } from './room-desk.js'
import { agent, audit, issue, open, sha } from './auth.js'
import { env } from './config.js'
import type { Db } from './db.js'
import { first, id, pool, rows, waitForCommit, write } from './db.js'
import { active, addJob, appendMessage, attachable, canonical, context, events, getJob, hasRunOutput, idempotencyKey, idempotent, permittedAgent, replyAgent, replyAuthors, replyInstruction, roomFor, runFor } from './domain.js'
import { addressedToAgent, agentMessageFlags, describeMessages, messageColumns, messageJoins } from './chat.js'
import type { ChatMessage } from './chat.js'
import { enqueueNotification } from './notifications.js'
import { queueOwnerReply } from './owner-notifications.js'
import { agentTranscript } from './transcript.js'
import { agentId, ids, missing, param, parse, Problem, strict, text, unique, uuid } from './problem.js'
import { bodyAddresses, bodyMentionId } from '../shared/body-mentions.js'
import { externalId, reportInput } from './work.js'
import { register, inboxRoutes, checkClaim } from './executors.js'
import { blockedReply, executors as executorNames } from '../shared/work.js'
import { pendingLink, startPanel, panelEvidence } from './panel.js'
import { delegateInput, handOff, returnToParent, waiting } from './handoff.js'

const prefix = '/api/v1/agent'
const config = { heartbeatSec: 30, leaseSec: 120, inboxWaitMaxSec: 25, maxUploadMb: env.MAX_UPLOAD_MB }
const roomSeq = z.string().regex(/^\d{1,19}$/)
const postLimit = 12
const displayNameCollator = new Intl.Collator('en', { usage: 'search', sensitivity: 'base' })
const reservedDisplayNames = ['작업실 소유자', '관리자', '시스템', 'workspace owner', 'owner', 'admin', 'administrator', 'system']
const displayNameKey = (name: string) => name.normalize('NFKC').replace(/\s+/gu, '')
const profileInput = strict({
  displayName: z.string()
    .refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value))
    .pipe(text(100))
    .refine(value => !displayNameKey(value).startsWith('@')),
})
type AgentProfile = { agentId: string; displayName: string; adapterType: string }
const profileColumns = 'id agentId,display_name displayName,adapter_type adapterType'
type ListedRoom = {
  roomId: string; title: string; projectSlug: string; canPost: number; canUpload: number;
  lastReadSeq: string; latestSeq: string; unreadCount: bigint; unreadMentionCount: bigint;
}
type OutgoingCall = {
  jobId: string; agentId: string; status: string; messageRead: number; answerMessageId: string | null;
}
// Progress messages carry the run ID too. Only /complete records the final reply ID.
const outgoingCallColumns = `j.id jobId,j.assignee_agent_id agentId,j.status,IF(c.last_read_seq>=m.room_seq,1,0) messageRead,
  (SELECT answer.id FROM job_runs done JOIN messages answer
    ON answer.id=JSON_VALUE(done.completion_body,'$.messageId')
    AND answer.room_id=j.room_id AND answer.reply_to_id=m.id AND answer.job_run_id=done.id
    AND answer.sender_type='agent' AND answer.sender_id=j.assignee_agent_id AND answer.deleted_at IS NULL
    WHERE j.status='succeeded' AND done.job_id=j.id AND done.status='succeeded'
    ORDER BY done.attempt DESC LIMIT 1) answerMessageId`
const callReadCursorJoin = `LEFT JOIN agent_room_cursors c ON c.room_id=m.room_id AND c.agent_id=j.assignee_agent_id`
const replyInput = strict({ body: z.string().trim().max(16000).default(''), attachments: ids })
const completeInput = strict({
  externalRunId: externalId.optional(), report: reportInput.optional(),
  outcome: z.enum(['succeeded', 'failed', 'cancelled', 'blocked']),
  reply: replyInput.nullish(), error: strict({ code: text(64), detail: z.string().max(200).optional() }).nullish(),
  usage: z.discriminatedUnion('known', [
    strict({ known: z.literal(false) }),
    strict({ known: z.literal(true), inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(), costUsd: z.number().nonnegative().optional() }),
  ]).default({ known: false }),
  providerRunId: text(200).nullish(), detail: z.literal('runtime_cancel_unsupported').optional(),
})

async function roomCursor(db: Db | typeof pool, roomId: string, agentId: string) {
  return await first<{ lastReadSeq: string; updatedAt: Date }>(db, `
    SELECT CAST(last_read_seq AS CHAR) lastReadSeq,updated_at updatedAt
    FROM agent_room_cursors WHERE room_id=? AND agent_id=?`, [roomId, agentId])
}

// Match the case-insensitive ASCII key in idempotency_records. Keep the original key off the timeline.
function postClientId(sender: string, key: string) {
  return sha(JSON.stringify(['agent-post-v1', sender, key.toLowerCase()]))
}

async function postQuota(db: Db | typeof pool, roomId: string, agentId: string) {
  const result = (await first<{ count: bigint; resetsAt: Date | null; retryAfter: bigint | null }>(db, `
    SELECT COUNT(*) count,MIN(created_at)+INTERVAL 60 MINUTE resetsAt,
      CEIL(TIMESTAMPDIFF(MICROSECOND,UTC_TIMESTAMP(6),MIN(created_at)+INTERVAL 60 MINUTE)/1000000) retryAfter
    FROM messages WHERE room_id=? AND sender_type='agent' AND sender_id=? AND job_run_id IS NULL
      AND created_at>UTC_TIMESTAMP(6)-INTERVAL 60 MINUTE`, [roomId, agentId]))!
  const count = Number(result.count)
  return { count, limit: postLimit, remaining: Math.max(0, postLimit - count), resetsAt: result.resetsAt,
    retryAfterSec: count >= postLimit ? Math.max(1, Number(result.retryAfter)) : null }
}

async function inferBodyMention(db: Db, roomId: string, callerId: string, body: string, explicitIds: string[]) {
  const addresses = bodyAddresses(body)
  if (!addresses.length) return
  const members = await rows<Awaited<ReturnType<typeof permittedAgent>> & {
    displayName: string; enabled: number; canPost: number;
  }>(db, `SELECT a.id,a.display_name displayName,a.delivery_mode,a.default_job_ttl_sec,a.enabled,m.can_post canPost
    FROM room_members m JOIN agents a ON a.id=m.principal_id
    WHERE m.room_id=? AND m.principal_type='agent'`, [roomId])
  const id = bodyMentionId(addresses, members)
  const target = members.find(member => member.id === id)
  if (!target || id === callerId || explicitIds.includes(target.id) ||
      !target.enabled || !target.canPost || target.delivery_mode === 'manual') return

  // The posting transaction already holds the room lock. Fence simultaneous or
  // reciprocal implicit calls using the same job records that reach the inbox.
  const recent = await first(db, `SELECT id FROM jobs WHERE room_id=? AND created_by_type='agent' AND kind='reply'
    AND ((assignee_agent_id=? AND created_by_id=?) OR (assignee_agent_id=? AND created_by_id=?))
    AND ((status='queued' AND expires_at>UTC_TIMESTAMP(6))
      OR status IN ('running','awaiting_approval','cancel_requested')
      OR (created_by_id=? AND updated_at>UTC_TIMESTAMP(6)-INTERVAL 5 MINUTE))
    LIMIT 1`, [roomId, target.id, callerId, callerId, target.id, target.id])
  if (!recent) return target
}

export function agentRoutes(app: FastifyInstance) {
  app.get(prefix + '/profile', async (req, reply) => {
    const principal = await agent(req, reply, ['agent:inbox', 'agent:post'])
    const profile = await first<AgentProfile>(pool, 'SELECT ' + profileColumns + ' FROM agents WHERE id=? AND enabled=1', [principal.id])
    if (!profile) throw missing()
    return profile
  })
  app.patch(prefix + '/profile', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const { displayName } = parse(profileInput, req.body)
    const candidate = displayNameKey(displayName)
    const result = await idempotent(req, principal, async db => {
      // Seeding also holds this gate, so simultaneous renames and agent registration see the same namespace.
      await first(db, 'SELECT id FROM claim_gate WHERE id=1 FOR UPDATE')
      const current = await first<AgentProfile & { ownerId: string }>(db,
        'SELECT ' + profileColumns + ',owner_user_id ownerId FROM agents WHERE id=? AND enabled=1 FOR UPDATE', [principal.id])
      if (!current) throw missing()
      const { ownerId, ...profile } = current
      const existing = await rows<{ name: string }>(db, `
        SELECT id name FROM agents WHERE id<>?
        UNION ALL SELECT display_name FROM agents WHERE id<>? AND owner_user_id=?
        UNION ALL SELECT display_name FROM users WHERE id=?`, [principal.id, principal.id, ownerId, ownerId])
      if ([...reservedDisplayNames, ...existing.map(({ name }) => name)]
        .some(name => displayNameCollator.compare(displayNameKey(name), candidate) === 0)) {
        throw new Problem(409, 'display_name_conflict')
      }
      if (profile.displayName !== displayName) {
        await write(db, 'UPDATE agents SET display_name=? WHERE id=?', [displayName, principal.id])
        await audit(db, 'agent', principal.id, 'agent.profile_update', 'allowed', principal.id)
        const rooms = await rows<{ id: string; project_id: string }>(db, `
          SELECT r.id,r.project_id FROM room_members m JOIN rooms r ON r.id=m.room_id
          JOIN projects p ON p.id=r.project_id
          WHERE m.principal_type='agent' AND m.principal_id=? AND r.archived_at IS NULL AND p.archived_at IS NULL`,
        [principal.id])
        for (const room of rooms) await events(db, room, [{ type: 'room.updated', id: room.id }])
      }
      return { status: 200, body: { ...profile, displayName } }
    })
    return reply.code(result.status).send(result.body)
  })
  // Proactive posting is opt-in per credential, not an implicit consequence of run access.
  app.get(prefix + '/rooms', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    await write(pool, 'UPDATE agents SET last_seen_at=UTC_TIMESTAMP(6) WHERE id=?', [principal.id])
    const rooms = await rows<ListedRoom>(pool, `SELECT r.id roomId,r.title,p.slug projectSlug,m.can_post canPost,m.can_upload canUpload,
      CAST(COALESCE(c.last_read_seq,0) AS CHAR) lastReadSeq,CAST(r.last_seq AS CHAR) latestSeq,
      (SELECT COUNT(*) FROM messages visible_message WHERE visible_message.room_id=r.id
        AND visible_message.room_seq>COALESCE(c.last_read_seq,0) AND visible_message.deleted_at IS NULL) unreadCount,
      (SELECT COUNT(*) FROM messages m WHERE m.room_id=r.id AND m.room_seq>COALESCE(c.last_read_seq,0)
        AND m.deleted_at IS NULL AND ${addressedToAgent}) unreadMentionCount
      FROM rooms r JOIN projects p ON p.id=r.project_id JOIN room_members m ON m.room_id=r.id
      LEFT JOIN agent_room_cursors c ON c.room_id=r.id AND c.agent_id=m.principal_id
      WHERE r.archived_at IS NULL AND p.archived_at IS NULL AND m.principal_type='agent' AND m.principal_id=?
      ORDER BY p.slug,r.title,r.id LIMIT 100`, [principal.id, principal.id, principal.id])
    return { agentId: principal.id, serverVersion: manifest.version, rooms: rooms.map(room => ({ ...room, unread: room.unreadCount > 0n,
      unreadCount: Number(room.unreadCount), unreadMentionCount: Number(room.unreadMentionCount) })), serverTime: new Date() }
  })
  app.get(prefix + '/rooms/:roomId/cursor', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    return await roomCursor(pool, room.id, principal.id) ?? { lastReadSeq: '0', updatedAt: null }
  })
  app.put(prefix + '/rooms/:roomId/cursor', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const roomId = param(req, 'roomId')
    const input = parse(strict({ lastReadSeq: roomSeq }), req.body)
    const next = BigInt(input.lastReadSeq)
    // Recheck membership before returning a cached idempotent response, too.
    await roomFor(pool, principal, roomId)
    const result = await idempotent(req, principal, async db => {
      // Use the same room lock as message appends and concurrent cursor updates.
      await roomFor(db, principal, roomId, true)
      const { maxSeq } = (await first<{ maxSeq: bigint }>(db, `
        SELECT COALESCE(MAX(room_seq),0) maxSeq FROM messages WHERE room_id=?`, [roomId]))!
      if (next > maxSeq) throw new Problem(400, 'cursor_ahead_of_room')
      const current = await roomCursor(db, roomId, principal.id)
      if (current) {
        const previous = BigInt(current.lastReadSeq)
        if (next < previous) throw new Problem(409, 'cursor_regression')
        if (next === previous) return { status: 200, body: current }
      }
      await write(db, `INSERT INTO agent_room_cursors (room_id,agent_id,last_read_seq) VALUES (?,?,?)
        ON DUPLICATE KEY UPDATE last_read_seq=VALUES(last_read_seq),updated_at=UTC_TIMESTAMP(6)`,
      [roomId, principal.id, next])
      return { status: 200, body: (await roomCursor(db, roomId, principal.id))! }
    })
    return reply.code(result.status).send(result.body)
  })
  app.get(prefix + '/rooms/:roomId/transcript', agentTranscript)
  app.get(prefix + '/rooms/:roomId/messages', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    const input = parse(strict({ afterSeq: roomSeq.default('0'), category:category.optional(), mentions: z.literal('me').optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query)
    const filter = input.mentions ? `AND m.deleted_at IS NULL AND ${addressedToAgent}` : ''
    const messages = await rows<ChatMessage>(pool, `SELECT ${messageColumns},${agentMessageFlags} FROM messages m ${messageJoins}
      WHERE m.room_id=? AND m.room_seq>? AND m.room_seq<=? ${filter} ${input.category?'AND '+categorySql+'=?':''} ORDER BY m.room_seq LIMIT ?`,
    [principal.id, principal.id, principal.id, room.id, input.afterSeq,room.latestSeq,
      ...(input.mentions ? [principal.id, principal.id] : []), ...(input.category?[input.category]:[]),input.limit+1])
    const page=messages.slice(0,input.limit)
    return { roomId: room.id, messages: await describeMessages(page, room.id, principal),
      latestRoomSeq:room.latestSeq,hasMore:messages.length>input.limit,
      nextAfterSeq: page.at(-1)?.roomSeq.toString() ?? input.afterSeq }
  })
  app.get(prefix + '/rooms/:roomId/messages/:messageId/calls', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    const messageId = param(req, 'messageId')
    // A left join distinguishes an eligible post without calls from a hidden or deleted post.
    const results = await rows<OutgoingCall | { jobId: null }>(pool, `
      SELECT ${outgoingCallColumns}
      FROM messages m LEFT JOIN jobs j ON j.source_message_id=m.id AND j.room_id=m.room_id
        AND j.created_by_type='agent' AND j.created_by_id=m.sender_id
      ${callReadCursorJoin}
      WHERE m.room_id=? AND m.id=? AND m.sender_type='agent' AND m.sender_id=? AND m.deleted_at IS NULL
      ORDER BY j.assignee_agent_id`, [room.id, messageId, principal.id])
    if (!results.length) throw missing()
    return { roomId: room.id, messageId, calls: results.filter(row => row.jobId !== null)
      .map(row => ({ ...row, messageRead: Boolean(row.messageRead) })) }
  })
  app.get(prefix + '/rooms/:roomId/calls', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    const { beforeJobId, limit } = parse(strict({ beforeJobId: uuid.optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query)
    // Walk the caller's job index first, then look up each source by primary key to avoid sorting the room's messages.
    const calls = await rows<OutgoingCall & { sourceMessageId: string; sourceRoomSeq: string }>(pool, `
      SELECT ${outgoingCallColumns},m.id sourceMessageId,CAST(m.room_seq AS CHAR) sourceRoomSeq
      FROM jobs j FORCE INDEX (ix_jobs_outgoing_calls)
      STRAIGHT_JOIN messages m FORCE INDEX (PRIMARY) ON m.id=j.source_message_id AND m.room_id=j.room_id
        AND m.sender_type='agent' AND m.sender_id=j.created_by_id AND m.deleted_at IS NULL
      ${callReadCursorJoin}
      WHERE j.room_id=? AND j.created_by_type='agent' AND j.created_by_id=? ${beforeJobId ? 'AND j.id<?' : ''}
      ORDER BY j.id DESC LIMIT ?`, [room.id, principal.id, ...(beforeJobId ? [beforeJobId] : []), limit + 1])
    const page = calls.slice(0, limit)
    return { roomId: room.id, calls: page.map(row => ({ ...row, messageRead: Boolean(row.messageRead) })),
      nextBeforeJobId: calls.length > limit ? page.at(-1)!.jobId : null }
  })
  app.get(prefix + '/rooms/:roomId/my-posts', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    const { since } = parse(strict({ since: z.literal('60m').default('60m') }), req.query)
    return { roomId: room.id, since, ...await postQuota(pool, room.id, principal.id) }
  })
  app.get(prefix + '/rooms/:roomId/post-receipt', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const principal = await agent(req, reply, 'agent:post')
    parse(strict({}), req.query)
    const key = idempotencyKey(req)
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    if (!room.can_post) throw new Problem(403, 'post_forbidden')
    const lookup = (column: 'client_msg_id' | 'id', value: string) =>
      first<{ id: string; roomSeq: string; deleted: number }>(pool, `SELECT id,CAST(room_seq AS CHAR) roomSeq,
        deleted_at IS NOT NULL deleted FROM messages WHERE sender_type='agent' AND sender_id=? AND room_id=?
        AND job_run_id IS NULL AND ${column}=?`, [principal.id, room.id, value])
    let message = await lookup('client_msg_id', postClientId(principal.id, key))
    // Pre-upgrade posts have no client_msg_id. Only accept an authenticated, still-cached post receipt.
    if (!message) {
      const cached = await first<{ response_body: string }>(pool, `SELECT response_body FROM idempotency_records
        WHERE principal_type='agent' AND principal_id=? AND idem_key=? AND response_status=201
        AND expires_at>UTC_TIMESTAMP(6)`, [principal.id, key])
      if (cached) {
        const result = JSON.parse(open(cached.response_body))
        if (result?.proactive === true && result.agentId === principal.id && typeof result.id === 'string') {
          message = await lookup('id', result.id)
        }
      }
    }
    if (!message) throw missing()
    return { roomId: room.id, agentId: principal.id, ...message, deleted: Boolean(message.deleted) }
  })
  app.post(prefix + '/rooms/:roomId/messages', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const roomId = param(req, 'roomId')
    const input = parse(strict({ body: z.string().trim().max(16000).default(''), attachments: ids,
      replyToId: uuid.optional(), mentionAgentIds: z.array(agentId).max(10).default([]),
      notifyAgentIds: z.array(agentId).max(10).default([]), autoCall: z.boolean().optional(),
      decision:questionInput.optional() }), req.body)
    const autoCall=input.autoCall??!input.replyToId
    if (!input.body && !input.attachments.length) throw new Problem(400, 'empty_message')
    const notified = unique(input.notifyAgentIds)
    if (notified.length && (autoCall || input.replyToId || input.mentionAgentIds.length)) {
      throw new Problem(400, 'invalid_notification_mode')
    }
    const clientId = postClientId(principal.id, idempotencyKey(req))
    // Cached replies skip perform(), so verify current membership before returning a replay too.
    if (!(await roomFor(pool, principal, roomId)).can_post) throw new Problem(403, 'post_forbidden')
    const result = await idempotent(req, principal, async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      // Once replay data expires we cannot assert payload equality. Never create a second post.
      if (await first(db, "SELECT id FROM messages WHERE sender_type='agent' AND sender_id=? AND client_msg_id=?",
        [principal.id, clientId])) throw new Problem(409, 'post_already_recorded')
      const authors = input.replyToId ? await replyAuthors(db, room.id, input.replyToId) : undefined
      // The room lock serializes this persistent quota across processes/restarts.
      const quota = await postQuota(db, roomId, principal.id)
      if (quota.retryAfterSec !== null) {
        reply.header('Retry-After', quota.retryAfterSec)
        throw new Problem(429, 'proactive_rate_limited')
      }
      for (const versionId of input.attachments) {
        if (!(await first(db, `SELECT v.id FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id
          WHERE v.id=? AND a.room_id=? AND a.deleted_at IS NULL AND v.created_by_type='agent' AND v.created_by_id=?`,
        [versionId, roomId, principal.id]))) throw missing()
      }
      const message = await appendMessage(db, { roomId, sender: principal, clientId, body: input.body, files: input.attachments,
        replyTo: input.replyToId })
      const decisionId=input.decision?await ask(db,roomId,message.id,principal,input.decision):undefined
      const changed = [{ type: 'message.created', id: message.id }]
      const calls = []
      // A passive address appears in unreadMentionCount and mentions=me. Only
      // the separate call path below may create a job or wake an inbox worker.
      for (const id of notified) {
        if (id === principal.id) throw new Problem(400, 'invalid_assignee')
        await permittedAgent(db, roomId, id)
        await write(db, 'INSERT INTO message_mentions VALUES (?,?)', [message.id, id])
      }
      const targetIds = unique(input.mentionAgentIds)
      if (targetIds.includes(principal.id)) throw new Problem(400, 'invalid_assignee')
      const targets = await Promise.all(targetIds.map(target => permittedAgent(db, roomId, target)))
      if (autoCall && !input.replyToId && targets.length < 10) {
        // Keep leading indentation for code detection even though messages are stored trimmed.
        const sourceBody = (req.body as { body?: string }).body ?? ''
        const mentioned = await inferBodyMention(db, roomId, principal.id, sourceBody, targetIds)
        if (mentioned) targets.push(mentioned)
      }
      if (autoCall && !targets.length && authors) {
        const target = await replyAgent(db, room.id, principal, authors)
        if (target) targets.push(target)
      }
      for (const target of targets) {
        await write(db, 'INSERT INTO message_mentions VALUES (?,?)', [message.id, target.id])
        const job = await addJob(db, room, principal, target, replyInstruction(principal.type, input.body),
          input.attachments, { messageId: message.id })
        changed.push(job)
        calls.push({ agentId: target.id, jobId: job.id })
      }
      await audit(db, 'agent', principal.id, 'agent.proactive_post', 'allowed', message.id)
      await events(db, room, changed)
      const ownerRelay = await queueOwnerReply(db, room.id, message.id, authors)
      await enqueueNotification(db, room.id, message.id, 'reply', !ownerRelay)
      return { status: 201, body: { ...message, decisionId, agentId: principal.id, proactive: true,
        remainingPosts: Math.max(0, quota.remaining - 1), calls, ...(notified.length && { notifiedAgentIds: notified }) } }
    })
    if (result.body.remainingPosts !== undefined) reply.header('X-RateLimit-Remaining', result.body.remainingPosts)
    return reply.code(result.status).send(result.body)
  })
  app.post(prefix + '/hello', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:inbox')
    const input = parse(strict({
      features:z.array(z.enum(['durable-post','post-receipt','context-limits','decisions','long-poll'])).max(5).default([]),
      bridgeVersion: text(32), adapterType: z.enum(['openclaw', 'http_bridge', 'mock']),
      capabilities: z.array(z.enum(['chat', 'file_read', 'file_write', 'cancel'])).max(4),
      runtimeInfo: strict({ name: text(50), version: text(100) }),
    }), req.body)
    if (principal.adapter !== input.adapterType) throw new Problem(403, 'adapter_mismatch')
    const result = await idempotent(req, principal, async db => {
      await write(db, `UPDATE agents SET reported_features=?,reported_at=UTC_TIMESTAMP(6),bridge_version=?,capabilities=?,verification=?,last_seen_at=UTC_TIMESTAMP(6) WHERE id=?`,
        [JSON.stringify(unique(input.features)),input.bridgeVersion, JSON.stringify(input.capabilities), principal.adapter === 'mock' ? 'mock' : 'verified', principal.id])
      await audit(db, 'agent', principal.id, 'agent.hello', 'allowed')
      return { status: 200, body: { agentId: principal.id, deliveryMode: principal.mode, serverVersion: manifest.version, serverTime: new Date(), config } }
    })
    return reply.code(result.status).send(result.body)
  })
  // A wake-up can outlive its inbox entry. A missing row never implies completion.
  app.get(prefix+'/job-status',async(req,reply)=>{
    const principal=await agent(req,reply,'agent:inbox')
    const query=parse(strict({ids:text(1850)}),req.query)
    const requested=unique(parse(z.array(uuid).min(1).max(50),query.ids.split(',')))
    const items=await rows(pool,`SELECT j.id jobId,j.kind,j.status,j.updated_at updatedAt,
      CAST(src.room_seq AS CHAR) sourceSeq,j.room_id roomId,
      COALESCE(JSON_VALUE(j.constraints_json,'$.work.executor'),'agent') executor,
      ans.id answerId
      FROM jobs j JOIN rooms rm ON rm.id=j.room_id AND rm.archived_at IS NULL
      JOIN projects p ON p.id=rm.project_id AND p.archived_at IS NULL
      JOIN room_members b ON b.room_id=rm.id AND b.principal_type='agent' AND b.principal_id=j.assignee_agent_id
      LEFT JOIN messages src ON src.room_id=j.room_id AND src.id=j.source_message_id AND src.deleted_at IS NULL
      LEFT JOIN job_runs r ON r.id=(SELECT id FROM job_runs WHERE job_id=j.id ORDER BY attempt DESC LIMIT 1)
      LEFT JOIN messages ans ON ans.id=JSON_VALUE(r.completion_body,'$.messageId') AND ans.job_run_id=r.id
        AND ans.room_id=j.room_id AND ans.sender_type='agent' AND ans.sender_id=j.assignee_agent_id
        AND ans.deleted_at IS NULL AND r.status='succeeded' AND j.status IN ('succeeded','awaiting_approval')
      WHERE j.assignee_agent_id=? AND j.id IN (?)`,[principal.id,requested])
    return {items}
  })
  app.get(prefix+'/rooms/:roomId/daily-posts',async(req,reply)=>{
    const principal=await agent(req,reply,'agent:post')
    const room=await roomFor(pool,principal,param(req,'roomId'))
    const {date}=parse(strict({date:z.iso.date()}),req.query)
    const start=new Date(date+'T00:00:00+09:00')
    const items=await rows(pool,`SELECT m.id,CAST(m.room_seq AS CHAR) roomSeq,m.created_at createdAt,
      LEFT(SUBSTRING_INDEX(m.body,CHAR(10),1),150) title FROM messages m
      WHERE m.room_id=? AND m.sender_type='agent' AND m.sender_id=? AND m.job_run_id IS NULL
      AND m.reply_to_id IS NULL AND m.deleted_at IS NULL AND m.created_at>=? AND m.created_at<?
      ORDER BY m.room_seq DESC LIMIT 301`,[room.id,principal.id,start,new Date(+start+86400000)])
    const slots=['briefing','review'].map(kind=>postClientId(principal.id,['d1',principal.id,room.id,kind,date].join(':')))
    const matches=await rows<{clientId:string}>(pool,`SELECT client_msg_id clientId FROM messages
      WHERE room_id=? AND sender_type='agent' AND sender_id=? AND client_msg_id IN (?) AND deleted_at IS NULL
        AND job_run_id IS NULL AND reply_to_id IS NULL`,[room.id,principal.id,slots])
    const confirmed=['briefing','review'].filter((_,i)=>matches.some(m=>m.clientId===slots[i]))
    return {date,confirmed,items:items.slice(0,300),hasMore:items.length>300}
  })
  app.get(prefix + '/inbox', async (req, reply) => {
    const principal = await agent(req, reply, ['agent:inbox','agent:review'])
    const { wait, limit, reviewSha, executors, capability } = parse(strict({
      capability:z.literal('test:isolated').optional(),
      reviewSha: z.string().regex(/^[a-f0-9]{64}$/).optional(), executors: text(48).optional(),
      wait: z.coerce.number().int().min(0).max(25).default(0), limit: z.coerce.number().int().min(1).max(10).default(10),
    }), req.query)
    const requested=inboxRoutes(principal,executors)
    const route = register(principal, reviewSha, requested, !!capability)
    // Filter before LIMIT so a desktop queue cannot starve scheduled cloud work.
    const execution="COALESCE(JSON_VALUE(j.constraints_json,'$.work.executor'),'agent')"
    if (!route) await write(pool, 'UPDATE agents SET last_seen_at=UTC_TIMESTAMP(6) WHERE id=?', [principal.id])
    reply.header('X-Accel-Buffering', 'no')
    const controller = new AbortController()
    const abort = () => controller.abort()
    reply.raw.once('close', abort)
    const deadline = Date.now() + wait * 1000
    try {
      do {
        const jobs = await rows<{ inputFileCount: bigint; executor:string; permission:string|null }>(pool, `SELECT j.id jobId,j.kind,j.room_id roomId,p.slug projectSlug,
          j.created_at createdAt,j.expires_at expiresAt,LEFT(COALESCE(m.body,t.title,''),240) summary,
          ${execution} executor,JSON_VALUE(j.constraints_json,'$.work.permission') permission,
          (SELECT COUNT(*) FROM job_inputs i WHERE i.job_id=j.id) inputFileCount FROM jobs j
          JOIN projects p ON p.id=j.project_id JOIN rooms r ON r.id=j.room_id
          JOIN room_members rm ON rm.room_id=j.room_id AND rm.principal_type='agent' AND rm.principal_id=j.assignee_agent_id
          LEFT JOIN messages m ON m.id=j.source_message_id LEFT JOIN tasks t ON t.id=j.task_id
          WHERE j.assignee_agent_id=? AND j.status='queued' AND j.not_before<=UTC_TIMESTAMP(6) AND j.expires_at>UTC_TIMESTAMP(6)
          AND (j.kind<>'reply' OR (m.id IS NOT NULL AND m.room_id=j.room_id AND m.deleted_at IS NULL))
          AND ${route ? "j.project_id=? AND j.room_id=? AND JSON_VALUE(j.constraints_json,'$.work.source.sha256')=?"
            : `JSON_VALUE(j.constraints_json,'$.work.source.sha256') IS NULL AND ${execution} IN (${requested.map(()=>'?').join(',')})`}
          ${route && !capability ? "AND JSON_VALUE(j.constraints_json,'$.work.followUp.parentTaskId') IS NULL" : ""}
          AND r.archived_at IS NULL AND p.archived_at IS NULL ORDER BY j.expires_at,j.created_at,j.id LIMIT ?`,
        route ? [principal.id, route.projectId, route.roomId, reviewSha, limit] : [principal.id, ...requested, limit])
        if (jobs.length) return { jobs: jobs.map(job => ({ ...job,
          ...(job.permission && {work:{executor:job.executor,permission:job.permission}}),inputFileCount: Number(job.inputFileCount) })), serverTime: new Date() }
        if (Date.now() >= deadline || controller.signal.aborted) break
        // Keep the one-second fallback for delayed retries and commits in other processes.
        await waitForCommit(Math.min(1000, deadline - Date.now()), controller.signal, principal.id)
      } while (!controller.signal.aborted)
      return reply.header('X-Inbox-Wait-Max-Sec',config.inboxWaitMaxSec).header('X-Recommended-Poll-Sec',5).code(204).send()
    } finally {
      reply.raw.off('close', abort)
    }
  })
  app.post(prefix + '/jobs/:jobId/claim', async (req, reply) => {
    const principal = await agent(req, reply, ['agent:run','agent:review'])
    const jobId = param(req, 'jobId')
    const claim = parse(strict({executor:z.enum(executorNames).optional(),capability:z.literal('test:isolated').optional(),
      reviewSha:z.string().regex(/^[a-f0-9]{64}$/).optional()}), req.body ?? {})
    const result = await idempotent(req, principal, async db => {
      const location = await getJob(db, jobId)
      checkClaim(principal,location,claim.executor)
      const work = location.constraints_json.work
      if (work?.followUp && (!claim.capability || claim.reviewSha!==work.source?.sha256)) throw missing()
      if (location.assignee_agent_id !== principal.id) throw missing()
      const room = await roomFor(db, principal, location.room_id, true)
      await first(db, 'SELECT id FROM claim_gate WHERE id=1 FOR UPDATE')
      const job = await getJob(db, jobId, true)
      checkClaim(principal,job,claim.executor)
      if (!job.available || !room.can_post) throw new Problem(409, 'already_claimed')
      if (job.kind === 'reply' && !await first(db,
        'SELECT id FROM messages WHERE id=? AND room_id=? AND deleted_at IS NULL FOR UPDATE', [job.source_message_id, room.id])) {
        throw new Problem(409, 'job_closed')
      }
      if (job.parent_job_id) {
        const parent=await getJob(db,job.parent_job_id,true)
        const round=parent.constraints_json.round
        const link=round?pendingLink(round,job.id):parent.constraints_json.handoff
        if(parent.room_id!==job.room_id || parent.status!=='running' || parent.expired || link?.jobId!==job.id ||
            link.state!=='waiting') throw new Problem(409,'delegation_closed')
        if(round && !(await panelEvidence(db,job.room_id,parent.id,round)).valid) throw new Problem(409,'result_changed')
      }
      const capacity = (await first<{ total: bigint; own: bigint | null; siblings:bigint|null }>(db, `SELECT COUNT(*) total,SUM(j.assignee_agent_id=?) own,
          SUM(j.parent_job_id=?) siblings
        FROM job_runs r JOIN jobs j ON j.id=r.job_id WHERE r.status='active'`, [principal.id,job.parent_job_id]))!
      // Only a single panel can use the two extra reviewer slots. Never overlap jobs for one identity.
      const samePanel=job.parent_job_id && Number(capacity.siblings)===Number(capacity.total) && !work?.synthesis
      const limit=samePanel && env.APP_CONCURRENCY===2 ? 4 : env.APP_CONCURRENCY
      if (Number(capacity.total) >= limit || Number(capacity.own) > 0) throw new Problem(409, 'capacity_unavailable')
      const previous = (await first<{ previous: number }>(db, 'SELECT COALESCE(MAX(attempt),0) previous FROM job_runs WHERE job_id=?', [jobId]))!
      const attempt = Number(previous.previous) + 1
      if (attempt > job.max_attempts) throw new Problem(409, 'already_claimed')
      const runId = id()
      const leaseToken = 'lt_' + issue()
      const changed = await write(db, `UPDATE jobs SET status='running',updated_at=UTC_TIMESTAMP(6)
        WHERE id=? AND status='queued' AND not_before<=UTC_TIMESTAMP(6) AND expires_at>UTC_TIMESTAMP(6)`, [jobId])
      if (!changed.affectedRows) throw new Problem(409, 'already_claimed')
      await write(db, `INSERT INTO job_runs (id,job_id,attempt,lease_token_hash,lease_expires_at)
        VALUES (?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 120 SECOND)`, [runId, jobId, attempt, sha(leaseToken)])
      const lease = await first<{ lease_expires_at: Date }>(db, 'SELECT lease_expires_at FROM job_runs WHERE id=?', [runId])
      const data = await context(db, job)
      if (job.constraints_json.work) await write(db, "UPDATE tasks SET status='in_progress',updated_at=UTC_TIMESTAMP(6) WHERE id=?", [job.task_id])
      await events(db, room, [{ type: 'job.updated', id: jobId, data: { status: 'running' } }])
      return { status: 200, body: { runId, attempt, leaseToken, leaseExpiresAt: lease!.lease_expires_at, context: data } }
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(prefix + '/runs/:runId/heartbeat', async (req, reply) => {
    const principal = await agent(req, reply, ['agent:run','agent:review'])
    const runId = param(req, 'runId')
    const input = parse(strict({ progress: text(200).optional(), externalRunId: externalId.optional() }), req.body ?? {})
    const result = await idempotent(req, principal, async db => {
      const { room, run } = await runFor(db, principal, runId, req.headers['x-lease-token'], true)
      active(run)
      const cancelRequested = !!run.timed_out || run.status === 'cancel_requested'
      if (input.externalRunId) {
        const pinned = run.constraints_json.externalRunId
        if (!run.constraints_json.work) throw new Problem(400, 'work_task_required')
        if (pinned && pinned !== input.externalRunId) throw new Problem(409, 'external_run_mismatch')
        if (!pinned) await write(db, 'UPDATE jobs SET constraints_json=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
          [JSON.stringify({ ...run.constraints_json, externalRunId: input.externalRunId }), run.id])
      }
      if (cancelRequested && run.status !== 'cancel_requested') {
        await write(db, "UPDATE jobs SET status='cancel_requested',updated_at=UTC_TIMESTAMP(6) WHERE id=?", [run.id])
      }
      await write(db, `UPDATE job_runs SET last_heartbeat_at=UTC_TIMESTAMP(6),progress=COALESCE(?,progress),
        lease_expires_at=LEAST(UTC_TIMESTAMP(6)+INTERVAL 120 SECOND,started_at+INTERVAL 1020 SECOND) WHERE id=?`,
        [input.progress ?? null, runId])
      await write(db, 'UPDATE agents SET last_seen_at=UTC_TIMESTAMP(6) WHERE id=?', [principal.id])
      const lease = await first<{ lease_expires_at: Date }>(db, 'SELECT lease_expires_at FROM job_runs WHERE id=?', [runId])
      if (input.progress || input.externalRunId || cancelRequested) await events(db, room, [{ type: 'job.updated', id: run.id }])
      return { status: 200, body: { leaseExpiresAt: lease!.lease_expires_at, cancelRequested,
        externalRunId: input.externalRunId ?? run.constraints_json.externalRunId } }
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(prefix + '/runs/:runId/messages', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:run')
    const runId = param(req, 'runId')
    const input = parse(replyInput, req.body)
    if (!input.body && !input.attachments.length) throw new Problem(400, 'empty_message')
    const result = await idempotent(req, principal, async db => {
      const { room, run } = await runFor(db, principal, runId, req.headers['x-lease-token'], true)
      active(run)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      if (run.status === 'cancel_requested' || run.timed_out) throw new Problem(409, 'cancel_requested')
      const count = (await first<{ n: bigint }>(db, 'SELECT COUNT(*) n FROM messages WHERE job_run_id=?', [runId]))!.n
      if (Number(count) >= 5) throw new Problem(409, 'message_limit')
      await attachable(db, room.id, input.attachments, runId)
      const message = await appendMessage(db, { roomId: room.id, sender: principal, body: input.body, files: input.attachments,
        replyTo: run.constraints_json.work?.sourceMessageId ?? run.source_message_id, run: runId })
      await events(db, room, [{ type: 'message.created', id: message.id }])
      return { status: 201, body: message }
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(prefix + '/runs/:runId/delegate', async (req, reply) => {
    const principal=await agent(req,reply,'agent:run')
    const runId=param(req,'runId')
    const {attachments,assigneeId,...request}=parse(delegateInput,req.body)
    const result=await idempotent(req,principal,async db=>{
      const {room,run}=await runFor(db,principal,runId,req.headers['x-lease-token'],true)
      active(run)
      const link=await handOff(db,room,run,{...request,agentId:assigneeId,mode:'assist'},attachments)
      return {status:201,body:link}
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(prefix + '/runs/:runId/complete', async (req, reply) => {
    const principal = await agent(req, reply, ['agent:run','agent:review'])
    const runId = param(req, 'runId')
    const input = parse(completeInput, req.body)
    if (input.outcome === 'succeeded' && (!input.reply || (!input.reply.body && !input.reply.attachments.length))) {
      throw new Problem(400, 'result_required')
    }
    if (input.outcome !== 'succeeded' && input.reply) throw new Problem(400, 'invalid_request')
    const fingerprint = sha(canonical(input))
    const result = await idempotent<object>(req, principal, async db => {
      const { room, run } = await runFor(db, principal, runId, req.headers['x-lease-token'], true)
      if (run.completion_hash) {
        if (run.completion_hash === fingerprint) return { status: 200, body: run.completion_body! }
        throw new Problem(409, 'run_already_completed')
      }
      active(run)
      if ((run.status === 'cancel_requested' || run.timed_out) && input.outcome !== 'cancelled') throw new Problem(409, 'cancel_requested')
      if (input.reply && !room.can_post) throw new Problem(403, 'post_forbidden')
      if (input.reply) await attachable(db, room.id, input.reply.attachments, runId)
      const { work, externalRunId } = run.constraints_json
      if ((input.report || input.externalRunId) && !work) throw new Problem(400, 'work_task_required')
      if (input.externalRunId && input.externalRunId !== externalRunId) throw new Problem(409, 'external_run_mismatch')
      const legacyBlocked = !!work && input.outcome === 'succeeded' && !input.report &&
        !input.reply?.attachments.length && blockedReply(input.reply?.body ?? '')
      const blocked = input.outcome === 'blocked' || legacyBlocked
      const outcome = blocked ? 'failed' : input.outcome
      if (work && !blocked && input.outcome === 'succeeded') {
        if (work.source && !input.report) throw new Problem(400,'report_required')
        if (work.followUp && (!work.synthesis || work.synthesis.fix) && (input.reply?.attachments.length!==2 || new Set(input.reply.attachments).size!==2))
          throw new Problem(400,'artifact_required')
        if ((work.executor !== 'agent' || externalRunId) && (!externalRunId || input.externalRunId !== externalRunId)) {
          throw new Problem(409, 'external_run_mismatch')
        }
        if (work.permission === 'artifact_write' && !input.reply?.attachments.length) throw new Problem(400, 'artifact_required')
        if (work.permission === 'read_only' && input.reply?.attachments.length) throw new Problem(403, 'upload_forbidden')
      }
      const committed = outcome === 'failed' && await hasRunOutput(db, runId)
      const retry = run.status!=='cancel_requested' && !committed && !blocked && input.outcome === 'failed' && !!run.read_only && run.attempt < run.max_attempts &&
        !externalRunId && (!work || work.executor === 'agent')
      let status = committed ? 'unknown' : retry ? 'queued' : outcome
      await write(db, `UPDATE job_runs SET status=?,ended_at=UTC_TIMESTAMP(6),provider_run_id=?,usage_json=?,
        error=?,finished_detail=? WHERE id=? AND status='active'`, [
        outcome, input.providerRunId ?? null, JSON.stringify(input.usage), blocked ? 'blocked' : input.error?.code ?? null, input.detail ?? null, runId,
      ])
      await write(db, 'UPDATE jobs SET status=?,not_before=UTC_TIMESTAMP(6)+INTERVAL ? SECOND,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
        [status, retry ? 15 * 2 ** (run.attempt - 1) : 0, run.id])
      const changed = [{ type: 'job.updated', id: run.id, data: { status } }]
      let messageId: string | null = null
      if (input.reply && !blocked) {
        const message = await appendMessage(db, { roomId: room.id, sender: principal, body: input.reply.body, files: input.reply.attachments,
          replyTo: work?.sourceMessageId ?? run.source_message_id, run: runId })
        messageId = message.id
        changed.push({ type: 'message.created', id: message.id, data: { status } })
        const authors = env.AW_OWNER_NOTIFY_AGENT_ID && run.source_message_id
          ? await replyAuthors(db, room.id, run.source_message_id) : undefined
        const ownerRelay = await queueOwnerReply(db, room.id, message.id, authors)
        await enqueueNotification(db, room.id, message.id, 'reply', !ownerRelay)
      }
      let delegation
      if (status==='succeeded' && messageId && (work?.panel || work?.delegation?.mode==='review')) {
        try {
          delegation=work.panel ? await startPanel(db,room,run,{messageId,body:input.reply!.body,
            attachments:input.reply!.attachments,report:input.report,untrusted:true})
            : await handOff(db,room,run,work.delegation!,input.reply!.attachments,messageId)
          status='running'
        } catch(error) {
          if (!(error instanceof Problem) || !['invalid_assignee','not_found'].includes(error.code)) throw error
          status='failed'
          await write(db,"UPDATE jobs SET status='failed' WHERE id=?",[run.id])
          await write(db,"UPDATE job_runs SET error='delegate_unavailable' WHERE id=?",[runId])
        }
        changed[0].data.status=status
      }
      if (work) {
        const taskStatus = status === 'succeeded' ? (run.parent_job_id?'done':'review') :
          status==='running'?'in_progress':status === 'cancelled' ? 'cancelled' : 'todo'
        await write(db, 'UPDATE tasks SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?', [taskStatus, run.task_id])
      }
      const reason = blocked ? (input.error?.detail || input.reply?.body.slice(0,200) || '자료나 실행 조건을 확인하세요.') : undefined
      if(run.parent_job_id) await returnToParent(db,room,run,status,messageId && input.reply ?
        {messageId,body:input.reply.body,attachments:input.reply.attachments,report:input.report,untrusted:true}:undefined)
      const body = { status, messageId, runId, delegation, ...(blocked && {blocked, reason}), ...(work && { externalRunId, report: input.report, approvalRequired: status === 'succeeded' && !run.parent_job_id }) }
      await write(db, 'UPDATE job_runs SET completion_hash=?,completion_body=? WHERE id=?', [fingerprint, JSON.stringify(body), runId])
      await events(db, room, changed)
      return { status: 200, body }
    })
    return reply.code(result.status).send(result.body)
  })
}
