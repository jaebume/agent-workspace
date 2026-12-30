import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { agent, user, type Principal } from './auth.js'
import { first, id, pool, rows, write, type Db } from './db.js'
import { events, idempotent, roomFor } from './domain.js'
import { missing, param, parse, Problem, strict, text, uuid, unique } from './problem.js'

export const questionInput=strict({
  question:text(500), choices:z.array(text(100)).max(6).default([]), dueAt:z.iso.datetime({offset:true}).optional()
})
export async function ask(db:Db,room:string,source:string,author:Principal,input:z.infer<typeof questionInput>) {
  const questionId=id()
  await write(db,`INSERT INTO room_questions(id,room_id,source_id,question,choices,due_at,author_type,author_id)
    VALUES(?,?,?,?,?,?,?,?)`,[questionId,room,source,input.question,JSON.stringify(unique(input.choices)),
    input.dueAt?new Date(input.dueAt):null,author.type,author.id])
  return questionId
}
const resolved=z.enum(['accepted','deferred','rejected'])
export const category=z.enum(['correction','briefing','release','review','chat'])
export const categorySql=`CASE WHEN m.deleted_at IS NOT NULL THEN NULL
  WHEN m.body LIKE '[정정%' THEN 'correction'
  WHEN LEFT(m.body,60) LIKE '%배포 공지%' THEN 'release'
  WHEN LEFT(m.body,60) LIKE '%브리핑%' THEN 'briefing'
  WHEN LEFT(m.body,60) LIKE '%회고%' THEN 'review' ELSE 'chat' END`

