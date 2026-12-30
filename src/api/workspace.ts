import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import manifest from '../../package.json' with {type:'json'}
import { roomDesk } from './room-desk.js'
import { roomProgress } from './room-progress.js'
import { user, sha, audit } from './auth.js'
import { panelEvidence, retryReviewer } from './panel.js'
import { workInput } from './work.js'
import { available } from './executors.js'
import { cancelChain, checkPeer, checkPeerRoute, decideDelegation, waiting } from './handoff.js'
import { desktopReadOnly, needsFile } from '../shared/work.js'
import { fileColumns, fileData, jobInstruction, jobPolicy } from './domain.js'
import type { Version } from './domain.js'
import type { WorkRecord, WorkReport } from '../shared/work.js'
import type { Db } from './db.js'
import { first, id, pool, rows, transaction, write } from './db.js'
import { addJob, appendMessage, attachable, context, events, getJob, idempotent, permittedAgent, replyAgent, replyAuthors, replyInstruction, roomFor } from './domain.js'
import { describeMessages, messageColumns, messageJoins } from './chat.js'
import type { ChatMessage } from './chat.js'
import { filePage, listFiles } from './files.js'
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
const taskColumns = `t.id,t.title,t.status,t.assignee_id assigneeId,j.id jobId,j.status jobStatus,
  COALESCE(JSON_VALUE(j.constraints_json,'$.round.state'),JSON_VALUE(j.constraints_json,'$.handoff.state')) handoffState,
  JSON_VALUE(j.constraints_json,'$.round.completed') reviewCount,
  JSON_LENGTH(j.constraints_json,'$.work.panel.reviewers') reviewTotal,
  JSON_VALUE(j.constraints_json,'$.handoff.agentId') peerId,
  t.parent_task_id parentTaskId,
  lc.state localStatus,COALESCE(lc.source_message_id,JSON_VALUE(j.constraints_json,'$.work.sourceMessageId')) sourceMessageId,
  JSON_VALUE(j.constraints_json,'$.work.permission') permission,
  JSON_VALUE(j.constraints_json,'$.work.executor') executor,
  JSON_VALUE(j.constraints_json,'$.externalRunId') externalRunId,
  JSON_VALUE(j.constraints_json,'$.work.criteria') criteria,
  JSON_VALUE(j.constraints_json,'$.decision.at') decidedAt,
  JSON_VALUE(r.completion_body,'$.messageId') resultMessageId,r.progress,r.id runId,r.error runError,
  COALESCE(a.display_name,u.display_name) assigneeName,t.next_action nextAction`

