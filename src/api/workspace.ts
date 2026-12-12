import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { user } from './auth.js'
import { first, id, pool, rows, transaction, write } from './db.js'
import { addJob, appendMessage, attachable, context, events, getJob, idempotent, permittedAgent, replyAgent, replyAuthors, roomFor } from './domain.js'
import { describeMessages, messageColumns, messageJoins } from './chat.js'
import type { ChatMessage } from './chat.js'
import { listFiles } from './files.js'
import { agentId, ids, missing, param, parse, Problem, strict, text, unique, uuid } from './problem.js'

const base = '/api/v1'
const roomInput = strict({ title: text(200), kind: z.enum(['dm', 'project']).default('project'), agentIds: z.array(agentId).max(20).default([]) })
const messageInput = strict({
  clientMsgId: uuid, body: z.string().trim().max(16000).default(''), replyToId: uuid.optional(),
  mentionAgentIds: z.array(agentId).max(10).default([]), attachments: ids, autoCall: z.boolean().default(true),
})
const jobStates = z.enum(['todo', 'in_progress', 'review', 'done', 'cancelled'])
const roomAgents = `SELECT a.id,a.display_name name,a.adapter_type adapter,a.delivery_mode mode,
  a.schedule_hint scheduleHint,a.verification,a.enabled,a.last_seen_at lastSeenAt,
  CASE WHEN a.enabled=0 THEN 'disabled' WHEN a.delivery_mode='manual' THEN 'manual'
       WHEN a.verification='unverified' THEN 'unverified'
       WHEN EXISTS(SELECT 1 FROM jobs j JOIN job_runs r ON r.job_id=j.id WHERE j.assignee_agent_id=a.id AND r.status='active'
           AND r.lease_expires_at>UTC_TIMESTAMP(6)) THEN 'busy'
       WHEN a.delivery_mode='scheduled' THEN 'scheduled'
       WHEN a.last_seen_at>=UTC_TIMESTAMP(6)-INTERVAL 90 SECOND THEN 'online'
       ELSE 'offline' END status`
const taskColumns = `t.id,t.title,t.status,t.assignee_id assigneeId,
  COALESCE(a.display_name,u.display_name) assigneeName,t.next_action nextAction`

