import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { audit, equal, sha, user } from './auth.js'
import type { User } from './auth.js'
import { first, id, pool, rows, transaction, write } from './db.js'
import type { Db } from './db.js'
import { canonical, events, idempotent, roomFor } from './domain.js'
import type { Room } from './domain.js'
import { missing, param, parse, Problem, strict, text, uuid } from './problem.js'
import { createRateLimit } from './rate-limit.js'

const path = '/api/v1/rooms/:roomId/local-link'
const reader = '/api/v1/local-reader/'
const hex = z.string().regex(/^[0-9a-f]{64}$/)
const link = { roomId: uuid, linkId: uuid, deviceId: uuid, folderId: uuid }
const pair = strict({ ...link, alias: text(40).regex(/^[가-힣a-zA-Z0-9 _.\-]+$/), tokenHash: hex })
const inspect = strict({ ...link, taskId: uuid })
const result = z.discriminatedUnion('status', [
  strict({ status: z.literal('ok'), files:z.int().min(1).max(32), bytes:z.int().min(0).max(4194304),
    lines:z.int().min(0).max(4194304), conflicts:z.int().min(0), todoLines:z.int().min(0), sha256:hex }),
  strict({ status:z.literal('blocked'), reason:z.enum(['unsafe','changed','unavailable']) }),
])
type Result = z.infer<typeof result>
const complete = inspect.extend({ result })
const rate = createRateLimit()

async function manages(db: Db | typeof pool, actor: User, room: Room) {
  return actor.role === 'owner' && !!room.can_post &&
    !!await first(db, 'SELECT id FROM projects WHERE id=? AND owner_user_id=? AND archived_at IS NULL', [room.project_id,actor.id])
}

async function ownerRoom(db: Db, actor: User, roomId: string) {
  const room = await roomFor(db, actor, roomId, true)
  if (!await manages(db, actor, room)) throw new Problem(403, 'forbidden_scope')
  return room
}

type Check = { taskId:string; state:string; expired:number; checked:number; result:Result|null }
async function pending(db:Db, linkId:string) {
  return first<Check>(db, `SELECT task_id taskId,state,expires_at<=UTC_TIMESTAMP(6) expired,
    checked_at IS NOT NULL checked,result FROM room_local_checks
    WHERE link_id=? AND state IN ('queued','running') LIMIT 1 FOR UPDATE`,[linkId])
}
async function finish(db:Db, room:Pick<Room,'id'|'project_id'>, taskId:string, outcome:Result|null) {
  const state = !outcome ? 'cancelled' : outcome.status === 'ok' ? 'succeeded' : 'blocked'
  const note = !outcome ? '로컬 연결 해제' : outcome.status === 'ok' ? '읽기 전용 점검 완료' : '로컬 점검 보류'
  await write(db,'UPDATE room_local_checks SET state=?,result=? WHERE task_id=?',
    [state,outcome ? JSON.stringify(outcome) : null,taskId])
  await write(db,'UPDATE tasks SET status=?,next_action=?,updated_at=UTC_TIMESTAMP(6) WHERE id=? AND room_id=?',
    [state==='cancelled'?'cancelled':state==='succeeded'?'done':'review',note,taskId,room.id])
  await events(db,room,[{type:'task.updated',id:taskId}])
}

// A disconnected PC won't poll again. Expire its pending checks without reassigning them.
export async function expireLocalChecks() {
  const due=await rows<{roomId:string;linkId:string;taskId:string}>(pool,`SELECT t.room_id roomId,c.link_id linkId,c.task_id taskId
    FROM room_local_checks c JOIN tasks t ON t.id=c.task_id
    WHERE c.state IN ('queued','running') AND c.expires_at<=UTC_TIMESTAMP(6) LIMIT 100`)
  for(const item of due) await transaction(async db=>{
    const room=await first<Pick<Room,'id'|'project_id'>>(db,'SELECT id,project_id FROM rooms WHERE id=? FOR UPDATE',[item.roomId])
    const work=await pending(db,item.linkId)
    if(room && work?.taskId===item.taskId && work.expired) await finish(db,room,item.taskId,{status:'blocked',reason:'unavailable'})
  })
}

