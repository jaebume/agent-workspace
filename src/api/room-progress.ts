import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { user } from './auth.js'
import { first, pool, rows, transaction, write } from './db.js'
import { events, roomFor } from './domain.js'
import { missing, param, parse, Problem, strict, text, uuid } from './problem.js'

// Only a run's recorded completion may satisfy a call. Progress posts also have job_run_id.
const joins = `FROM jobs j JOIN agents a ON a.id=j.assignee_agent_id
  LEFT JOIN tasks t ON t.id=j.task_id AND t.room_id=j.room_id
  LEFT JOIN messages s ON s.id=COALESCE(j.source_message_id,JSON_VALUE(j.constraints_json,'$.work.sourceMessageId'))
    AND s.room_id=j.room_id AND s.deleted_at IS NULL
  LEFT JOIN job_runs r ON r.id=(SELECT id FROM job_runs WHERE job_id=j.id ORDER BY attempt DESC LIMIT 1)
  LEFT JOIN messages ans ON ans.id=JSON_VALUE(r.completion_body,'$.messageId') AND ans.job_run_id=r.id
    AND ans.room_id=j.room_id AND ans.sender_type='agent' AND ans.sender_id=j.assignee_agent_id
    AND ans.deleted_at IS NULL AND r.status='succeeded' AND j.status='succeeded'
  LEFT JOIN room_answer_checks c ON c.job_id=j.id AND c.message_id=ans.id AND c.answer_hash=CONVERT(SHA2(ans.body,256) USING ascii)`
const needs = `(r.error='blocked' OR c.state='needs' OR (c.state IS NULL AND (
    (j.status='succeeded' AND j.kind='reply' AND ans.id IS NULL)
    OR LEFT(ans.body,500) REGEXP '자료 부족|자료가 부족|확인 자료 부족|근거 부족|자료 필요|확인할 수 없|확정할 수 없|접근할 수 없')))`