export function workspaceRoutes(app: FastifyInstance) {
  app.get(base + '/workspace', async (req, reply) => {
    const principal = await user(req, reply)
    const cursor = (await first<{ last_seq: bigint }>(pool, 'SELECT last_seq FROM stream_counter WHERE id=1'))!.last_seq.toString()
    const [projects, rooms, agents] = await Promise.all([
      rows(pool, 'SELECT id,name,slug,description FROM projects WHERE owner_user_id=? AND archived_at IS NULL ORDER BY created_at', [principal.id]),
      rows(pool, `SELECT r.id,r.project_id projectId,r.title,r.kind FROM rooms r JOIN projects p ON p.id=r.project_id
        JOIN room_members m ON m.room_id=r.id WHERE r.archived_at IS NULL AND p.archived_at IS NULL
        AND m.principal_type='user' AND m.principal_id=? ORDER BY r.created_at`, [principal.id]),
      rows(pool, roomAgents + ' FROM agents a WHERE a.owner_user_id=? ORDER BY a.created_at', [principal.id]),
    ])
    return { cursor, projects, rooms, agents }
  })
  app.post(base + '/projects', async (req, reply) => {
    const principal = await user(req, reply)
    const input = parse(strict({ name: text(200), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/), description: text(2000).optional() }), req.body)
    const projectId = id()
    await write(pool, 'INSERT INTO projects (id,owner_user_id,slug,name,description) VALUES (?,?,?,?,?)',
      [projectId, principal.id, input.slug, input.name, input.description ?? null])
    return reply.code(201).send({ id: projectId })
  })
  app.post(base + '/projects/:projectId/rooms', async (req, reply) => {
    const principal = await user(req, reply)
    const projectId = param(req, 'projectId')
    const input = parse(roomInput, req.body)
    const roomId = id()
    await transaction(async db => {
      if (!(await first(db, 'SELECT id FROM projects WHERE id=? AND owner_user_id=? AND archived_at IS NULL FOR UPDATE', [projectId, principal.id]))) throw missing()
      await write(db, 'INSERT INTO rooms (id,project_id,kind,title) VALUES (?,?,?,?)', [roomId, projectId, input.kind, input.title])
      await write(db, "INSERT INTO room_members (room_id,principal_type,principal_id) VALUES (?,'user',?)", [roomId, principal.id])
      for (const agent of unique(input.agentIds)) {
        const added = await write(db, `INSERT INTO room_members (room_id,principal_type,principal_id)
          SELECT ?,'agent',id FROM agents WHERE id=? AND owner_user_id=? AND enabled=1`, [roomId, agent, principal.id])
        if (!added.affectedRows) throw new Problem(400, 'invalid_assignee')
      }
      await events(db, { id: roomId, project_id: projectId }, [{ type: 'room.updated', id: roomId }])
    })
    return reply.code(201).send({ id: roomId })
  })
  app.put(base + '/rooms/:roomId/members', async (req, reply) => {
    const principal = await user(req, reply)
    const roomId = param(req, 'roomId')
    const { agentIds } = parse(strict({ agentIds: z.array(agentId).max(20) }), req.body)
    await transaction(async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (!(await first(db, 'SELECT id FROM projects WHERE id=? AND owner_user_id=?', [room.project_id, principal.id]))) throw missing()
      await write(db, "DELETE FROM room_members WHERE room_id=? AND principal_type='agent'", [room.id])
      for (const member of unique(agentIds)) {
        const inserted = await write(db, `INSERT INTO room_members (room_id,principal_type,principal_id)
          SELECT ?,'agent',id FROM agents WHERE id=? AND owner_user_id=?`, [roomId, member, principal.id])
        if (!inserted.affectedRows) throw new Problem(400, 'invalid_assignee')
      }
      await events(db, room, [{ type: 'room.updated', id: room.id }])
    })
    return reply.code(204).send()
  })
  app.get(base + '/rooms/:roomId/messages', async (req, reply) => {
    const principal = await user(req, reply)
    const room = await roomFor(pool, principal, param(req, 'roomId'))
    const { before, view } = parse(strict({
      before: z.string().regex(/^\d{1,19}$/).optional(), view: z.literal('history').optional(),
    }), req.query)
    if (view && !before) throw new Problem(400, 'invalid_request', 'before')
    const messages = await rows<ChatMessage>(pool, `
      SELECT ${messageColumns} FROM messages m ${messageJoins}
      WHERE m.room_id=? AND (? IS NULL OR m.room_seq<?) ORDER BY m.room_seq DESC LIMIT 101`,
    [room.id, before ?? null, before ?? null])
    const page = messages.slice(0, 100).reverse()
    const nextBefore = messages.length > 100 ? page[0].roomSeq.toString() : null
    // Older pages only extend the timeline. Keep the original full response for existing clients.
    if (view === 'history') return { messages: await describeMessages(page, room.id, principal), before: nextBefore }
    const [visible, jobs, agents, tasks, files] = await Promise.all([
      describeMessages(page, room.id, principal),
      rows(pool, `SELECT j.id,j.source_message_id messageId,j.task_id taskId,j.status,
        IF(a.delivery_mode='manual',NULL,j.expires_at) expiresAt,j.assignee_agent_id agentId,a.display_name agentName,
        a.delivery_mode mode,a.schedule_hint scheduleHint,a.verification,
        IF(c.last_read_seq >= source.room_seq,1,0) messageRead,
        (SELECT r.progress FROM job_runs r WHERE r.job_id=j.id ORDER BY r.attempt DESC LIMIT 1) progress,
        (SELECT r.finished_detail FROM job_runs r WHERE r.job_id=j.id ORDER BY r.attempt DESC LIMIT 1) detail
        FROM jobs j JOIN agents a ON a.id=j.assignee_agent_id
        LEFT JOIN messages source ON source.id=j.source_message_id AND source.room_id=j.room_id
        LEFT JOIN agent_room_cursors c ON c.room_id=j.room_id AND c.agent_id=j.assignee_agent_id
        WHERE j.room_id=? ORDER BY j.created_at DESC LIMIT 100`, [room.id]),
      rows(pool, roomAgents + `,IF(c.last_read_seq>0,c.updated_at,NULL) roomReadAt FROM agents a
        JOIN room_members m ON m.principal_type='agent' AND m.principal_id=a.id
        LEFT JOIN agent_room_cursors c ON c.room_id=m.room_id AND c.agent_id=a.id
        WHERE m.room_id=? ORDER BY m.joined_at`, [room.id]),
      rows(pool, `SELECT ${taskColumns} FROM tasks t LEFT JOIN agents a ON t.assignee_type='agent' AND a.id=t.assignee_id
        LEFT JOIN users u ON t.assignee_type='user' AND u.id=t.assignee_id WHERE t.room_id=? ORDER BY t.created_at DESC`, [room.id]),
      listFiles(room.id),
    ])
    return { messages: visible, before: nextBefore, agents, jobs, tasks, files }
  })
  app.post(base + '/rooms/:roomId/messages', async (req, reply) => {
    const principal = await user(req, reply)
    const roomId = param(req, 'roomId')
    const input = parse(messageInput, req.body)
    if (!input.body && !input.attachments.length) throw new Problem(400, 'empty_message')
    const result = await transaction(async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      const previous = await first<{ id: string; room_id: string; room_seq: bigint }>(db, `SELECT id,room_id,room_seq FROM messages
        WHERE sender_type='user' AND sender_id=? AND client_msg_id=?`, [principal.id, input.clientMsgId])
      if (previous) {
        if (previous.room_id !== room.id) throw new Problem(409, 'client_id_collision')
        return { status: 200, body: { id: previous.id, roomSeq: previous.room_seq.toString() } }
      }
      const authors = input.replyToId ? await replyAuthors(db, room.id, input.replyToId) : undefined
      await attachable(db, room.id, input.attachments)
      const message = await appendMessage(db, { roomId, sender: principal, body: input.body, files: input.attachments,
        replyTo: input.replyToId, clientId: input.clientMsgId })
      const changed = [{ type: 'message.created', id: message.id }]
      const targets = await Promise.all(unique(input.mentionAgentIds).map(target => permittedAgent(db, roomId, target)))
      if (input.autoCall && !targets.length && authors) {
        const target = await replyAgent(db, room.id, principal, authors)
        if (target) targets.push(target)
      }
      for (const target of targets) {
        await write(db, 'INSERT INTO message_mentions VALUES (?,?)', [message.id, target.id])
        changed.push(await addJob(db, room, principal, target, input.body || '첨부 파일을 검토해 주세요.', input.attachments, { messageId: message.id }))
      }
      await events(db, room, changed)
      return { status: 201, body: message }
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(base + '/rooms/:roomId/tasks', async (req, reply) => {
    const principal = await user(req, reply)
    const roomId = param(req, 'roomId')
    const input = parse(strict({
      title: text(300), nextAction: z.string().trim().max(500).default(''), assigneeId: agentId.nullish(), attachments: ids,
    }), req.body)
    const result = await idempotent(req, principal, async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      await attachable(db, roomId, input.attachments)
      const taskId = id()
      const target = input.assigneeId ? await permittedAgent(db, roomId, input.assigneeId) : undefined
      await write(db, `INSERT INTO tasks (id,project_id,room_id,title,assignee_type,assignee_id,next_action,created_by)
        VALUES (?,?,?,?,?,?,?,?)`, [taskId, room.project_id, roomId, input.title, target ? 'agent' : 'user',
        target?.id ?? principal.id, input.nextAction, principal.id])
      const changed = [{ type: 'task.updated', id: taskId }]
      if (target) changed.push(await addJob(db, room, principal, target, [input.title, input.nextAction].filter(Boolean).join('\n'),
        input.attachments, { taskId }))
      await events(db, room, changed)
      return { status: 201, body: { id: taskId } }
    })
    return reply.code(result.status).send(result.body)
  })
  app.patch(base + '/rooms/:roomId/tasks/:taskId', async (req, reply) => {
    const principal = await user(req, reply)
    const taskId = param(req, 'taskId')
    const input = parse(strict({ status: jobStates, nextAction: z.string().max(500) }), req.body)
    await transaction(async db => {
      const room = await roomFor(db, principal, param(req, 'roomId'), true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      if (!(await first(db, 'SELECT id FROM tasks WHERE id=? AND room_id=?', [taskId, room.id]))) throw missing()
      await write(db, 'UPDATE tasks SET status=?,next_action=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?', [input.status, input.nextAction, taskId])
      await events(db, room, [{ type: 'task.updated', id: taskId }])
    })
    return reply.code(204).send()
  })
  app.post(base + '/jobs/:jobId/cancel', async (req, reply) => {
    const principal = await user(req, reply)
    const jobId = param(req, 'jobId')
    return transaction(async db => {
      const job = await getJob(db, jobId)
      const room = await roomFor(db, principal, job.room_id, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      const current = await getJob(db, jobId, true)
      const status = current.status === 'queued' ? 'cancelled' : current.status === 'running' ? 'cancel_requested' : current.status
      if (status !== current.status) {
        await write(db, 'UPDATE jobs SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?', [status, jobId])
        await events(db, room, [{ type: 'job.updated', id: jobId, data: { status } }])
      }
      return { status }
    })
  })
  app.get(base + '/jobs/:jobId/manual', async (req, reply) => {
    const principal = await user(req, reply)
    return transaction(async db => {
      const job = await getJob(db, param(req, 'jobId'))
      await roomFor(db, principal, job.room_id)
      if (job.delivery_mode !== 'manual' || job.status !== 'queued') throw missing()
      return context(db, job)
    })
  })
  app.post(base + '/jobs/:jobId/manual', async (req, reply) => {
    const principal = await user(req, reply)
    const jobId = param(req, 'jobId')
    const input = parse(strict({ body: z.string().trim().max(16000).default(''), attachments: ids }), req.body)
    if (!input.body && !input.attachments.length) throw new Problem(400, 'empty_message')
    const result = await idempotent(req, principal, async db => {
      const job = await getJob(db, jobId)
      const room = await roomFor(db, principal, job.room_id, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      const current = await getJob(db, jobId, true)
      if (current.delivery_mode !== 'manual' || current.status !== 'queued') throw new Problem(409, 'job_closed')
      await attachable(db, room.id, input.attachments)
      const message = await appendMessage(db, { roomId: room.id, sender: principal,
        body: current.display_name + ' 결과 (수동 전달)\n\n' + input.body, files: input.attachments, replyTo: job.source_message_id })
      await write(db, "UPDATE jobs SET status='succeeded',updated_at=UTC_TIMESTAMP(6) WHERE id=?", [job.id])
      await events(db, room, [{ type: 'message.created', id: message.id }, { type: 'job.updated', id: job.id, data: { status: 'succeeded' } }])
      return { status: 201, body: message }
    })
    return reply.code(result.status).send(result.body)
  })
}
