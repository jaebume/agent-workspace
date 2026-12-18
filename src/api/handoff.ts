import { z } from 'zod'
import type { Brief, Delegation, Handoff, WorkRecord } from '../shared/work.js'
import { available } from './executors.js'
import { desktopReadOnly, needsFile } from '../shared/work.js'
import { returnPanel, stopPanel } from './panel.js'
import { audit } from './auth.js'
import type { Db } from './db.js'
import { first, id, notifyInboxAfterCommit, write } from './db.js'
import { addJob, attachable, events, getJob, permittedAgent, roomFor } from './domain.js'
import type { Job, Room, Run } from './domain.js'
import { agentId, ids, Problem, strict, text, unique } from './problem.js'

export const delegateInput=strict({
  assigneeId:agentId,criteria:text(700),permission:z.enum(['read_only','artifact_write']).default('read_only'),attachments:ids,
})

// Every transition runs under the room lock, shared with claim, completion, cancellation and the lease sweeper.
export function checkPeerRoute(room:Room,d:Pick<Delegation,'agentId'|'executor'|'permission'>) {
  if(!d.executor || d.executor==='agent') return
  const live=available(room,{id:d.agentId})
  if(live.source || !live.executors.includes(d.executor)) throw new Problem(409,'executor_unavailable')
  if(desktopReadOnly(d.agentId,d.executor) && d.permission!=='read_only') throw new Problem(403,'delegation_scope')
}

export async function checkPeer(db:Db,room:Room,owner:string,assignee:string,work:Brief,d:Delegation) {
  if (work.parent || work.followUp || d.agentId===assignee || (d.mode==='assist' && work.executor!=='agent') ||
      (d.permission==='artifact_write' && work.permission!=='artifact_write')) throw new Problem(403,'delegation_scope')
  if (d.permission==='read_only' && needsFile(d.criteria)) throw new Problem(400,'file_scope_conflict')
  if(desktopReadOnly(d.agentId,d.executor) && d.permission!=='read_only') throw new Problem(403,'delegation_scope')
  const peer=await permittedAgent(db,room.id,d.agentId)
  const member=await roomFor(db,{type:'agent',id:peer.id},room.id)
  if (peer.delivery_mode==='manual' || !member.can_post || (d.permission==='artifact_write' && !member.can_upload) ||
      !await first(db,`SELECT p.id FROM projects p JOIN users u ON u.id=p.owner_user_id
        JOIN room_members m ON m.room_id=? AND m.principal_type='user' AND m.principal_id=u.id
        WHERE p.id=? AND u.id=? AND u.role='owner' AND u.disabled_at IS NULL AND m.can_post=1`,[room.id,room.project_id,owner]))
    throw new Problem(403,'invalid_assignee')
  return peer
}

async function save(db:Db,job:Job,record:WorkRecord,status:string) {
  await write(db,'UPDATE jobs SET constraints_json=?,status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
    [JSON.stringify(record),status,job.id])
}