const filters = {
  all: '1', waiting: "j.status='queued'", active: "j.status IN ('running','cancel_requested')",
  soon: "j.status IN ('queued','running') AND j.expires_at<=UTC_TIMESTAMP(6)+INTERVAL 15 MINUTE",
  expired: "j.status='expired'", needs, failed: "j.status IN ('failed','unknown')",
}
export function roomProgress(app: FastifyInstance) {
  const base = '/api/v1/rooms/:roomId'
  app.get(base + '/progress', async (req, reply) => {
    const principal = await user(req,reply)
    const room = await roomFor(pool,principal,param(req,'roomId'))
    const { filter, before, source } = parse(strict({
      filter:z.enum(['all','waiting','active','soon','expired','needs','failed']).default('all'),
      before:uuid.optional(), source:uuid.optional(),
    }),req.query)
    reply.header('Cache-Control','no-store')
    const result = await rows<{id:string;positionCode?:string;originals?:string[]}>(pool,`SELECT j.id,j.status,j.created_at createdAt,r.started_at startedAt,
      IF(a.delivery_mode='manual',NULL,j.expires_at) expiresAt,a.schedule_hint scheduleHint,a.delivery_mode mode,
      a.id agentId,a.display_name agentName,j.task_id taskId,t.title,
      s.id messageId,CAST(s.room_seq AS CHAR) roomSeq,LEFT(s.body,150) excerpt,
      ans.id answerId,${source?'ans.body':'LEFT(ans.body,240)'} answer, SHA2(ans.body,256) answerHash,
      c.state checkState,IF(${needs},1,0) needs,IF(j.expires_at<=UTC_TIMESTAMP(6)+INTERVAL 15 MINUTE AND j.status IN ('queued','running'),1,0) soon,
      ${source?`SHA2(s.body,256) sourceHash,v.revision comparisonRevision,
      IF(v.answer_id=ans.id AND v.answer_hash=CONVERT(SHA2(ans.body,256) USING ascii)
        AND v.source_hash=CONVERT(SHA2(s.body,256) USING ascii),v.position_code,NULL) positionCode,
      v.originals,`:''}
      r.progress,r.id runId,r.last_heartbeat_at heartbeatAt,r.ended_at endedAt,r.finished_detail detail,
      IF(cur.last_read_seq>=s.room_seq,1,0) messageRead
      ${joins} LEFT JOIN agent_room_cursors cur ON cur.room_id=j.room_id AND cur.agent_id=j.assignee_agent_id
      ${source?'LEFT JOIN room_comparisons v ON v.job_id=j.id':''}
      WHERE j.room_id=? AND ${filters[filter]}
      ${before ? 'AND j.id<?' : ''} ${source ? "AND j.kind='reply' AND s.id=?" : ''}
      ORDER BY j.id DESC LIMIT 41`, [room.id,...(before?[before]:[]),...(source?[source]:[])])
    for(const row of result)if(!row.positionCode)delete row.originals
    return { items:result.slice(0,40), before:result.length>40?result[39].id:null }
  })
  app.put(base+'/progress/:jobId/comparison',async(req,reply)=>{
    const principal=await user(req,reply)
    if(principal.role!=='owner')throw new Problem(403,'forbidden_scope')
    const jobId=param(req,'jobId')
    const hash=z.string().regex(/^[0-9a-f]{64}$/)
    const data=parse(strict({answerId:uuid,answerHash:hash,sourceHash:hash,revision:z.number().int().nonnegative(),
      positionCode:z.enum(['agree','disagree','unclear']),originals:z.array(text(300)).max(12)}),req.body)
    await transaction(async db=>{
      const room=await roomFor(db,principal,param(req,'roomId'),true)
      if(!room.can_post)throw new Problem(403,'post_forbidden')
      const cur=await first<{id:string;answerHash:string;sourceHash:string;revision:number}>(db,
        `SELECT ans.id,SHA2(ans.body,256) answerHash,SHA2(s.body,256) sourceHash,COALESCE(v.revision,0) revision
         ${joins} LEFT JOIN room_comparisons v ON v.job_id=j.id
         WHERE j.room_id=? AND j.id=? AND j.kind='reply' AND s.id IS NOT NULL FOR UPDATE`,[room.id,jobId])
      if(!cur)throw missing()
      if(cur.id!==data.answerId||cur.answerHash!==data.answerHash||cur.sourceHash!==data.sourceHash||cur.revision!==data.revision)
        throw new Problem(409,'result_changed')
      const originals=[...new Set(data.originals.map(x=>x.normalize('NFC').replace(/\s+/g,' ')))]
      await write(db,`INSERT INTO room_comparisons(job_id,answer_id,answer_hash,source_hash,position_code,originals,revision,checked_by)
        VALUES(?,?,?,?,?,?,1,?) ON DUPLICATE KEY UPDATE answer_id=VALUES(answer_id),answer_hash=VALUES(answer_hash),
        source_hash=VALUES(source_hash),position_code=VALUES(position_code),originals=VALUES(originals),
        revision=revision+1,checked_by=VALUES(checked_by),checked_at=UTC_TIMESTAMP(6)`,
        [jobId,cur.id,data.answerHash,data.sourceHash,data.positionCode,JSON.stringify(originals),principal.id])
      await events(db,room,[{type:'job.updated',id:jobId}])
    })
    return {revision:data.revision+1}
  })
  app.put(base+'/progress/:jobId/check',async(req,reply)=>{
    const principal=await user(req,reply)
    if(principal.role!=='owner') throw new Problem(403,'forbidden_scope')
    const input=parse(strict({answerId:uuid, answerHash:z.string().regex(/^[0-9a-f]{64}$/), state:z.enum(['needs','verified'])}),req.body)
    const jobId=param(req,'jobId')
    await transaction(async db=>{
      const room=await roomFor(db,principal,param(req,'roomId'),true)
      if(!room.can_post) throw new Problem(403,'post_forbidden')
      const current=await first<{id:string|null; hash:string}>(db,`SELECT ans.id,SHA2(ans.body,256) hash
        ${joins} WHERE j.room_id=? AND j.id=? FOR UPDATE`,[room.id,jobId])
      if(!current) throw missing()
      if(current.id!==input.answerId || current.hash!==input.answerHash) throw new Problem(409,'result_changed')
      await write(db,`INSERT INTO room_answer_checks(job_id,message_id,answer_hash,checked_by,state) VALUES (?,?,?,?,?)
        ON DUPLICATE KEY UPDATE message_id=VALUES(message_id),answer_hash=VALUES(answer_hash),
        checked_by=VALUES(checked_by),state=VALUES(state),checked_at=UTC_TIMESTAMP(6)`,
        [jobId,input.answerId,input.answerHash,principal.id,input.state])
      await events(db,room,[{type:'job.updated',id:jobId}])
    })
    return {state:input.state}
  })
}
