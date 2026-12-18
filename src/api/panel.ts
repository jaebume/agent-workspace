import { audit } from './auth.js'
import { first, rows, write } from './db.js'
import { type Db, pool } from './db.js'
import { events, fileColumns, fileData, getJob, permittedAgent, roomFor } from './domain.js'
import type { Job, Room, Version } from './domain.js'
import { checkPeer, createPeer } from './handoff.js'
import { Problem, unique } from './problem.js'
import type { Brief, Handoff, Round, Submission } from '../shared/work.js'

type Scope=Pick<Room,'id'|'project_id'>
type Query=Db | typeof pool

// Record identifiers, not mutable "latest" versions. Re-check authorship, message and files before use.
export async function panelEvidence(db:Query,roomId:string,jobId:string,round:Round) {
  const entries=[{jobId,answer:round.draft},...round.members,...(round.final?[round.final]:[])]
  const submitted=entries.flatMap(row=>row.answer?[{jobId:row.jobId,answer:row.answer}]:[])
  const ids=submitted.map(row=>row.answer.messageId)
  const params=ids.map(()=>'?').join(',')
  // A concurrent completion may have opened its read snapshot before acquiring the room lock.
  // Parent metadata and evidence must both use current reads in this transaction.
  const current=db===pool?'':' FOR UPDATE'
  const messages=await rows<{id:string;jobId:string;body:string}>(db,`SELECT m.id,r.job_id jobId,m.body
    FROM messages m JOIN job_runs r ON m.job_run_id=r.id
    WHERE m.room_id=? AND m.deleted_at IS NULL AND m.id IN (${params})${current}`,[roomId,...ids])
  const files=await rows<Version & {messageId:string}>(db,`SELECT ${fileColumns},m.id messageId
    FROM messages m JOIN message_attachments ma ON ma.message_id=m.id
    JOIN artifact_versions v ON ma.artifact_version_id=v.id AND v.job_run_id=m.job_run_id
    JOIN artifacts a ON a.id=v.artifact_id WHERE m.room_id=? AND a.room_id=? AND a.deleted_at IS NULL
    AND m.id IN (${params}) ORDER BY v.id${current}`,[roomId,roomId,...ids])
  const valid=submitted.every(({jobId,answer})=>{
    const actual=files.filter(f=>f.messageId===answer.messageId)
    return messages.some(m=>m.id===answer.messageId && m.jobId===jobId && m.body===answer.body) &&
      actual.length===answer.attachments.length && actual.every(v=>answer.attachments.includes(v.artifactVersionId))
  })
  const states=await rows<{jobId:string;status:string;progress:string|null;externalRunId:string|null}>(db,
    `SELECT j.id jobId,j.status,r.progress,JSON_VALUE(j.constraints_json,'$.externalRunId') externalRunId
     FROM jobs j LEFT JOIN job_runs r ON r.job_id=j.id AND r.attempt=1 WHERE j.room_id=? AND j.parent_job_id=?${current}`,[roomId,jobId])
  return {valid,files:files.map(f=>({...fileData(f),messageId:f.messageId})),states}
}

async function persist(db:Db,room:Scope,parent:Job,round:Round,status:string) {
  await write(db,'UPDATE jobs SET constraints_json=?,status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
    [JSON.stringify({...parent.constraints_json,round}),status,parent.id])
  const task=status==='succeeded'?'review':status==='running'?'in_progress':status==='cancelled'?'cancelled':'todo'
  await write(db,'UPDATE tasks SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',[task,parent.task_id])
  await events(db,room,[{type:'job.updated',id:parent.id,data:{status}},{type:'task.updated',id:parent.task_id!}])
}

export async function startPanel(db:Db,room:Room,parent:Job,draft:Submission) {
  const work=parent.constraints_json.work!
  if(parent.parent_job_id || parent.constraints_json.round || parent.expired) throw new Problem(409,'delegation_closed')
  const round:Round={draft,members:[],completed:0,previous:[],state:'collecting'}
  // Validate the entire set before creating even the first child.
  const checked=[]
  for(const reviewer of work.panel!.reviewers) {
    const d={...reviewer,mode:'review' as const}
    checked.push({d,peer:await checkPeer(db,room,parent.created_by_id,parent.assignee_agent_id,work,d)})
  }
  for(const {d,peer} of checked) round.members.push(await createPeer(db,room,parent,peer,d,draft.attachments,draft.messageId))
  await persist(db,room,parent,round,'running')
  return round.members.map(({agentId,jobId,taskId})=>({agentId,jobId,taskId}))
}

export function pendingLink(round:Round,jobId:string) {
  const link=round.state==='collecting'?round.members.find(m=>m.jobId===jobId):
    round.state==='summarizing'?round.final:undefined
  return link?.jobId===jobId && link.state==='waiting'?link:undefined
}

async function stopPending(db:Db,room:Scope,parent:Job,round:Round,reason:string) {
  for(const link of [...round.members,...(round.final?[round.final]:[])]) {
    if(link.state!=='waiting') continue
    const child=await getJob(db,link.jobId,true)
    if(child.parent_job_id!==parent.id || child.room_id!==room.id) throw new Problem(409,'delegation_closed')
    if(!['queued','running','cancel_requested'].includes(child.status)) {
      link.state='stopped'; link.reason=reason
      continue
    }
    const status=child.status==='queued'?'cancelled':'cancel_requested'
    await write(db,'UPDATE jobs SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',[status,child.id])
    if(status==='cancelled') await write(db,"UPDATE tasks SET status='cancelled',updated_at=UTC_TIMESTAMP(6) WHERE id=?",[child.task_id])
    link.state='stopped'
    link.reason=reason
    await events(db,room,[{type:'job.updated',id:child.id},{type:'task.updated',id:child.task_id!}])
  }
}