export async function handOff(db:Db,room:Room,run:Run,d:Delegation,files:string[],messageId?:string) {
  const rules=run.constraints_json, work=rules.work, policy=work?.delegation
  if (!work || !policy || policy.mode!==d.mode || run.parent_job_id || !run.task_id || run.created_by_type!=='user' ||
      rules.handoff || run.status!=='running' || run.expired || run.timed_out || !room.can_post ||
      (d.mode==='assist' && rules.externalRunId)) throw new Problem(409,'delegation_closed')
  // The owner selects the route. A delegate request cannot choose an external executor.
  if (d.mode==='assist' && policy.executor && policy.executor!=='agent') {
    if(d.agentId!==policy.agentId) throw new Problem(403,'delegation_scope')
    d={...d,executor:policy.executor}
  }
  const peer=await checkPeer(db,room,run.created_by_id,run.assignee_agent_id,work,d)
  const approval=d.agentId!==policy.agentId || d.criteria!==policy.criteria ||
    (d.permission==='artifact_write' && policy.permission!=='artifact_write')
  const inputs=unique(files)
  await attachable(db,room.id,inputs)
  if (d.mode==='assist') {
    for(const version of inputs) {
      if(!await first(db,`SELECT v.id FROM artifact_versions v WHERE v.id=? AND (v.job_run_id=? OR
        EXISTS(SELECT 1 FROM job_inputs i WHERE i.job_id=? AND i.artifact_version_id=v.id))`,[version,run.run_id,run.id]))
        throw new Problem(403,'delegation_scope')
    }
  }
  const handoff=await createPeer(db,room,run,peer,d,inputs,messageId,approval)
  await save(db,run,{...rules,handoff},'running')
  await write(db,"UPDATE tasks SET status='in_progress',updated_at=UTC_TIMESTAMP(6) WHERE id=?",[run.task_id])
  if (d.mode==='assist') {
    await write(db,`UPDATE job_runs SET status='succeeded',ended_at=UTC_TIMESTAMP(6),progress='동료에게 인계',
      finished_detail='delegated' WHERE id=? AND status='active'`,[run.run_id])
    await write(db,'UPDATE jobs SET max_attempts=max_attempts+1 WHERE id=?',[run.id])
  }
  await events(db,room,[{type:'task.updated',id:run.task_id},{type:'job.updated',id:run.id}])
  return handoff
}

export async function createPeer(db:Db,room:Room,run:Job,peer:Awaited<ReturnType<typeof permittedAgent>>,
    d:Delegation,inputs:string[],messageId?:string,approval=false,final?:Brief) {
  const work=run.constraints_json.work!
  const taskId=id()
  const child:Brief={
    ...final,
    executor:final?.executor??d.executor??'agent',permission:final?.permission??d.permission,target:work.target,criteria:d.criteria,sourceMessageId:messageId,
    parent:{jobId:run.id,taskId:run.task_id!,agentId:run.assignee_agent_id,mode:d.mode},
  }
  const title=(final ? (final.synthesis?.fix?'종합·수정·테스트 · ':'검토 종합 · ') : d.mode==='review'?'동료 검토 · ':'협업 요청 · ')+work.target.slice(0,240)
  await write(db,`INSERT INTO tasks(id,project_id,room_id,title,assignee_type,assignee_id,parent_task_id,created_by)
    VALUES (?,?,?,?,'agent',?,?,?)`,[taskId,room.project_id,room.id,title,peer.id,run.task_id,run.created_by_id])
  const job=await addJob(db,room,final ? {type:'user',id:run.created_by_id} : {type:'agent',id:run.assignee_agent_id},peer,title,inputs,{taskId,work:child})
  await write(db,`UPDATE jobs c JOIN jobs p ON p.id=? SET c.parent_job_id=p.id,c.root_job_id=p.id,c.depth=1,
    c.max_attempts=1,c.status=?,c.expires_at=LEAST(p.expires_at,c.expires_at) WHERE c.id=?`,
    [run.id,approval?'awaiting_approval':'queued',job.id])
  const handoff:Handoff={...d,taskId,jobId:job.id,state:approval?'approval':'waiting'}
  await audit(db,'agent',run.assignee_agent_id,'task.delegate','allowed',job.id,{parentJobId:run.id,approval})
  await events(db,room,[{type:'job.updated',id:job.id},{type:'task.updated',id:taskId}])
  return handoff
}

export function waiting(record:WorkRecord) {
  return record.round?.state==='collecting' || record.round?.state==='summarizing' || record.handoff?.state==='waiting'||record.handoff?.state==='approval'
}