export function roomDesk(app:FastifyInstance){
  const base='/api/v1/rooms/:roomId'
  for(const byAgent of [false,true]){
    app.get((byAgent?'/api/v1/agent/rooms/:roomId':base)+'/decisions',async(req,reply)=>{
      const reader=byAgent?await agent(req,reply,'agent:post'):await user(req,reply)
      const room=await roomFor(pool,reader,param(req,'roomId'))
      const {state,before}=parse(strict({state:resolved.or(z.literal('pending')).optional(),before:uuid.optional()}),req.query)
      const list=await rows<{id:string;revision:number}>(pool,`SELECT q.id,q.source_id sourceId,CAST(m.room_seq AS CHAR) roomSeq,
        q.question,q.choices,q.state,q.revision,q.due_at dueAt,q.updated_at updatedAt,
        COALESCE(a.display_name,u.display_name) authorName,LEFT(m.body,140) excerpt
        FROM room_questions q JOIN messages m ON m.id=q.source_id AND m.room_id=q.room_id AND m.deleted_at IS NULL
        LEFT JOIN users u ON q.author_type='user' AND u.id=q.author_id
        LEFT JOIN agents a ON q.author_type='agent' AND a.id=q.author_id
        WHERE q.room_id=? ${state?'AND q.state=?':''} ${before?'AND q.id<?':''} ORDER BY q.id DESC LIMIT 21`,
        [room.id,...(state?[state]:[]),...(before?[before]:[])])
      const page=list.slice(0,20)
      const history=page.length?await rows<{questionId:string;revision:number}>(pool,`SELECT h.question_id questionId,h.state,
        h.answer,h.reason,h.revisit_condition revisitCondition,h.revision,h.decided_at decidedAt,u.display_name ownerName FROM room_answers h
        JOIN users u ON u.id=h.owner_id JOIN room_questions q ON q.id=h.question_id
        WHERE q.room_id=? AND h.question_id IN (?) AND h.revision>q.revision-10 ORDER BY h.revision DESC`,[room.id,page.map(x=>x.id)]):[]
      return {items:page.map(x=>({...x,untrusted:true,history:history.filter(h=>h.questionId===x.id&&h.revision<=x.revision)})),
        before:list.length>20?page.at(-1)!.id:null,canDecide:reader.type==='user'&&reader.role==='owner'&&!!room.can_post}
    })
  }
  for(const update of [false,true]){
    app.post(base+'/decisions'+(update?'/:id':''),async(req,reply)=>{
      const owner=await user(req,reply)
      if(owner.role!=='owner')throw new Problem(403,'forbidden_scope')
      const roomId=param(req,'roomId')
      if(!(await roomFor(pool,owner,roomId)).can_post)throw new Problem(403,'post_forbidden')
      const result=await idempotent(req,owner,async db=>{
        const room=await roomFor(db,owner,roomId,true)
        if(!room.can_post)throw new Problem(403,'post_forbidden')
        let questionId:string
        if(update){
          questionId=param(req,'id')
          const input=parse(strict({revision:z.number().int().nonnegative(),state:resolved,answer:text(600),reason:z.string().trim().max(1000).default(''),revisitCondition:text(500).optional()}),req.body)
          if(input.revisitCondition&&input.state!=='deferred')throw new Problem(400,'invalid_request')
          const current=await first<{revision:number}>(db,`SELECT q.revision FROM room_questions q JOIN messages m ON m.id=q.source_id
            AND m.room_id=q.room_id AND m.deleted_at IS NULL WHERE q.room_id=? AND q.id=? FOR UPDATE`,[roomId,questionId])
          if(!current)throw missing()
          if(current.revision!==input.revision)throw new Problem(409,'decision_changed')
          await write(db,'INSERT INTO room_answers(question_id,revision,state,answer,reason,owner_id,revisit_condition) VALUES(?,?,?,?,?,?,?)',
            [questionId,input.revision+1,input.state,input.answer,input.reason,owner.id,input.revisitCondition??null])
          await write(db,'UPDATE room_questions SET state=?,revision=revision+1,updated_at=UTC_TIMESTAMP(6) WHERE id=?',[input.state,questionId])
        }else{
          const input=parse(questionInput.extend({sourceId:uuid}),req.body)
          if(!await first(db,'SELECT id FROM messages WHERE id=? AND room_id=? AND deleted_at IS NULL',[input.sourceId,roomId]))throw missing()
          questionId=await ask(db,room.id,input.sourceId,owner,input)
        }
        await events(db,room,[{type:'room.updated',id:roomId}])
        return {status:update?200:201,body:{id:questionId}}
      })
      return reply.code(result.status).send(result.body)
    })
  }
  app.get(base+'/activity',async(req,reply)=>{
    const reader=await user(req,reply)
    const room=await roomFor(pool,reader,param(req,'roomId'))
    const items=await rows(pool,`SELECT a.id,a.display_name name,a.schedule_hint scheduleHint,
      CAST(c.last_read_seq AS CHAR) readSeq,c.updated_at readAt,
      a.bridge_version version,a.reported_features features,a.reported_at reportedAt,
      (SELECT MAX(r.started_at) FROM jobs j JOIN job_runs r ON r.job_id=j.id
       WHERE j.room_id=b.room_id AND j.assignee_agent_id=a.id) startedAt,
      (SELECT MAX(r.ended_at) FROM jobs j JOIN job_runs r ON r.job_id=j.id
       JOIN messages m ON m.id=JSON_VALUE(r.completion_body,'$.messageId') AND m.job_run_id=r.id AND m.room_id=j.room_id
       AND m.sender_type='agent' AND m.sender_id=a.id AND m.deleted_at IS NULL
       WHERE j.room_id=b.room_id AND j.assignee_agent_id=a.id AND r.status='succeeded' AND j.status='succeeded') answeredAt
      FROM room_members b JOIN agents a ON b.principal_type='agent' AND b.principal_id=a.id
      LEFT JOIN agent_room_cursors c ON c.room_id=b.room_id AND c.agent_id=a.id
      WHERE b.room_id=? AND a.enabled=1 ORDER BY a.display_name`,[room.id])
    return {items,latestRoomSeq:room.latestSeq}
  })
  app.get(base+'/search',async(req,reply)=>{
    const room=await roomFor(pool,await user(req,reply),param(req,'roomId'))
    const input=parse(strict({q:text(150).optional(),author:text(100).optional(),date:z.iso.date().optional(),category:category.optional(),
      before:z.string().regex(/^\d{1,19}$/).optional(),parent:uuid.optional()}),req.query)
    const tests=['m.room_id=?','m.deleted_at IS NULL'],args:(string|Date)[]=[room.id]
    if(input.before){tests.push('m.room_seq<?');args.push(input.before)}
    if(input.parent){tests.push('(m.reply_to_id=? OR m.id=?)');args.push(input.parent,input.parent)}
    if(input.category){tests.push(categorySql+'=?');args.push(input.category)}
    if(input.q){tests.push('LOCATE(?,m.body)>0');args.push(input.q)}
    if(input.author){tests.push("LOCATE(?,COALESCE(a.display_name,u.display_name,''))>0 OR (m.sender_type='agent' AND m.sender_id=?)");args.push(input.author,input.author)}
    if(input.date){
      const start=new Date(input.date+'T00:00:00+09:00')
      tests.push('m.created_at>=? AND m.created_at<?');args.push(start,new Date(start.getTime()+86400000))
    }
    const list=await rows<{roomSeq:string}>(pool,`SELECT m.id,CAST(m.room_seq AS CHAR) roomSeq,m.created_at createdAt,
      COALESCE(a.display_name,u.display_name,'시스템') author,LEFT(m.body,250) excerpt,${categorySql} category
      FROM messages m LEFT JOIN agents a ON m.sender_type='agent' AND a.id=m.sender_id
      LEFT JOIN users u ON m.sender_type='user' AND u.id=m.sender_id
      WHERE (${tests.join(') AND (')}) ORDER BY m.room_seq DESC LIMIT 26`,args)
    return {items:list.slice(0,25),before:list.length>25?list[24].roomSeq:null}
  })
}
