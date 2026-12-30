import { useEffect, useState } from 'react'
import { api, ApiError } from './api.js'

type Payload={clientMsgId:string;body:string;attachments:string[];mentionAgentIds:string[];replyToId?:string;autoCall?:boolean}
export type PendingPost={user:string;room:string;created:number;payload:Payload}
const prefix='aw:pending-post:v1:'
const key=(p:PendingPost)=>prefix+p.user+':'+p.room+':'+p.payload.clientMsgId
const ttl=24*3600000
export function pendingPosts(user:string,room:string,logout=false) {
  const list:PendingPost[]=[]
  try {
    for(const name of Object.keys(localStorage).filter(n=>n.startsWith(prefix))) {
      try {
        const p=JSON.parse(localStorage.getItem(name)!) as PendingPost
        if(key(p)!==name||!Number.isFinite(p.created)||Date.now()-p.created>=ttl||p.created>Date.now()||
           typeof p.payload.body!=='string'||!Array.isArray(p.payload.attachments)||!Array.isArray(p.payload.mentionAgentIds)||
           (logout&&p.user===user)) localStorage.removeItem(name)
        else if(p.user===user&&(!room||p.room===room)) list.push(p)
      } catch {localStorage.removeItem(name)}
    }
  } catch { /* Sending will explicitly report unavailable storage. */ }
  return list.sort((a,b)=>a.created-b.created)
}
export function forgetPost(p:PendingPost) {localStorage.removeItem(key(p))}
export async function deliver(p:PendingPost) {
  let original:string|null
  try {
    original=localStorage.getItem(key(p))
    if(!original) localStorage.setItem(key(p),JSON.stringify(p))
  } catch {throw Error('이 기기에 전송 내용을 저장할 수 없어 보내지 않았습니다. 브라우저 저장 공간을 확인하세요.')}
  if(original && JSON.stringify(JSON.parse(original).payload)!==JSON.stringify(p.payload)) throw Error('전송 대기 내용이 다릅니다.')
  try {
    const result=await api<{id:string;roomSeq:string}>('/rooms/'+p.room+'/messages',{method:'POST',data:p.payload})
    if(!result.id||!result.roomSeq) throw Error('전송 확인이 필요합니다.')
    forgetPost(p)
    return result
  }catch(error){
    if(error instanceof ApiError && [400,403,404,413,422].includes(error.status)) forgetPost(p)
    throw error
  }
}
export function Recovery({posts,done,discard}:{posts:PendingPost[];done:(p:PendingPost,seq:string,deleted:boolean)=>void;discard:(p:PendingPost)=>void}) {
  const p=posts[0]
  const [status,set]=useState('전송 확인 중…')
  const [busy,wait]=useState(false)
  const [unknown,allow]=useState(false)
  const [confirm,ask]=useState(false)
  async function check(signal?:AbortSignal) {
    wait(true);allow(false);set('전송 확인 중…')
    try {
      const r=await api<{id:string;roomSeq:string;deleted:number}>('/rooms/'+p.room+'/sent/'+p.payload.clientMsgId,{signal})
      if(!signal?.aborted&&r.id&&r.roomSeq) done(p,r.roomSeq,!!r.deleted)
    }catch(e){
      if(signal?.aborted) return
      if(e instanceof ApiError&&e.status===404){set('게시 확인 필요');allow(true)}
      else set('연결 후 다시 확인하세요.')
    }finally{if(!signal?.aborted) wait(false)}
  }
  useEffect(()=>{const ctrl=new AbortController();void check(ctrl.signal);return ()=>ctrl.abort()},[])
  async function resend(){
    wait(true)
    try{
      if(Date.now()-p.created>=ttl || !localStorage.getItem(key(p))) return discard(p)
      const r=await deliver(p)
      done(p,r.roomSeq,false)
    }catch(e){set((e as Error).message);allow(false)}
    finally{wait(false)}
  }
  return <div className="post-recovery" role="status">
    <strong>{status} · {posts.length}건</strong>
    <div>{p.payload.body.slice(0,90)} {p.payload.attachments.length>0&&'첨부 '+p.payload.attachments.length+'개'}
      {p.payload.mentionAgentIds.map(a=>' @'+a)}</div>
    <small>이 기기에서 최대 24시간 보관 · 자동 재전송 안 함</small>
    <footer>
      <button disabled={busy} onClick={()=>void check()}>게시 확인</button>
      {unknown&&<button disabled={busy} onClick={()=>void resend()}>같은 내용 다시 전송</button>}
      <button disabled={busy} onClick={()=>confirm?discard(p):ask(true)}>{confirm?'기기 기록만 삭제':'대기 해제'}</button>
    </footer>
  </div>
}