async function workDetail(db: Db | typeof pool, roomId: string, taskId: string) {
  const task = await first<{ status: string; createdBy: string; jobId: string; jobStatus: string; rules: WorkRecord }>(db,
    `SELECT t.status,t.created_by createdBy,j.id jobId,j.status jobStatus,j.constraints_json rules
     FROM tasks t JOIN jobs j ON j.task_id=t.id AND j.room_id=t.room_id WHERE t.id=? AND t.room_id=?`, [taskId, roomId])
  if (!task?.rules.work) throw missing()
  const { rules, ...info } = task
  const runs = await rows<{ id: string; attempt: number; status: string; startedAt: string; endedAt: string | null;
    progress: string | null; error: string | null; messageId: string | null }>(db,
    `SELECT id,attempt,status,DATE_FORMAT(started_at,'%Y-%m-%dT%H:%i:%sZ') startedAt,
      DATE_FORMAT(ended_at,'%Y-%m-%dT%H:%i:%sZ') endedAt,progress,error,JSON_VALUE(completion_body,'$.reason') reason,
      JSON_VALUE(completion_body,'$.messageId') messageId FROM job_runs WHERE job_id=? ORDER BY attempt DESC`, [info.jobId])
  const inputs = await rows<Version>(db, `SELECT ${fileColumns} FROM job_inputs i JOIN artifact_versions v ON v.id=i.artifact_version_id
    JOIN artifacts a ON a.id=v.artifact_id WHERE i.job_id=? AND a.room_id=? AND a.deleted_at IS NULL ORDER BY v.id`, [info.jobId, roomId])
  const latest = runs[0]
  const result = latest?.messageId ? await first<{ id: string; body: string; completion: {report?: WorkReport} }>(db,
    `SELECT m.id,m.body,r.completion_body completion FROM messages m JOIN job_runs r ON r.id=m.job_run_id
     WHERE m.room_id=? AND m.id=? AND r.id=? AND m.deleted_at IS NULL`, [roomId, latest.messageId, latest.id]) : null
  const outputs = result ? await rows<Version>(db, `SELECT ${fileColumns} FROM message_attachments ma
    JOIN artifact_versions v ON v.id=ma.artifact_version_id JOIN artifacts a ON a.id=v.artifact_id
    WHERE ma.message_id=? AND v.job_run_id=? AND a.room_id=? AND a.deleted_at IS NULL ORDER BY v.id`, [result.id, latest.id, roomId]) : []
  // Bind review to the exact reply and file versions displayed, even if the author edits the reply later.
  const answer=rules.handoff?.answer
  const peerMessage=answer && await first<{body:string}>(db,`SELECT m.body FROM messages m
    JOIN job_runs r ON r.id=m.job_run_id WHERE m.id=? AND r.job_id=? AND m.room_id=? AND m.deleted_at IS NULL`,
    [answer.messageId,rules.handoff!.jobId,roomId])
  const peerFiles=answer ? await rows<Version>(db,`SELECT ${fileColumns} FROM artifact_versions v
    JOIN artifacts a ON a.id=v.artifact_id JOIN job_runs r ON r.id=v.job_run_id
    JOIN message_attachments ma ON ma.artifact_version_id=v.id
    WHERE ma.message_id=? AND r.job_id=? AND a.room_id=? AND a.deleted_at IS NULL ORDER BY v.id`,
    [answer.messageId,rules.handoff!.jobId,roomId]):[]
  const peerValid=!!answer && peerMessage?.body===answer.body && answer.attachments.length===peerFiles.length &&
    peerFiles.every(file=>answer.attachments.includes(file.artifactVersionId))
  const round=rules.round
  const panel=round && await panelEvidence(db,roomId,info.jobId,round)
  const final=round?.final?.answer
  const resultHash = sha(JSON.stringify([latest?.id, result?.id, result?.body, outputs.map(f => [f.artifactVersionId, f.sha256]),
    ...(panel?[round,panel.valid,panel.files.map(f=>[f.artifactVersionId,f.sha256])]:[]),
    ...(rules.handoff?[rules.handoff,peerValid,peerFiles.map(f=>[f.artifactVersionId,f.sha256])]:[])]))
  return { ...info, ...rules, runs, inputs: inputs.map(fileData), resultHash,peerValid,peerFiles:peerFiles.map(fileData),
    panel, result: round ? final && panel ? {id:final.messageId,body:final.body,report:final.report,
      files:panel.files.filter(f=>f.messageId===final.messageId)} : null : result ? { id: result.id, body: result.body, report: result.completion.report, files: outputs.map(fileData) } : null }
}

