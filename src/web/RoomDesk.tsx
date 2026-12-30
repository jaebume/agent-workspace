import {useEffect,useState,type FormEvent} from 'react'
import {api,ApiError,type Message} from './api.js'
import type {PendingPost} from './postRecovery.js'

const states={pending:'대기',accepted:'채택',deferred:'보류',rejected:'폐기'}
const types={briefing:'브리핑',release:'배포 공지',review:'회고',correction:'정정',chat:'일반'}
const date=(v?:string|number)=>v?new Date(v).toLocaleString('ko-KR'):'기록 없음'
type Decision={id:string;sourceId:string;roomSeq:string;question:string;choices:string[];dueAt?:string;revision:number
  authorName:string;state:keyof typeof states;excerpt:string;history:{state:keyof typeof states;revision:number;ownerName:string;decidedAt:string;answer:string;reason:string;revisitCondition?:string}[]}
type Activity={id:string;name:string;readSeq:string;readAt:string;startedAt:string;answeredAt:string;version:string;reportedAt:string;features:string[];scheduleHint:string}
type Hit={id:string;roomSeq:string;author:string;excerpt:string;createdAt:string;category:keyof typeof types}
type Page<T>={items:T[];before?:string;latestRoomSeq?:string;canDecide?:boolean}
type Props={roomId:string;source?:Message;posts:PendingPost[];jump:(id:string)=>void;recover:(p:PendingPost)=>void}