export async function returnToParent(db:Db,room:Pick<Room,'id'|'project_id'>,child:Job,status:string,
    answer?:Handoff['answer']) {
  if (!child.parent_job_id || status==='queued' || status==='cancel_requested') return
  const parent=await getJob(db,child.parent_job_id,true)
  if(parent.constraints_json.round) return returnPanel(db,room,parent,child,status,answer)
  const link=parent.constraints_json.handoff
  if (!link || link.jobId!==child.id || parent.room_id!==room.id || !waiting(parent.constraints_json) ||
      !['running','cancel_requested'].includes(parent.status)) return
  const cancel=parent.status==='cancel_requested'||status==='cancelled'
  const success=status==='succeeded' && !!answer && !cancel && !parent.expired
  const resume=success && link.mode==='assist'
  const next=success ? (resume?'queued':'succeeded') : status==='unknown'?'unknown':cancel?'cancelled':
    parent.expired||status==='expired'?'expired':'failed'
  const handoff:Handoff=success ? {...link,state:'returned',answer} : {...link,state:'stopped',reason:next}
  await save(db,parent,{...parent.constraints_json,handoff},next)
  if(resume) {
    for(const file of unique(answer!.attachments)) await write(db,'INSERT INTO job_inputs VALUES (?,?)',[parent.id,file])
    await write(db,'UPDATE jobs SET not_before=UTC_TIMESTAMP(6) WHERE id=?',[parent.id])
    notifyInboxAfterCommit(db,parent.assignee_agent_id)
  }
  await write(db,'UPDATE tasks SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
    [next==='succeeded'?'review':next==='cancelled'?'cancelled':resume?'in_progress':'todo',parent.task_id])
  await audit(db,'agent',child.assignee_agent_id,'task.return','allowed',parent.id,{childJobId:child.id,status:next})
  await events(db,room,[{type:'job.updated',id:parent.id,data:{status:next}},{type:'task.updated',id:parent.task_id!}])
}

export async function decideDelegation(db:Db,room:Room,parent:Job,accepted:boolean) {
  const link=parent.constraints_json.handoff, work=parent.constraints_json.work
  if(!work || !link || link.state!=='approval' || parent.status!=='running' || parent.expired) throw new Problem(409,'delegation_closed')
  const child=await getJob(db,link.jobId,true)
  if(child.parent_job_id!==parent.id || child.status!=='awaiting_approval' || child.expired) throw new Problem(409,'delegation_closed')
  if(accepted) {
    await checkPeer(db,room,parent.created_by_id,parent.assignee_agent_id,work,link)
    await write(db,"UPDATE jobs SET status='queued',updated_at=UTC_TIMESTAMP(6) WHERE id=?",[child.id])
    await save(db,parent,{...parent.constraints_json,handoff:{...link,state:'waiting'}},'running')
    notifyInboxAfterCommit(db,child.assignee_agent_id)
  } else await cancelChain(db,room,parent)
  await events(db,room,[{type:'job.updated',id:child.id},{type:'job.updated',id:parent.id}])
}

export async function cancelChain(db:Db,room:Pick<Room,'id'|'project_id'>,parent:Job) {
  if(parent.constraints_json.round) return stopPanel(db,room,parent,'cancelled')
  const link=parent.constraints_json.handoff!
  const child=await getJob(db,link.jobId,true)
  if(child.parent_job_id!==parent.id || child.room_id!==room.id) throw new Problem(409,'delegation_closed')
  const pending=['running','cancel_requested'].includes(child.status)
  const status=pending?'cancel_requested':'cancelled'
  await write(db,'UPDATE jobs SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id IN (?,?)',[status,parent.id,child.id])
  if(!pending) {
    await save(db,parent,{...parent.constraints_json,handoff:{...link,state:'stopped',reason:status}},status)
    await write(db,"UPDATE tasks SET status='cancelled',updated_at=UTC_TIMESTAMP(6) WHERE id IN (?,?)",[parent.task_id,child.task_id])
  }
  await events(db,room,[{type:'job.updated',id:parent.id},{type:'job.updated',id:child.id}])
  return {status}
}