export function workspaceRoutes(app: FastifyInstance) {
  roomProgress(app)
  roomDesk(app)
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
    return { cursor, projects, rooms, agents, serverVersion:manifest.version }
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
  app.get(base + '/rooms/:roomId/files', async (req,reply) => {
    const principal = await user(req,reply)
    const room = await roomFor(pool,principal,param(req,'roomId'))
    const { start } = parse(strict({ start:uuid.optional() }),req.query)
    return filePage(room.id,start)
  })
  app.get(base + '/rooms/:roomId/messages', async (req, reply) => {
    const principal = await user(req, reply)
    const { before, view, files: fileMode } = parse(strict({
      files: z.literal('recent').optional(),
      before: z.string().regex(/^\d{1,19}$/).optional(), view: z.literal('history').optional(),
    }), req.query)
    const room = await roomFor(pool, principal, param(req, 'roomId'),false,!view)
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
        FROM (
          SELECT recent.id FROM (SELECT id FROM jobs WHERE room_id=? ORDER BY created_at DESC,id DESC LIMIT 100) recent
          UNION
          SELECT pending.id FROM jobs pending JOIN agents manual ON manual.id=pending.assignee_agent_id
          WHERE pending.room_id=? AND pending.status='queued' AND manual.delivery_mode='manual'
        ) visible_jobs JOIN jobs j ON j.id=visible_jobs.id JOIN agents a ON a.id=j.assignee_agent_id
        LEFT JOIN messages source ON source.id=j.source_message_id AND source.room_id=j.room_id
        LEFT JOIN agent_room_cursors c ON c.room_id=j.room_id AND c.agent_id=j.assignee_agent_id
        WHERE j.room_id=? ORDER BY j.created_at DESC,j.id DESC`, [room.id, room.id, room.id]),
      rows(pool, roomAgents + `,m.can_post canPost,m.can_upload canUpload,IF(c.last_read_seq>0,c.updated_at,NULL) roomReadAt FROM agents a
        JOIN room_members m ON m.principal_type='agent' AND m.principal_id=a.id
        LEFT JOIN agent_room_cursors c ON c.room_id=m.room_id AND c.agent_id=a.id
        WHERE m.room_id=? ORDER BY m.joined_at`, [room.id]),
      rows(pool, `SELECT ${taskColumns} FROM tasks t LEFT JOIN agents a ON t.assignee_type='agent' AND a.id=t.assignee_id
        LEFT JOIN room_local_checks lc ON lc.task_id=t.id
        LEFT JOIN users u ON t.assignee_type='user' AND u.id=t.assignee_id
        LEFT JOIN jobs j ON j.task_id=t.id AND j.room_id=t.room_id AND JSON_VALUE(j.constraints_json,'$.work.permission') IS NOT NULL
        LEFT JOIN job_runs r ON r.id=(SELECT last_run.id FROM job_runs last_run WHERE last_run.job_id=j.id ORDER BY attempt DESC LIMIT 1)
        WHERE t.room_id=? ORDER BY t.created_at DESC`, [room.id]),
      fileMode ? filePage(room.id) : listFiles(room.id).then(files => ({files})),
    ])
    for (const entry of agents as {id:string}[]) Object.assign(entry,available(room,entry))
    return { pendingCount:Number(room.pendingCount??0), messages: visible, before: nextBefore, agents, jobs, tasks, ...files }
  })
  app.get(base + '/rooms/:roomId/sent/:clientId', async (req, reply) => {
    const principal=await user(req,reply)
    const room=await roomFor(pool,principal,param(req,'roomId'))
    const clientId=parse(uuid,param(req,'clientId'))
    reply.header('Cache-Control','no-store')
    const result=await first(pool,`SELECT id, CAST(room_seq AS CHAR) roomSeq, deleted_at IS NOT NULL deleted
      FROM messages WHERE room_id=? AND sender_type='user' AND sender_id=? AND client_msg_id=?`,
      [room.id,principal.id,clientId])
    if(!result) throw missing()
    return result
  })
  app.post(base + '/rooms/:roomId/messages', async (req, reply) => {
    const principal = await user(req, reply)
    const roomId = param(req, 'roomId')
    const input = parse(messageInput, req.body)
    if (!input.body && !input.attachments.length) throw new Problem(400, 'empty_message')
    const result = await transaction(async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      const requestHash = sha(JSON.stringify(input))
      const previous = await first<{ id: string; room_id: string; room_seq: bigint; client_request_hash: string|null }>(db, `SELECT id,room_id,room_seq,client_request_hash FROM messages
        WHERE sender_type='user' AND sender_id=? AND client_msg_id=?`, [principal.id, input.clientMsgId])
      if (previous) {
        if (previous.room_id !== room.id || (previous.client_request_hash && previous.client_request_hash !== requestHash)) throw new Problem(409, 'client_id_collision')
        return { status: 200, body: { id: previous.id, roomSeq: previous.room_seq.toString() } }
      }
      const authors = input.replyToId ? await replyAuthors(db, room.id, input.replyToId) : undefined
      await attachable(db, room.id, input.attachments)
      const message = await appendMessage(db, { roomId, sender: principal, body: input.body, files: input.attachments,
        replyTo: input.replyToId, clientId: input.clientMsgId })
      await write(db, 'UPDATE messages SET client_request_hash=? WHERE id=?', [requestHash,message.id])
      const changed = [{ type: 'message.created', id: message.id }]
      const targets = await Promise.all(unique(input.mentionAgentIds).map(target => permittedAgent(db, roomId, target)))
      // Extra mentions supplement the directly addressed agent once per message.
      if (input.autoCall && authors && (!targets.length || authors.parent.type === 'agent')) {
        const target = await replyAgent(db, room.id, principal, authors)
        if (target && !targets.some(item => item.id === target.id)) targets.unshift(target)
      }
      for (const target of targets) {
        await write(db, 'INSERT INTO message_mentions VALUES (?,?)', [message.id, target.id])
        changed.push(await addJob(db, room, principal, target, replyInstruction(principal.type, input.body), input.attachments, { messageId: message.id }))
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
      work: workInput.optional(), referenceIds: ids, priorityId:uuid.optional(),
    }), req.body)
    const result = await idempotent(req, principal, async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      await attachable(db, roomId, input.attachments)
      const taskId = id()
      const target = input.assigneeId ? await permittedAgent(db, roomId, input.assigneeId) : undefined
      let work: WorkRecord['work'] = input.work
      if (input.priorityId&&!input.referenceIds.includes(input.priorityId)) throw new Problem(400,'invalid_request')
      if (input.referenceIds.length && !input.work?.sourceMessageId) throw new Problem(400,'invalid_request')
      if (input.work) {
        if (principal.role !== 'owner') throw new Problem(403, 'forbidden_scope')
        if (!target || target.delivery_mode === 'manual') throw new Problem(400, 'invalid_assignee')
        const participant = await roomFor(db, { type: 'agent', id: target.id }, roomId)
        if (!participant.can_post || (input.work.permission === 'artifact_write' && !participant.can_upload)) {
          throw new Problem(403, 'invalid_assignee')
        }
        if (input.work.sourceMessageId && !await first(db, 'SELECT id FROM messages WHERE id=? AND room_id=? AND deleted_at IS NULL',
          [input.work.sourceMessageId, roomId])) throw missing()
        if (input.work.permission === 'read_only' && needsFile(input.work.criteria)) throw new Problem(400,'file_scope_conflict')
        if(input.referenceIds.length) {
          if(input.work.executor!=='agent') throw new Problem(400,'invalid_request')
          const refs=unique([input.work.sourceMessageId!,...input.referenceIds])
          if (refs.length>20 || (await rows(db,'SELECT id FROM messages WHERE room_id=? AND id IN (?) AND deleted_at IS NULL',[roomId,refs])).length!==refs.length)
            throw new Problem(409,'reference_changed')
          work={...input.work,referenceIds:refs,priorityId:input.priorityId}
        }
        if(input.work.sourceMessageId) {
          const same = await first(db,`SELECT t.id FROM tasks t JOIN jobs j ON j.task_id=t.id AND j.room_id=t.room_id
            WHERE t.room_id=? AND t.assignee_id=? AND t.status NOT IN ('done','cancelled')
              AND j.status IN ('queued','running','awaiting_approval','succeeded')
              AND JSON_VALUE(j.constraints_json,'$.work.sourceMessageId')=?
              AND JSON_VALUE(j.constraints_json,'$.work.target')=?
              AND JSON_VALUE(j.constraints_json,'$.work.criteria')=?
              AND JSON_VALUE(j.constraints_json,'$.work.executor')=? AND t.title=? LIMIT 1`,
            [roomId,target.id,input.work.sourceMessageId,input.work.target,input.work.criteria,input.work.executor,input.title])
          if(same) throw new Problem(409,'open_work_exists')
        }
        const panel=input.work.panel
        if(panel) {
          if(input.work.delegation || panel.minimum>panel.reviewers.length ||
            unique(panel.reviewers.map(d=>d.agentId)).length!==panel.reviewers.length)
            throw new Problem(400,'invalid_panel')
          for (const reviewer of panel.reviewers) {
            await checkPeer(db,room,principal.id,target.id,input.work,{...reviewer,mode:'review'})
            checkPeerRoute(room,reviewer)
          }
          if(panel.fix || (input.work.executor!=='agent' && !desktopReadOnly(target.id,input.work.executor))) {
            if(input.work.executor!=='codex'||target.id!=='reviewbot'||!input.work.sourceSha ||
                !available(room,target).capabilities?.includes('test:isolated')) throw new Problem(409,'executor_unavailable')
          }
        }
        if (input.work.delegation) {
          await checkPeer(db,room,principal.id,target.id,input.work,input.work.delegation)
          checkPeerRoute(room,input.work.delegation)
        }
        if(desktopReadOnly(target.id,input.work.executor) && input.work.permission!=='read_only')
          throw new Problem(403,'desktop_read_only')
        if (input.work.sourceSha && (input.work.executor !== 'codex' || target.id!=='reviewbot')) throw new Problem(400,'review_scope')
        if (input.work.executor !== 'agent') {
          const live = available(room,target)
          if (!live.executors.includes(input.work.executor)) throw new Problem(409,'executor_unavailable')
          if (live.source) {
            if (input.work.permission !== 'artifact_write' || input.attachments.length) throw new Problem(400,'review_scope')
            if (input.work.sourceSha !== live.source.sha256) throw new Problem(409,'source_mismatch')
            work = {...input.work,source:live.source,requires:panel?['repo:workspace','exec:codex','test:isolated']:['repo:workspace','exec:codex']}
          }
        }
      }
      await write(db, `INSERT INTO tasks (id,project_id,room_id,title,assignee_type,assignee_id,next_action,created_by)
        VALUES (?,?,?,?,?,?,?,?)`, [taskId, room.project_id, roomId, input.title, target ? 'agent' : 'user',
        target?.id ?? principal.id, input.nextAction, principal.id])
      const changed = [{ type: 'task.updated', id: taskId }]
      if (target) changed.push(await addJob(db, room, principal, target, [input.title, input.nextAction].filter(Boolean).join('\n'),
        input.attachments, { taskId, work }))
      await events(db, room, changed)
      return { status: 201, body: { id: taskId, ...(input.work && { jobId: changed[1].id }) } }
    })
    return reply.code(result.status).send(result.body)
  })
  app.get(base + '/rooms/:roomId/tasks/:taskId', async (req, reply) => {
    const principal = await user(req, reply)
    const roomId = param(req, 'roomId')
    await roomFor(pool, principal, roomId)
    const taskId = param(req,'taskId')
    const detail=await workDetail(pool,roomId,taskId)
    if (detail.round || !detail.work?.source || detail.work.followUp || !detail.decision?.accepted) return detail
    const child=await first<{id:string;status:string}>(pool,
      `SELECT task_id id,status FROM jobs WHERE room_id=? AND JSON_VALUE(constraints_json,'$.work.followUp.parentTaskId')=?
        ORDER BY created_at DESC,id DESC LIMIT 1`,[roomId,taskId])
    if (!child) return detail
    const next = await workDetail(pool,roomId,child.id)
    return {...detail,child:{...child,result:next.result}}
  })
  app.post(base + '/rooms/:roomId/tasks/:taskId/follow-up', async (req, reply) => {
    const principal = await user(req, reply)
    const parentTaskId = param(req,'taskId'), roomId = param(req,'roomId')
    const input = parse(strict({resultHash:z.string().regex(/^[a-f0-9]{64}$/),sourceMessageId:uuid.optional()}),req.body)
    const result = await idempotent(req, principal, async db => {
      const room = await roomFor(db,principal,roomId,true)
      if (principal.role!=='owner' || !room.can_post) throw new Problem(403,'forbidden_scope')
      const parent = await workDetail(db,roomId,parentTaskId)
      if (parent.createdBy!==principal.id || parent.status!=='done' || !parent.decision?.accepted ||
          parent.round || parent.jobStatus!=='succeeded' || !parent.work?.source || parent.work.followUp || !parent.externalRunId ||
          parent.work.executor!=='codex') throw new Problem(409,'review_closed')
      if (parent.resultHash!==input.resultHash || parent.resultHash!==parent.decision.resultHash ||
          parent.result?.files.length!==1 || parent.result.files[0].mime!=='text/markdown') throw new Problem(409,'result_changed')
      const existing = await first<{id:string;jobId:string}>(db,
        `SELECT task_id id,id jobId FROM jobs WHERE room_id=? AND JSON_VALUE(constraints_json,'$.work.followUp.parentTaskId')=?
         AND status NOT IN ('failed','cancelled','expired') LIMIT 1`,[roomId,parentTaskId])
      if (existing) return {status:200,body:existing}
      if (input.sourceMessageId && !await first(db,
        "SELECT id FROM messages WHERE id=? AND room_id=? AND sender_type='user' AND sender_id=? AND deleted_at IS NULL",
        [input.sourceMessageId,roomId,principal.id])) throw missing()
      const target = await permittedAgent(db,roomId,'reviewbot')
      const participant = await roomFor(db,{type:'agent',id:'reviewbot'},roomId)
      if (!participant.can_post || !participant.can_upload || target.delivery_mode!=='realtime') throw new Problem(403,'invalid_assignee')
      const {source,capabilities} = available(room,target)
      if (!source || !capabilities?.includes('test:isolated')) throw new Problem(409,'executor_unavailable')
      if (parent.handoff && !parent.peerValid) throw new Problem(409,'result_changed')
      const designs=parent.peerFiles.filter(f=>f.mime==='text/markdown')
      if (designs.length>19 || designs.reduce((n,f)=>n+f.sizeBytes,0)>65536) throw new Problem(400,'design_too_large')
      const report = parent.result.files[0], reviewedSource = parent.work.source
      const work: NonNullable<WorkRecord['work']> = {
        source,executor:'codex',requires:['repo:workspace','exec:codex','test:isolated'],permission:'artifact_write',sourceMessageId:input.sourceMessageId ?? parent.result.id,
        followUp:{parentTaskId,reportId:report.artifactVersionId,reportSha256:report.sha256,reviewedSource,
          designs:designs.map(f=>({id:f.artifactVersionId,sha256:f.sha256}))},
        target:'workspace v'+reviewedSource.version+' 리뷰 · v'+source.version+' 기준 수정',
        criteria:'승인된 P1 항목을 격리 사본에서 수정하고 변경 내역과 테스트 결과를 파일로 제출',
      }
      const taskId = id(), title = 'workspace v'+reviewedSource.version+' · P1 수정 및 테스트'
      await write(db,`INSERT INTO tasks (id,project_id,room_id,title,assignee_type,assignee_id,next_action,created_by)
        VALUES (?,?,?,?,'agent','reviewbot','',?)`,[taskId,room.project_id,roomId,title,principal.id])
      const job = await addJob(db,room,principal,target,title,[report.artifactVersionId,...designs.map(f=>f.artifactVersionId)],{taskId,work})
      await audit(db,'user',principal.id,'task.follow_up','allowed',taskId,{parentTaskId,resultHash:input.resultHash})
      await events(db,room,[{type:'task.updated',id:taskId},job])
      return {status:201,body:{id:taskId,jobId:job.id}}
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(base + '/rooms/:roomId/tasks/:taskId/retry-review',async (req,reply)=>{
    const principal=await user(req,reply)
    const taskId=param(req,'taskId'),roomId=param(req,'roomId')
    const input=parse(strict({jobId:uuid,reviewJobId:uuid}),req.body)
    const result=await idempotent(req,principal,async db=>{
      const room=await roomFor(db,principal,roomId,true)
      const parent=await getJob(db,input.jobId,true)
      if(principal.role!=='owner'||!room.can_post || parent.created_by_type!=='user'||parent.created_by_id!==principal.id ||
          parent.room_id!==roomId || parent.task_id!==taskId) throw missing()
      return {status:201,body:await retryReviewer(db,room,parent,input.reviewJobId)}
    })
    return reply.code(result.status).send(result.body)
  })
  app.post(base + '/rooms/:roomId/tasks/:taskId/delegation', async (req, reply) => {
    const principal=await user(req,reply)
    const roomId=param(req,'roomId'), taskId=param(req,'taskId')
    const input=parse(strict({accepted:z.boolean(),jobId:uuid}),req.body)
    const result=await idempotent(req,principal,async db=>{
      const room=await roomFor(db,principal,roomId,true)
      const detail=await workDetail(db,roomId,taskId)
      if (!room.can_post || principal.role!=='owner' || detail.createdBy!==principal.id) throw new Problem(403,'forbidden_scope')
      if(detail.handoff?.jobId!==input.jobId) throw new Problem(409,'delegation_closed')
      await decideDelegation(db,room,await getJob(db,detail.jobId,true),input.accepted)
      await audit(db,'user',principal.id,'task.delegation_decision','allowed',input.jobId,{accepted:input.accepted})
      return {status:200,body:{accepted:input.accepted}}
    })
    return result.body
  })
  app.post(base + '/rooms/:roomId/tasks/:taskId/decision', async (req, reply) => {
    const principal = await user(req, reply)
    const taskId = param(req, 'taskId'), roomId = param(req, 'roomId')
    const input = parse(strict({ accepted: z.boolean(), note: z.string().trim().max(500).default(''), resultHash: z.string().regex(/^[a-f0-9]{64}$/) }), req.body)
    const result = await idempotent(req, principal, async db => {
      const room = await roomFor(db, principal, roomId, true)
      if (principal.role !== 'owner' || !room.can_post) throw new Problem(403, 'forbidden_scope')
      const detail = await workDetail(db, roomId, taskId)
      const review = detail.status === 'review' && detail.jobStatus === 'succeeded'
      const close = !input.accepted && ['failed','expired','unknown'].includes(detail.jobStatus)
      if (detail.work?.parent || detail.createdBy !== principal.id || (!review && !close) || detail.decision) {
        throw new Problem(409, 'review_closed')
      }
      if (detail.resultHash !== input.resultHash || (input.accepted && (!detail.result ||
          (detail.work?.permission === 'artifact_write' && !detail.result.files.length)))) throw new Problem(409, 'result_changed')
      if(input.accepted && detail.work?.panel && (!detail.panel?.valid || detail.round?.state!=='finished' ||
        detail.round.completed<detail.work.panel.minimum || !detail.round.final?.answer)) throw new Problem(409,'result_changed')
      if(input.accepted && detail.handoff && (detail.handoff.state!=='returned' ||
          !detail.peerValid)) throw new Problem(409,'result_changed')
      const decision = { ...input, at: new Date().toISOString() }
      const status = input.accepted ? 'done' : 'cancelled'
      await write(db, "UPDATE jobs SET constraints_json=JSON_SET(constraints_json,'$.decision',JSON_EXTRACT(?,'$')) WHERE id=?",
        [JSON.stringify(decision), detail.jobId])
      await write(db, 'UPDATE tasks SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?', [status, taskId])
      await audit(db, 'user', principal.id, 'task.decision', 'allowed', taskId, { status, resultHash: input.resultHash })
      await events(db, room, [{ type: 'task.updated', id: taskId }])
      return { status: 200, body: { status } }
    })
    return result.body
  })
  app.patch(base + '/rooms/:roomId/tasks/:taskId/brief', async (req,reply)=>{
    const principal=await user(req,reply)
    const roomId=param(req,'roomId'),taskId=param(req,'taskId')
    const fields={target:text(400),criteria:text(1000)}
    const input=parse(strict({jobId:uuid,previous:strict(fields),...fields}),req.body)
    const result=await idempotent(req,principal,async db=>{
      // Claim also holds this room lock. Once a run exists its instructions are immutable.
      const room=await roomFor(db,principal,roomId,true)
      if(principal.role!=='owner'||!room.can_post) throw new Problem(403,'forbidden_scope')
      const task=await first<{title:string;nextAction:string|null}>(db,
        'SELECT title,next_action nextAction FROM tasks WHERE room_id=? AND id=? AND created_by=? FOR UPDATE',
        [roomId,taskId,principal.id])
      if(!task) throw missing()
      const job=await getJob(db,input.jobId,true)
      if(job.room_id!==roomId || job.task_id!==taskId || job.created_by_type!=='user' || job.created_by_id!==principal.id) throw missing()
      const rules=job.constraints_json, work=rules.work
      if(!work || work.parent || work.followUp || job.parent_job_id || rules.handoff || rules.externalRunId ||
        job.status!=='queued' || job.expired || await first(db,'SELECT id FROM job_runs WHERE job_id=? LIMIT 1',[job.id]))
        throw new Problem(409,'brief_closed')
      if(work.target!==input.previous.target || work.criteria!==input.previous.criteria) throw new Problem(409,'brief_changed')
      if(work.permission==='read_only' && needsFile(input.criteria)) throw new Problem(400,'file_scope_conflict')
      const updated={...work,target:input.target,criteria:input.criteria}
      const instruction=jobInstruction(jobPolicy(job.assignee_agent_id,job.delivery_mode).preamble,
        [task.title,task.nextAction].filter(Boolean).join('\n'),updated)
      await write(db,'UPDATE jobs SET constraints_json=?,instruction=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
        [JSON.stringify({...rules,work:updated}),instruction,job.id])
      await write(db,'UPDATE tasks SET updated_at=UTC_TIMESTAMP(6) WHERE id=?',[taskId])
      await audit(db,'user',principal.id,'task.brief','allowed',taskId,{jobId:job.id})
      await events(db,room,[{type:'task.updated',id:taskId},{type:'job.updated',id:job.id}])
      return {status:200,body:{id:taskId}}
    })
    return result.body
  })
  app.patch(base + '/rooms/:roomId/tasks/:taskId', async (req, reply) => {
    const principal = await user(req, reply)
    const taskId = param(req, 'taskId')
    const input = parse(strict({ status: jobStates, nextAction: z.string().max(500) }), req.body)
    await transaction(async db => {
      const room = await roomFor(db, principal, param(req, 'roomId'), true)
      if (!room.can_post) throw new Problem(403, 'post_forbidden')
      if (!(await first(db, 'SELECT id FROM tasks WHERE id=? AND room_id=?', [taskId, room.id]))) throw missing()
      if (await first(db, 'SELECT task_id FROM room_local_checks WHERE task_id=?', [taskId])) throw new Problem(409, 'managed_task')
      if (await first(db, "SELECT id FROM jobs WHERE task_id=? AND JSON_VALUE(constraints_json,'$.work.permission') IS NOT NULL", [taskId])) {
        throw new Problem(409, 'managed_task')
      }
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
      const parent=current.parent_job_id?await getJob(db,current.parent_job_id,true):current
      if (waiting(parent.constraints_json)) {
        if(principal.role!=='owner' || parent.created_by_id!==principal.id) throw new Problem(403,'forbidden_scope')
        if(parent.constraints_json.round && current.id!==parent.id) throw new Problem(409,'delegation_closed')
        return cancelChain(db,room,parent)
      }
      const status = current.status === 'queued' ? 'cancelled' : current.status === 'running' ? 'cancel_requested' : current.status
      if (status !== current.status) {
        if (current.constraints_json.work && status === 'cancelled') {
          await write(db, "UPDATE tasks SET status='cancelled',updated_at=UTC_TIMESTAMP(6) WHERE id=?", [current.task_id])
        }
        await write(db, 'UPDATE jobs SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?', [status, jobId])
        await events(db, room, [{ type: 'job.updated', id: jobId, data: { status } }])
      }
      return { status }
    })
  })
  app.get(base + '/jobs/:jobId/manual', async (req, reply) => {
    const principal = await user(req, reply)
    return transaction(async db => {
      const location = await getJob(db, param(req, 'jobId'))
      await roomFor(db, principal, location.room_id, true)
      const job = await getJob(db, location.id, true)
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