// Reader credentials do not grant agent, file, room or account access. Serialize all
// checks with unlink and recheck the original owner's membership on every request.
async function readerRoom(db:Db, req:FastifyRequest, input:z.infer<typeof inspect> | Omit<z.infer<typeof inspect>,'taskId'>) {
  const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
  if (!token) throw new Problem(401,'invalid_token')
  const bound = await first<{ owner_id:string; token_hash:string }>(db,`SELECT owner_id, token_hash
    FROM room_local_links WHERE id=? AND room_id=? AND device_id=? AND folder_id=? AND active_slot=1`,
    [input.linkId,input.roomId,input.deviceId,input.folderId])
  if (!bound || !equal(bound.token_hash,sha(token))) throw missing()
  const room = await roomFor(db,{type:'user',id:bound.owner_id},input.roomId,true)
  if (!room.can_post || !await first(db,`SELECT l.id FROM room_local_links l
    JOIN projects p ON p.id=? AND p.owner_user_id=l.owner_id
    JOIN users u ON u.id=l.owner_id AND u.disabled_at IS NULL AND u.role='owner'
    WHERE l.id=? AND l.active_slot=1 FOR UPDATE`,[room.project_id,input.linkId])) throw missing()
  return room
}

export function localRoomRoutes(app:FastifyInstance) {
  app.get(path, async(req,reply)=>{
    const actor=await user(req,reply)
    const room=await roomFor(pool,actor,param(req,'roomId'))
    if(!await manages(pool,actor,room)) return {canManage:false,link:null,tasks:[]}
    const current=await first<{online:number}>(pool,`SELECT id linkId,device_id deviceId,folder_id folderId,
      label AS alias,seen_at>UTC_TIMESTAMP(6)-INTERVAL 30 SECOND online
      FROM room_local_links WHERE room_id=? AND owner_id=? AND active_slot=1`,[room.id,actor.id])
    const tasks=await rows(pool,`SELECT c.task_id taskId,t.title,c.state status,l.label AS alias,
      DATE_FORMAT(t.created_at,'%Y-%m-%dT%H:%i:%sZ') createdAt,c.source_message_id sourceMessageId,c.result
      FROM room_local_links l JOIN room_local_checks c ON c.link_id=l.id JOIN tasks t ON t.id=c.task_id
      WHERE l.room_id=? AND l.owner_id=? ORDER BY t.created_at DESC LIMIT 30`,[room.id,actor.id])
    return {canManage:true,link:current?{...current,online:Boolean(current.online)}:null,tasks}
  })
  app.post(path,async(req,reply)=>{
    const actor=await user(req,reply)
    const input=parse(pair,req.body)
    if(input.roomId!==param(req,'roomId')) throw new Problem(409,'link_changed')
    await idempotent(req,actor,async db=>{
      const room=await ownerRoom(db,actor,input.roomId)
      await write(db,`INSERT INTO room_local_links(id,room_id,owner_id,device_id,folder_id,label,token_hash)
        VALUES (?,?,?,?,?,?,?)`,[input.linkId,room.id,actor.id,input.deviceId,input.folderId,input.alias,input.tokenHash])
      await audit(db,'user',actor.id,'local.link','allowed',input.linkId,{roomId:room.id})
      await events(db,room,[{type:'room.updated',id:room.id}])
      return {status:204,body:{}}
    })
    return reply.code(204).send()
  })
  app.delete(path,async(req,reply)=>{
    const actor=await user(req,reply)
    const {linkId}=parse(strict({linkId:uuid}),req.body)
    await idempotent(req,actor,async db=>{
      const room=await ownerRoom(db,actor,param(req,'roomId'))
      const update=await write(db,`UPDATE room_local_links SET active_slot=NULL,revoked_at=UTC_TIMESTAMP(6)
        WHERE id=? AND room_id=? AND owner_id=? AND active_slot=1`,[linkId,room.id,actor.id])
      if(!update.affectedRows) throw new Problem(409,'link_changed')
      const work=await pending(db,linkId)
      if(work) await finish(db,room,work.taskId,null)
      await audit(db,'user',actor.id,'local.unlink','allowed',linkId,{roomId:room.id,cancelled:work?.taskId})
      await events(db,room,[{type:'room.updated',id:room.id}])
      return {status:204,body:{}}
    })
    return reply.code(204).send()
  })
  app.post(path+'/tasks',async(req,reply)=>{
    const actor=await user(req,reply)
    const input=parse(strict({linkId:uuid,title:text(100),sourceMessageId:uuid.optional()}),req.body)
    const response=await idempotent(req,actor,async db=>{
      const room=await ownerRoom(db,actor,param(req,'roomId'))
      const current=await first<{online:number}>(db,`SELECT seen_at>UTC_TIMESTAMP(6)-INTERVAL 30 SECOND online
        FROM room_local_links WHERE room_id=? AND owner_id=? AND id=? AND active_slot=1 FOR UPDATE`,
        [room.id,actor.id,input.linkId])
      if(!current) throw new Problem(409,'link_changed')
      if(!current.online) throw new Problem(409,'device_offline')
      if(input.sourceMessageId && !await first(db,'SELECT id FROM messages WHERE room_id=? AND id=? AND deleted_at IS NULL',
        [room.id,input.sourceMessageId])) throw missing()
      const prior=await pending(db,input.linkId)
      if(prior && !prior.expired) throw new Problem(409,'local_busy')
      if(prior) await finish(db,room,prior.taskId,{status:'blocked',reason:'unavailable'})
      const taskId=id()
      await write(db,`INSERT INTO tasks (id,project_id,room_id,title,assignee_type,assignee_id,next_action,created_by)
        VALUES (?,?,?,?,'user',?,'로컬 읽기 전용 점검 대기',?)`,[taskId,room.project_id,room.id,input.title,actor.id,actor.id])
      await write(db,`INSERT INTO room_local_checks(task_id,link_id,source_message_id,state,expires_at)
        VALUES (?,?,?,'queued',UTC_TIMESTAMP(6)+INTERVAL 2 MINUTE)`,[taskId,input.linkId,input.sourceMessageId??null])
      await audit(db,'user',actor.id,'local.check','allowed',taskId,{linkId:input.linkId})
      await events(db,room,[{type:'task.updated',id:taskId}])
      return {status:201,body:{taskId}}
    })
    return reply.code(response.status).send(response.body)
  })

  for (const action of ['poll','check','complete'] as const) app.post(reader+action,async(req,reply)=>{
    if(rate(req.ip,240)) throw new Problem(429,'rate_limited')
    const input=action==='poll'?{action,...parse(strict(link),req.body)}
      :action==='check'?{action,...parse(inspect,req.body)}:{action,...parse(complete,req.body)}
    const output=await transaction(async db=>{
      const room=await readerRoom(db,req,input)
      if(input.action==='poll'){
        await write(db,'UPDATE room_local_links SET seen_at=UTC_TIMESTAMP(6) WHERE id=?',[input.linkId])
        const work=await pending(db,input.linkId)
        if(!work) return
        if(work.expired) {
          await finish(db,room,work.taskId,{status:'blocked',reason:'unavailable'})
          return
        }
        if(work.state==='queued'){
          await write(db,"UPDATE room_local_checks SET state='running' WHERE task_id=?",[work.taskId])
          await write(db,`UPDATE tasks SET status='in_progress',next_action='로컬 점검 중',updated_at=UTC_TIMESTAMP(6)
            WHERE id=?`,[work.taskId])
          await events(db,room,[{type:'task.updated',id:work.taskId}])
        }
        return {roomId:input.roomId,linkId:input.linkId,folderId:input.folderId,deviceId:input.deviceId,taskId:work.taskId}
      }
      const work=await first<Check>(db,`SELECT state,expires_at<=UTC_TIMESTAMP(6) expired,checked_at IS NOT NULL checked,result
        FROM room_local_checks WHERE link_id=? AND task_id=? FOR UPDATE`,[input.linkId,input.taskId])
      if(!work) throw missing()
      if(input.action==='complete' && work.result && canonical(work.result)===canonical(input.result)) return
      if(work.state!=='running'||work.expired) throw new Problem(409,'link_changed')
      if(input.action==='check'){
        await write(db,'UPDATE room_local_checks SET checked_at=UTC_TIMESTAMP(6) WHERE task_id=?',[input.taskId])
        return
      }
      if(!work.checked) throw new Problem(409,'check_required')
      const report=input.result
      if(report.status==='ok' && (report.conflicts>report.lines || report.todoLines>report.lines)) throw new Problem(400,'invalid_request')
      await finish(db,room,input.taskId,report)
      await audit(db,'reader',input.deviceId,'local.complete','allowed',input.taskId,{status:report.status})
    })
    return output ?? reply.code(204).send()
  })
}
