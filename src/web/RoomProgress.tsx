import { useEffect, useState } from 'react'
import { api } from './api.js'
import type { Message, Task, Thread } from './api.js'
import './progress.css'

const filters = {all:'전체',waiting:'미접수',active:'실행 중',soon:'기한 임박',expired:'만료',needs:'자료 필요',failed:'실패'}
const labels:Record<string,string> = {queued:'미접수',running:'실행 중',succeeded:'답변 도착',cancel_requested:'취소 요청',
  awaiting_approval:'승인 대기',expired:'만료',cancelled:'취소됨',failed:'실패',unknown:'결과 미확인'}
type Item = { id:string; taskId?:string; title?:string; agentName:string; agentId:string; status:string; messageId?:string; roomSeq?:string
  answerId?:string; answer?:string; answerHash?:string; checkState?:string; needs:number; soon:number; excerpt?:string
  positionCode?:string; originals?:string[]; sourceHash?:string; comparisonRevision?:number; runId?:string;heartbeatAt?:string;endedAt?:string;detail?:string;messageRead:number
  scheduleHint?:string; createdAt:string; startedAt?:string; expiresAt?:string; mode:string; progress?:string }
type Page = { items:Item[]; before:string|null }
type Props = {roomId:string; thread:Thread; source?:string; compare:(id:string)=>void; jump:(id:string)=>void; card:(task:Task)=>void
  retry:(message:Message,agentId:string)=>void; assign:(messages:Message[],compare:boolean)=>void}