export async function stopPanel(db:Db,room:Scope,parent:Job,status:'expired'|'cancelled') {
  const round=parent.constraints_json.round!
  await stopPending(db,room,parent,round,status)
  round.state='stopped'
  round.reason=status
  await persist(db,room,parent,round,status)
  return {status}
}

export async function retryReviewer(db:Db,room:Room,parent:Job,jobId:string) {
  const round=parent.constraints_json.round
  const index=round?.members.findIndex(m=>m.jobId===jobId && m.state==='stopped' &&
    ['failed','expired','unknown'].includes(m.reason??'')) ?? -1
  if(parent.status!=='running'||parent.expired||round?.state!=='collecting'||index<0)
    throw new Problem(409,'delegation_closed')
  const old=round.members[index]
  const work=parent.constraints_json.work!
  const d={...work.panel!.reviewers[index],mode:'review' as const}
  const peer=await checkPeer(db,room,parent.created_by_id,parent.assignee_agent_id,work,d)
  if(!(await panelEvidence(db,room.id,parent.id,round)).valid) throw new Problem(409,'result_changed')
  const replacement=await createPeer(db,room,parent,peer,d,round.draft.attachments,round.draft.messageId)
  round.previous.push(old.jobId)
  round.members[index]=replacement
  await persist(db,room,parent,round,'running')
  await audit(db,'user',parent.created_by_id,'task.retry_reviewer','allowed',replacement.jobId,{previous:jobId})
  return {jobId:replacement.jobId}
}

async function summarize(db:Db,parent:Job,round:Round) {
  const room=await roomFor(db,{type:'user',id:parent.created_by_id},parent.room_id)
  const target=await permittedAgent(db,room.id,parent.assignee_agent_id)
  const author=await roomFor(db,{type:'agent',id:target.id},room.id)
  const work=parent.constraints_json.work!
  if(!room.can_post || !author.can_post || target.delivery_mode==='manual' ||
    (work.permission==='artifact_write' && !author.can_upload) ||
    !await first(db,"SELECT id FROM users WHERE id=? AND role='owner' AND disabled_at IS NULL",[parent.created_by_id]))
    throw new Problem(403,'invalid_assignee')
  const {valid,files}=await panelEvidence(db,room.id,parent.id,round)
  if(!valid) throw new Problem(409,'result_changed')
  const synthesis={fix:work.panel!.fix,draft:round.draft,
    reviews:round.members.flatMap(m=>m.answer?[{agentId:m.agentId,criteria:m.criteria,answer:m.answer}]:[]),
    missing:round.members.filter(m=>!m.answer).map(m=>m.agentId)}
  const final:Brief={target:work.target,criteria:work.criteria,executor:work.executor,permission:work.permission,synthesis}
  let inputs=files.map(f=>f.artifactVersionId)
  if(work.source) {
    const [report]=files.filter(f=>f.messageId===round.draft.messageId)
    const designs=files.filter(f=>f.messageId!==round.draft.messageId)
    if(!report || round.draft.attachments.length!==1 || files.some(f=>f.mime!=='text/markdown') ||
        designs.length>19 || designs.reduce((n,f)=>n+f.sizeBytes,0)>65536) throw new Problem(409,'invalid_design')
    final.source=work.source
    final.requires=work.requires
    final.followUp={parentTaskId:parent.task_id!,reportId:report.artifactVersionId,reportSha256:report.sha256,
      reviewedSource:work.source,designs:designs.map(f=>({id:f.artifactVersionId,sha256:f.sha256}))}
  } else {
    const originals=await rows<{id:string}>(db,'SELECT artifact_version_id id FROM job_inputs WHERE job_id=?',[parent.id])
    inputs=unique([...inputs,...originals.map(f=>f.id)])
  }
  const d={agentId:target.id,criteria:work.criteria,mode:'review' as const,
    permission:work.permission==='artifact_write'?'artifact_write' as const:'read_only' as const}
  round.final=await createPeer(db,room,parent,target,d,inputs,round.draft.messageId,false,final)
  round.state='summarizing'
}

export async function returnPanel(db:Db,room:Scope,parent:Job,child:Job,status:string,answer?:Submission) {
  const round=parent.constraints_json.round!
  const link=pendingLink(round,child.id)
  if(!link || parent.status!=='running'||parent.room_id!==room.id) return
  if(parent.expired) {await stopPanel(db,room,parent,'expired');return}
  const success=status==='succeeded' && !!answer
  if(success) {link.state='returned';link.answer=answer}
  else {link.state='stopped';link.reason=status}
  let next='running'
  if(link===round.final) {
    round.state=success?'finished':'stopped'
    next=status
    if(!success) round.reason=status
  } else {
    round.completed=round.members.filter(m=>m.state==='returned').length
    if(round.completed>=parent.constraints_json.work!.panel!.minimum) {
      await stopPending(db,room,parent,round,'threshold')
      try { await summarize(db,parent,round) }
      catch(error) {
        if(!(error instanceof Problem)) throw error
        round.state='stopped'
        round.reason=error.code
        next='failed'
      }
    }
  }
  await persist(db,room,parent,round,next)
  await audit(db,'agent',child.assignee_agent_id,'task.return','allowed',parent.id,{childJobId:child.id,status:next})
}