function Resolve({item,busy,save}:{item:Decision;busy:boolean;save:(id:string,data:object)=>void}){
  const [answer,set]=useState('')
  const [state,choose]=useState(item.state==='pending'?'accepted':item.state)
  return <details className="desk-edit"><summary>{item.revision?'결정 변경':'답변하기'}</summary>
    <form onSubmit={e=>{
      e.preventDefault()
      const form=new FormData(e.currentTarget)
      save('/'+item.id,{revision:item.revision,state,answer,reason:form.get('reason'),revisitCondition:String(form.get('revisit')??'').trim()||undefined})
    }}>
      <div className="progress-filters">{item.choices.map(c=><button key={c} type="button" onClick={()=>set(c)}>{c}</button>)}</div>
      <label className="field">결정<select name="state" value={state} onChange={e=>choose(e.target.value as typeof state)}><option value="accepted">채택</option><option value="deferred">보류</option><option value="rejected">폐기</option></select></label>
      <label className="field">답변<textarea required maxLength={600} value={answer} onChange={e=>set(e.target.value)} placeholder="선택지를 누르거나 직접 입력"/></label>
      <label className="field">{state==='deferred'?'보류 사유':'이유'} (선택)<input name="reason" maxLength={1000}/></label>
      {state==='deferred'&&<label className="field">재검토 조건 (선택)<textarea name="revisit" maxLength={500} placeholder="예) 새 공고가 게시되면 자격 요건 다시 확인"/></label>}
      <button className="primary" disabled={busy||!answer.trim()}>결정 저장</button>
    </form></details>
}
export function RoomDesk({roomId,source,posts,jump,recover}:Props){
  const [tab,select]=useState(source?'원글':'결정함')
  const [state,filter]=useState('pending')
  const [query,search]=useState('')
  const [page,show]=useState<Page<Decision|Activity|Hit>>()
  const [before,more]=useState<string[]>([])
  const [version,refresh]=useState(0)
  const [error,fail]=useState('')
  const [notice,tell]=useState('')
  const [busy,wait]=useState(false)
  const base='/rooms/'+roomId
  function reset(){more([]);show(undefined);fail('');tell('')}
  useEffect(()=>{
    if(tab==='전송함')return
    const c=new AbortController()
    const params=new URLSearchParams(tab==='검색'?query:tab==='원글'?{parent:source!.id}:tab==='결정함'&&state?{state}:{})
    if(before.length)params.set('before',before.at(-1)!)
    const path=tab==='결정함'?'/decisions':tab==='비서 상태'?'/activity':'/search'
    void api<Page<Decision|Activity|Hit>>(base+path+'?'+params,{signal:c.signal})
      .then(p=>{if(!c.signal.aborted)show(p)}).catch(e=>{if(!c.signal.aborted)fail(e.message)})
    return ()=>c.abort()
  },[base,tab,state,query,source,before,version])
  async function save(path:string,data:object){
    wait(true);fail('');tell('')
    try{
      await api(base+'/decisions'+path,{method:'POST',key:crypto.randomUUID(),data})
      reset();filter(path?'':'pending');select('결정함');refresh(v=>v+1);tell(path?'결정을 저장했습니다.':'대기함에 등록했습니다.')
    }catch(e){
      if(e instanceof ApiError&&e.status===409){fail(path?'다른 곳에서 결정이 변경됐습니다. 이력을 확인하세요.':'이미 등록된 글입니다. 결정함에서 확인하세요.');refresh(v=>v+1)}
      else fail((e as Error).message)
    }finally{wait(false)}
  }
  function register(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    const f=new FormData(e.currentTarget)
    void save('',{sourceId:source!.id,question:f.get('question'),choices:String(f.get('choices')).split('\n').map(s=>s.trim()).filter(Boolean),
      dueAt:f.get('due')?new Date(String(f.get('due'))).toISOString():undefined})
  }
  return <section className="room-progress desk">
    <div className="progress-filters">{[...(source?['원글']:[]),'결정함','검색','비서 상태','전송함'].map(t=>
      <button key={t} disabled={busy} aria-pressed={tab===t} onClick={()=>{reset();select(t)}}>{t}{t==='전송함'&&posts.length?' '+posts.length:''}</button>)}</div>
    {error&&<div role="alert" className="error">{error}</div>}{notice&&<strong role="status">{notice}</strong>}
    {tab==='원글'&&source&&<>
      <form className="progress-item" onSubmit={register}>
        <strong>{source.roomSeq}번 · 결정할 질문 등록</strong>
        <p>{source.body.slice(0,160)}</p>
        <label className="field">질문<input name="question" required maxLength={500}/></label>
        <label className="field">선택지 (한 줄에 하나씩 최대 6개)<textarea name="choices" rows={2}/></label>
        <label className="field">기한 (선택, 이 기기 기준)<input type="datetime-local" name="due"/></label>
        <button disabled={busy} className="primary">대기함에 등록</button>
      </form><strong>원글과 직접 답글</strong></>}
    {tab==='검색'&&<form className="progress-item" onSubmit={e=>{
      e.preventDefault();const q=new URLSearchParams()
      new FormData(e.currentTarget).forEach((v,k)=>{if(String(v).trim())q.set(k,String(v).trim())})
      reset();search(q.toString())
    }}>
      <input name="q" aria-label="본문 검색" placeholder="본문 키워드" maxLength={150}/>
      <input name="author" placeholder="작성자 이름 또는 비서 ID" aria-label="작성자" maxLength={100}/>
      <label className="field">날짜 (한국 시간)<input type="date" name="date"/></label>
      <select aria-label="글 유형" name="category"><option value="">모든 유형</option>{Object.entries(types).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
      <button className="primary">글 찾기</button><small>유형은 글의 시작 부분으로 분류한 참고 표시입니다.</small>
    </form>}
    {tab==='결정함'&&<>
      <p>방 참여자가 볼 수 있습니다. 결정은 기록만 남기며 호출·승인·배포를 실행하지 않습니다. 최근 채택 3건은 일반 대화의 참고 자료로 제공됩니다.</p>
      <div className="progress-filters">{Object.entries({...states,'':'전체'}).map(([v,t])=><button key={v} aria-pressed={state===v} onClick={()=>{reset();filter(v)}}>{t}</button>)}</div>
      {(page?.items as Decision[])?.map(d=><article className="progress-item" key={d.id+d.revision}>
        <header><span>{states[d.state]} · {d.authorName}</span>{d.dueAt&&<b>{d.state==='pending'&&Date.parse(d.dueAt)<Date.now()?'기한 지남':'기한'} · {date(d.dueAt)}</b>}</header>
        <strong>{d.question}</strong><p>{d.excerpt}</p>
        <footer><button onClick={()=>jump(d.sourceId)}>원글 {d.roomSeq}번 ↗</button></footer>
        {!!d.revision&&<small>최근 변경 {d.history.length} / {d.revision}건</small>}
        {d.history.map(h=><div key={h.revision} className="progress-answer">{states[h.state]} · {h.answer}{h.reason&&<p>{h.state==='deferred'?'보류 사유':'이유'} · {h.reason}</p>}{h.revisitCondition&&<p>재검토 조건 · {h.revisitCondition}</p>}<small>{h.ownerName} · {date(h.decidedAt)}</small></div>)}
        {page?.canDecide&&<Resolve item={d} busy={busy} save={save}/>}
      </article>)}</>}
    {tab==='비서 상태'&&<>
      <p>이 방의 최신 글 {page?.latestRoomSeq}번 기준입니다. 읽음 위치와 실제 최종 답변은 구분합니다. 일정·버전·기능은 신고 정보이며 작동을 보증하지 않습니다.</p>
      {(page?.items as Activity[])?.map(a=><article key={a.id} className="progress-item">
        <strong>{a.name}</strong><p>읽음 {a.readSeq?a.readSeq+'번 · ':''}{date(a.readAt)}</p>
        <p>마지막 접수 · {date(a.startedAt)}<br/>최종 답변 · {date(a.answeredAt)}</p>
        <small>{a.scheduleHint||'일정 미등록'} · {a.version||'버전 미등록'} · {date(a.reportedAt)}<br/>{a.features?.join(', ')||'기능 미신고'}</small>
      </article>)}</>}
    {(tab==='검색'||tab==='원글')&&(page?.items as Hit[])?.map(m=><article className="progress-item" key={m.id}>
      <strong>{m.author} · {types[m.category]}</strong><small>{date(m.createdAt)}</small>
      <div>{m.excerpt}</div><footer><button onClick={()=>jump(m.id)}>{m.roomSeq}번 글 열기 ↗</button></footer>
    </article>)}
    {tab==='전송함'?<>
      <p>이 방에서 이 브라우저가 전송을 확인하지 못한 글입니다. 복구 정보는 24시간 후 또는 로그아웃하면 삭제됩니다. 전송 완료된 글은 채팅에서 확인하세요.</p>
      {!posts.length&&<strong>미확인 전송이 없습니다.</strong>}
      {posts.map(p=><article key={p.payload.clientMsgId} className="progress-item"><strong>확인 필요 · {date(p.created)}</strong>
        <div>{p.payload.body.slice(0,180)}</div><small>첨부 {p.payload.attachments.length}개 · 복구 기한 {date(p.created+86400000)}</small>
        <footer><button onClick={()=>recover(p)}>게시 여부 확인</button></footer></article>)}
    </>:<>
      {!page&&!error&&<p>불러오는 중…</p>}{page&&!page.items.length&&<p>해당 항목이 없습니다.</p>}
      <div className="progress-filters">{!!before.length&&<button onClick={()=>{show(undefined);more(before.slice(0,-1))}}>이전</button>}
        {page?.before&&<button onClick={()=>{show(undefined);more([...before,page.before!])}}>다음</button>}</div>
    </>}
  </section>
}