const elapsed = (start:string,end?:string) => {
  const seconds=Math.max(0, Math.floor(((end?Date.parse(end):Date.now())-Date.parse(start))/1000))
  return seconds<60 ? seconds+'초' : Math.floor(seconds/60)+'분'
}
const patterns:Record<string,RegExp>={
  '직접 확인':/직접 (확인|실행|검증)|재현했|테스트(를)? 통과|측정했/,
  '전달·인용':/인용|에 따르면|보고했|전달받|참고 자료/,
  '추정':/추정|예상|가능성|보입니다|추측/,
  '근거':/근거|확인했|출처|https?:|검증|테스트|수치|통계/,
  '공통 의견':/공통|동의|같은 의견|일치|합의|공감|찬성/,
  '이견':/반대|다만|하지만|이견|다른 의견|우려|주의|차이|위험/,
  '미확인':/미확인|확인 필요|자료 부족|알 수 없|불확실|확인하지 못|확인할 수 없|모르겠/
}
function Answer({text,lens}:{text:string;lens:string}) {
  const summary=lens==='요약'?text.slice(0,240)+(text.length>240?'…':''):
    text.split(/\n|(?<=[.!?])\s+/).filter(line=>patterns[lens].test(line)).slice(0,4).join('\n').slice(0,700)
  return <>{summary||'일치하는 표현을 찾지 못했습니다.'}
    {text!==summary&&<details><summary>여기서 전문 읽기</summary><div>{text}</div></details>}</>
}
export function RoomProgress({roomId,thread,source,compare,jump,card,retry,assign}:Props) {
  const [lens,focus]=useState('요약')
  const [filter,select]=useState<keyof typeof filters>('all')
  const [page,set]=useState<Page>()
  const [error,fail]=useState('')
  const [busy,wait]=useState(false)
  const [refresh,reload]=useState(0)
  const [before,more]=useState<string[]>([])
  const base='/rooms/'+roomId
  const fetchMessage=(id:string)=>api<Message>(base+'/messages/'+id)
  useEffect(()=>{
    const controller=new AbortController()
    const q=new URLSearchParams({filter})
    if(source) q.set('source',source)
    if(before.length) q.set('before',before.at(-1)!)
    const load=()=>api<Page>(base+'/progress?'+q,{signal:controller.signal})
      .then(data=>{if(!controller.signal.aborted){set(data);fail('')}})
      .catch(e=>{if(!controller.signal.aborted)fail(e.message)})
    void load()
    const timer=setInterval(load,30000)
    return ()=>{controller.abort();clearInterval(timer)}
  },[roomId,source,filter,before,refresh,thread])
  async function action(fn:()=>Promise<void>){
    wait(true);fail('')
    try{await fn()}catch(e){fail((e as Error).message)}finally{wait(false)}
  }
  const items=page?.items??[]
  const answers=items.filter(i=>i.answerId)
  const agreeing=new Set(answers.filter(i=>i.positionCode==='agree').map(i=>i.agentId))
  const originals=new Set(answers.flatMap(i=>i.originals??[]))
  function record(i:Item,form:FormData){
    const list=String(form.get('originals')??'').split('\n').map(s=>s.trim()).filter(Boolean)
    if(list.length>12||list.some(x=>x.length>300)){fail('출처는 최대 12개, 한 줄당 300자까지 입력하세요.');return}
    void action(async()=>{
      await api(base+'/progress/'+i.id+'/comparison',{method:'PUT',data:{
        answerId:i.answerId,answerHash:i.answerHash,sourceHash:i.sourceHash,revision:i.comparisonRevision??0,
        positionCode:form.get('position'),originals:list
      }})
      reload(v=>v+1)
    })
  }
  function check(item:Item,state:string) {
    void action(async()=>{
      await api(base+'/progress/'+item.id+'/check',{method:'PUT',data:{answerId:item.answerId,answerHash:item.answerHash,state}})
      reload(v=>v+1)
    })
  }
  return <section className="room-progress">
    {source ? <div className="compare-head">
      <strong>답변 {answers.length} / {items.length}명</strong>
      <div className="progress-answer">
        <b>동의 {agreeing.size}명 · 독립 근거 {originals.size}건</b>
        <p>이 페이지에서 소유자가 분류한 답변 {answers.filter(i=>i.positionCode).length}건 기준입니다. 찬반 전체의 최초 출처를 같은 표기당 한 번씩 셉니다.</p>
        {!!originals.size&&<details><summary>최초 출처별 답변</summary>{[...originals].map(o=><div key={o}>{o}
          <footer>{answers.filter(a=>a.originals?.includes(o)).map(a=><button key={a.id} onClick={()=>jump(a.answerId!)}>{a.agentName} ↗</button>)}</footer>
        </div>)}</details>}
      </div>
      <button className="primary" disabled={busy||!answers.length} onClick={()=>void action(async()=>{
        const refs=await Promise.all([source,...answers.map(i=>i.answerId!)].map(fetchMessage))
        if(refs.some(m=>m.deletedAt)) throw Error('삭제된 글이 있습니다. 다시 확인하세요.')
        assign(refs,true)
      })}>담당자에게 종합 요청하기</button>
      <p>도착한 답변만 모아 초안을 만듭니다. 담당자를 지정하고 작업을 요청해야 실행됩니다.</p>
      <div className="progress-filters">{['요약','근거','직접 확인','전달·인용','추정','공통 의견','이견','미확인'].map(label=>
        <button key={label} aria-pressed={lens===label} onClick={()=>focus(label)}>{label}</button>)}</div>
      <small>표현을 기준으로 발췌한 후보입니다. 같은 자료를 인용한 여러 답변은 독립된 근거가 아닐 수 있습니다. 답변 전문에서 확인하세요.</small>
    </div> : <>
      <div className="progress-filters">{(Object.keys(filters) as (keyof typeof filters)[]).map(k=>
        <button key={k} aria-pressed={filter===k} onClick={()=>{select(k);more([]);set(undefined)}}>{filters[k]}</button>)}</div>
      <p>기한 임박은 15분 이내입니다. 자료 부족 표현은 확인 후보로 표시합니다. 근거 확인은 카드 승인과 별개입니다.</p>
    </>}
    {error&&<div className="error" role="alert">{error}</div>}
    {!page&&!error&&<p>불러오는 중…</p>}
    {page&&!items.length&&<p>해당하는 요청이 없습니다.</p>}
    {items.map(i=>{
      const task=thread.tasks.find(t=>t.id===i.taskId)
      const pending=['running','queued','cancel_requested'].includes(i.status)
      return <article key={i.id} className="progress-item">
        <header><strong>{i.agentName}</strong><span>{i.status==='succeeded'&&!i.answerId?'결과 확인 필요':labels[i.status]??i.status}</span>
          {!!i.soon&&<b>기한 임박</b>}{!!i.needs&&<b>{i.checkState==='needs'?'자료 필요':'자료 필요 · 확인 후보'}</b>}
          {i.checkState==='verified'&&<span>근거 확인됨</span>}</header>
        {(!source||i===items[0])&&<div className="progress-excerpt">{i.roomSeq&&i.roomSeq+'번 · '}{i.title||i.excerpt||'원글 없음'}</div>}
        <small>{new Date(i.createdAt).toLocaleString('ko-KR')} · {i.startedAt?'접수까지 '+elapsed(i.createdAt,i.startedAt):pending?'대기 '+elapsed(i.createdAt):'접수 기록 없음'}
          {pending&&i.startedAt&&' · 실행 '+elapsed(i.startedAt)}
          {i.status==='queued'&&i.mode==='scheduled'&&' · '+(i.scheduleHint||'정기 확인')}
          {pending&&i.expiresAt&&' · 기한 '+new Date(i.expiresAt).toLocaleString('ko-KR')}</small>
        {pending&&i.progress&&<p>{i.progress}</p>}
        {i.status==='queued'&&<p>{i.messageRead?'원글 읽음 위치 통과 · 접수 대기':'접수 대기'}{i.soon?' · 기한 임박, 담당자 일정을 확인하세요.':''}</p>}
        {i.status==='cancel_requested'&&<p>취소 처리 결과를 기다리세요.</p>}
        {i.status==='expired'&&<p>기존 답변 유무를 확인한 뒤 재요청하세요.</p>}
        {['failed','unknown'].includes(i.status)&&<p>이미 올라온 글과 파일부터 확인하세요. {i.detail}</p>}
        {!!i.needs&&<p>부족한 근거를 확인하고 후속 담당을 지정할 수 있습니다.</p>}
        <details><summary>처리 기록</summary>
          <small>{i.startedAt&&'접수 '+new Date(i.startedAt).toLocaleString('ko-KR')}
            {i.heartbeatAt&&' · 마지막 진행 신호 '+new Date(i.heartbeatAt).toLocaleString('ko-KR')}
            {i.endedAt&&' · 종료 '+new Date(i.endedAt).toLocaleString('ko-KR')}
            <br/>작업 {i.id}{i.runId&&<><br/>실행 {i.runId}</>}{i.answerId&&<><br/>최종 답변 {i.answerId}</>}</small>
        </details>
        {i.answer&&<div className="progress-answer">
          {source?<Answer text={i.answer} lens={lens}/>:i.answer+(i.answer.length>=240?'…':'')}
        </div>}
        {source&&i.answerId&&<details className="desk-edit" key={[i.answerHash,i.sourceHash,i.comparisonRevision].join(':')}>
          <summary>{i.positionCode?({agree:'동의',disagree:'이견',unclear:'판단 보류'}[i.positionCode]):'입장과 최초 출처 기록'} · 출처 {i.originals?.length??0}건</summary>
          <form onSubmit={e=>{e.preventDefault();record(i,new FormData(e.currentTarget))}}>
            <label className="field">원글 제안에 대한 입장<select name="position" defaultValue={i.positionCode??'unclear'}>
              <option value="unclear">판단 보류</option><option value="agree">동의</option><option value="disagree">이견</option>
            </select></label>
            <label className="field">독립성을 확인한 최초 출처<textarea name="originals" rows={3} defaultValue={i.originals?.join('\n')} placeholder="같은 원자료는 동일한 이름 또는 URL로 한 줄씩"/></label>
            <small>확인 전에는 비워 두세요. 원글이나 답변이 수정되면 집계에서 제외됩니다.</small>
            <button className="primary" disabled={busy}>비교 기록 저장</button>
          </form>
        </details>}
        <footer>
          {i.messageId&&<button onClick={()=>jump(i.messageId!)}>원글</button>}
          {!source&&i.messageId&&!i.taskId&&<button onClick={()=>compare(i.messageId!)}>답변 모아보기</button>}
          {i.answerId&&<button onClick={()=>jump(i.answerId!)}>답변 전문</button>}
          {task&&<button onClick={()=>card(task)}>작업 카드</button>}
          {i.messageId&&!task&&i.status==='expired'&&<button disabled={busy} onClick={()=>void action(async()=>{
            const m=await fetchMessage(i.messageId!)
            if(m.deletedAt) throw Error('삭제된 글입니다.')
            retry(m,i.agentId)
          })}>이 비서만 다시 요청</button>}
          {i.answerId&&<>
            {i.checkState!=='needs'&&<button disabled={busy} onClick={()=>check(i,'needs')}>자료 필요 표시</button>}
            {i.checkState!=='verified'&&<button disabled={busy} onClick={()=>check(i,'verified')}>근거 확인</button>}
          </>}
          {(i.answerId||i.messageId)&&<button disabled={busy} onClick={()=>void action(async()=>{
            const list=await Promise.all([i.messageId,i.answerId].filter((id):id is string=>!!id).map(fetchMessage))
            if(list.some(m=>m.deletedAt)) throw Error('삭제된 글입니다.')
            assign(list,false)
          })}>후속 담당 지정</button>}
        </footer>
      </article>
    })}
    <div className="progress-filters">
      {before.length>0&&<button onClick={()=>{more(v=>v.slice(0,-1));set(undefined)}}>이전 페이지</button>}
      {page?.before&&<button onClick={()=>{more(v=>[...v,page.before!]);set(undefined)}}>다음 페이지</button>}
    </div>
  </section>
}
