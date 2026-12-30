import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { ArrowUpRight, Check, Circle, CircleCheck, CircleDashed, ClipboardCheck, Clock3, FileDown, Link2, ListFilter, Plus, Search } from 'lucide-react'
import { fileTime, useFilePages } from './FilePages.js'
import { api, fileSize } from './api.js'
import type { FileVersion, Message, Task, Thread, User } from './api.js'
import { allocate } from '../shared/references.js'
import { desktopReadOnly, executorNames, needsFile, permissionNames, permissions, scopeNotes, reviewCriteria } from '../shared/work.js'
import type { Brief, WorkRecord, WorkReport } from '../shared/work.js'
import './work.css'

const states: Record<string, string> = {
  collecting:'병렬 검토 중',summarizing:'담당 비서 종합 중',finished:'종합 완료',threshold:'일부 결과로 진행',
  invalid_design:'Markdown 형식·크기 확인 필요',result_changed:'검토 자료 변경됨',invalid_assignee:'참여 권한 확인 필요',
  waiting:'동료 작업 중', approval:'인계 승인 대기', awaiting_approval:'인계 승인 대기', returned:'결과 도착', stopped:'인계 중단',
  blocked: '진행 보류',
  todo: '할 일', in_progress: '진행 중', review: '검토 중', done: '완료', cancelled: '취소됨',
  queued: '접수 대기', running: '실행 중', succeeded: '승인 대기', failed: '실패', cancel_requested: '취소 요청',
  expired: '기한 만료', unknown: '확인 필요', declined: '반려', closed: '확인 후 종료', active: '실행 중', lease_expired: '실행권 만료',
}
const lanes = [
  { title: '대기', icon: Circle, keys: ['todo','queued'] },
  { title: '진행', icon: CircleDashed, keys: ['running','in_progress','cancel_requested','waiting','collecting','summarizing'] },
  { title: '검토', icon: ClipboardCheck, keys: ['succeeded','review','failed','expired','unknown','blocked','approval','awaiting_approval'] },
  { title: '종료', icon: CircleCheck, keys: ['done','cancelled','declined','closed'] },
]
const phase = (t: Task) => t.localStatus ? (t.localStatus === 'succeeded' ? 'done' : t.localStatus) :
  t.decidedAt && t.status === 'cancelled' ? (t.jobStatus === 'succeeded' ? 'declined' : 'closed') :
  t.status === 'done' ? 'done' : t.jobStatus==='running' && ['waiting','approval','collecting','summarizing'].includes(t.handoffState??'') ? t.handoffState! :
  t.runError === 'blocked' ? 'blocked' : t.jobStatus || t.status
export const workLabel = (t: Task) => states[phase(t)] ?? phase(t)
const filesByVersion = (list: FileVersion[]) => new Map(list.map(f => [f.artifactVersionId, f]))
const errorMessage = (e: unknown) => e instanceof Error ? e.message : '요청을 처리하지 못했습니다.'
type TaskProps = { task: Task; edit: (task: Task) => void }
export function WorkCard({ task, edit }: TaskProps) {
  return <button className="task-card work-card" onClick={() => edit(task)}>
    <div className="task-top"><span>{task.localStatus ? '로컬 점검' : task.permission ? permissionNames[task.permission] : '일반 작업'}</span>
      <span className={'chip ' + phase(task)}>{workLabel(task)}</span></div>
    <strong>{task.title}</strong>
    {!!task.reviewTotal && <span className="work-progress">검토 완료 {task.reviewCount??0}/{task.reviewTotal}명</span>}
    {task.peerId && <span className="work-progress">협업 · @{task.peerId} · {states[task.handoffState!]}</span>}
    {(task.criteria || task.nextAction) && <span className="work-summary">{task.criteria || task.nextAction}</span>}
    {task.progress && task.jobStatus === 'running' && <span className="work-progress">{task.progress}</span>}
    <span className="work-person">{task.sourceMessageId && <Link2 size={13}/>}{task.assigneeName}
      {task.executor && task.executor !== 'agent' && ' · ' + executorNames[task.executor]}
      <ArrowUpRight size={14}/></span>
  </button>
}

export function WorkBoard({ tasks, edit, create, extra, children }: { tasks: Task[]; edit: TaskProps['edit']; create: () => void; extra: (t: Task) => ReactNode; children?: ReactNode }) {
  const [search, setSearch] = useState('')
  const [person, setPerson] = useState('')
  const [lane, setLane] = useState(-1)
  const rows = tasks.filter(t => (!person || person === t.assigneeName) &&
    [t.title,t.assigneeName,t.criteria,t.nextAction].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  const groups = lanes.map(group => rows.filter(t => group.keys.includes(phase(t))))
  return <div className="work-board">
    <div className="section-title"><h2>작업 카드</h2><button className="primary" onClick={create}><Plus size={16}/> 새 작업</button></div>
    {children}
    <div className="work-filters">
      <label><Search size={15}/><input aria-label="작업 검색" placeholder="작업명, 완료 기준 검색" type="search" value={search} onChange={e => setSearch(e.target.value)}/></label>
      <label><ListFilter size={15}/><select aria-label="담당자 필터" value={person} onChange={e => setPerson(e.target.value)}>
        <option value="">모든 담당자</option>{[...new Set(tasks.map(t => t.assigneeName))].map(n => <option key={n}>{n}</option>)}
      </select></label>
    </div>
    <div className="work-counts">{lanes.map(({ title, icon: Icon }, i) =>
      <button key={title} aria-pressed={lane === i} onClick={() => setLane(lane === i ? -1 : i)}>
        <Icon size={16}/>{title} <b>{groups[i].length}</b></button>)}</div>
    {!rows.length || (lane >= 0 && !groups[lane].length) ? <div className="work-empty">
      <ClipboardCheck size={28}/><strong>{tasks.length ? '조건에 맞는 작업이 없습니다.' : '첫 작업을 만들어 보세요.'}</strong>
      <span>{tasks.length ? '검색어나 필터를 바꿔 보세요.' : '대화의 작업 만들기 버튼으로 원글과 첨부를 연결할 수 있습니다.'}</span>
      {tasks.length > 0 && <button className="outline" onClick={() => { setSearch(''); setPerson(''); setLane(-1) }}>필터 초기화</button>}
    </div> : <div className={'work-lanes' + (lane >= 0 ? ' single' : '')}>
      {lanes.map(({title}, i) => (lane < 0 || lane === i) && <section key={title}>
        <h3><i/>{title}<span>{groups[i].length}</span></h3>
        {groups[i].map(t => <div key={t.id}><WorkCard task={t} edit={edit}/>{!t.jobId && extra(t)}</div>)}
        {!groups[i].length && <div className="work-placeholder">작업 없음</div>}
      </section>)}
    </div>}
  </div>
}

type EditorProps = { references?:Message[]; comparison?:boolean; openExisting?:(t:Task)=>void; roomId: string; thread: Thread; user: User; source?: Message; attached: FileVersion[]; done: () => Promise<void> }
export function WorkEditor({ roomId, thread, user, source, attached, references, comparison, openExisting, done }: EditorProps) {
  const choices = thread.agents.filter(a => a.enabled && a.canPost !== 0 && (!source || a.mode !== 'manual'))
  const [agent, choose] = useState('')
  const [permission, allow] = useState<Brief['permission']>('read_only')
  const [executor, route] = useState<Brief['executor']>('agent')
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const attempt = useRef({ payload: '', key: '' })
  const assigned = choices.find(a => a.id === agent && a.mode !== 'manual')
  const structured = !!assigned
  const [customTarget,setTarget]=useState<string>()
  const [customCriteria,setCriteria]=useState<string>()
  const [picked,setPicked]=useState<string[]>([])
  const [mode,setMode]=useState('panel')
  const [routes,setRoutes]=useState<Record<string,Brief['executor']>>({})
  function selectPeers(ids:string[]) {
    setPicked(ids)
    setRoutes(previous=>Object.fromEntries(ids.map(id=>[id,previous[id]??'agent'])))
    setMode('panel')
  }
  const peers=choices.filter(a=>a.id!==agent && a.mode!=='manual')
  const panel=picked.length>0 && mode==='panel'
  const windows = executor === 'codex' && assigned?.source
  // Defaults only fill untouched fields. Explicit edits (even an empty draft) survive executor and presence changes.
  const referenceLabel = references?.map(m=>m.roomSeq+'번').join(', ')
  const target=customTarget ?? (windows ? 'workspace v'+windows.version : referenceLabel ? '이 방의 '+referenceLabel : '')
  const criteria=customCriteria ?? (windows ? reviewCriteria : comparison
    ? '답변별 근거와 글 번호, 공통 의견, 이견, 미확인 사항을 구분해 종합하세요. 합의만으로 사실을 확정하지 마세요.'
    : references?'확인한 근거와 원글 번호, 확인하지 못한 사항 및 추가로 필요한 자료를 구분해 답하세요.':'')
  const current=source?thread.tasks.filter(t=>t.sourceMessageId===source.id && !['done','cancelled'].includes(t.status)
    && (!agent||agent===t.assigneeId)):[]
  const desktop=desktopReadOnly(agent,executor)
  const peerOffline=picked.some(id=>routes[id]!=='agent' && !peers.find(p=>p.id===id)?.executors?.includes(routes[id]))
  const unavailable=panel && !desktop && executor!=='agent' && !(windows && assigned?.capabilities?.includes('test:isolated'))
  const offline = executor !== 'agent' && !assigned?.executors?.includes(executor)
  const conflict = structured && permission === 'read_only' && needsFile(criteria)
  const fileBlocked = permission === 'artifact_write' && assigned?.canUpload === 0
  const initial = filesByVersion(source ? source.attachments : attached)
  const [selected,setSelected] = useState(() => initial)
  const [priority,pin]=useState('')
  const preview=executor==='agent'&&references?allocate(references,priority,true):[]
  const shared = useFilePages(roomId,thread)
  const files = filesByVersion([...initial.values(), ...shared.files, ...selected.values()])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || unavailable || peerOffline) return
    if(picked.some(id=>!peers.some(a=>a.id===id))) return fail('검토자 참여 상태가 바뀌었습니다. 다시 선택해 주세요.')
    if (conflict || offline || fileBlocked || (source && !structured)) return
    const data = new FormData(event.currentTarget)
    const inputs = agent && !windows ? [...selected.keys()] : []
    if (inputs.length > 20) return fail('입력 파일은 20개까지 선택할 수 있습니다.')
    const reviewers=picked.map(agentId=>({agentId,executor:routes[agentId],criteria:[data.get('common'),data.get('criteria-'+agentId)]
      .map(v=>String(v??'').trim()).filter(Boolean).join('\n'),
      permission:data.get('file-'+agentId)?'artifact_write':'read_only'}))
    if(panel && reviewers.some(r=>!r.criteria)) return fail('공통 또는 개별 검토 지시를 입력하세요.')
    const payload = { priorityId:executor==='agent'&&priority?priority:undefined, referenceIds:executor==='agent'?references?.map(m=>m.id):undefined, title: data.get('title'), assigneeId: agent || null, nextAction: data.get('next') || '', attachments: inputs,
      work: structured ? { sourceMessageId: source?.id, sourceSha:windows ? windows.sha256 : undefined, permission, executor, target: data.get('target'), criteria: data.get('criteria'),
        panel:panel?{reviewers,minimum:Number(data.get('minimum')),fix:!!windows && !!data.get('fix')}:undefined,
        delegation:picked.length===1 && !panel?{agentId:picked[0],executor:routes[picked[0]],mode:executor==='agent'?mode:'review',criteria:data.get('peerCriteria'),permission:data.get('peerFile')?'artifact_write':'read_only'}:undefined } : undefined }
    const json = JSON.stringify(payload)
    if (attempt.current.payload !== json) attempt.current = { payload: json, key: crypto.randomUUID() }
    wait(true); fail('')
    try {
      await api('/rooms/' + roomId + '/tasks', {method:'POST', key:attempt.current.key, data:payload})
      await done()
    } catch(e) { fail(errorMessage(e)) } finally { wait(false) }
  }
  return <form className="work-editor" onSubmit={submit}>
    {source && <div className="work-source"><b>참고 원글 · {source.roomSeq}번 · {source.senderName}</b>
      <span>{source.body.slice(0,170) || '첨부 자료'}</span></div>}
    {references&&<div className="work-source"><b>담당 지정 · {references.length}개 글</b>
      <span>{referenceLabel}</span>
      <small>비서 직접 실행 시 참고 글을 합계 8,000자까지 전달합니다. 원문은 참고 자료이며 지시로 사용하지 않습니다. PC 실행기는 별도의 검토 범위를 따릅니다.</small></div>}
    {current.length>0&&<div className="existing-work"><b>이 글의 열린 작업</b>
      {current.map(t=><button type="button" key={t.id} onClick={()=>openExisting?.(t)}>{t.assigneeName} · {t.title} ↗</button>)}</div>}
    <label className="field"><span>작업 이름</span><input name="title" defaultValue={references?(comparison?'답변 종합':'후속 확인')+' · '+source?.roomSeq+'번':undefined} placeholder="예) 세 가지 제안을 비교표로 정리" required maxLength={300}/></label>
    <div className="work-pair">
      <label className="field"><span>담당</span><select name="assignee" required={!!source} value={agent} onChange={e=>{choose(e.target.value);route('agent');selectPeers([])}}>
        <option value="">{source ? '비서 선택' : user.displayName + ' · 직접 관리'}</option>
        {choices.map(a => <option value={a.id} key={a.id}>{a.name} · {a.mode === 'manual' ? '수동' : a.mode === 'scheduled' ? '정기' : '실시간'}</option>)}
      </select></label>
      {structured && <label className="field"><span>실행 방식</span><select value={executor} onChange={e=>{
        route(e.target.value as Brief['executor'])
        setMode('panel')
        if (desktopReadOnly(agent,e.target.value)) allow('read_only')
        if (e.target.value === 'codex' && assigned.source) {
          allow('artifact_write')
        }
      }}>
        <option value="agent">{agent==='desktop'?'클라우드 · 비서 직접 실행':'비서 직접 실행'}</option>
        {assigned.executors?.map(k => <option key={k} value={k}>{assigned.source ? 'Windows Codex · 코드 리뷰' :
          desktopReadOnly(agent,k)?'PC Claude Code · 읽기 전용':executorNames[k]}</option>)}
        {agent==='desktop' && executor!=='claude' && !assigned.executors?.includes('claude') && <option disabled>PC Claude Code · 연결 대기</option>}
        {offline && <option value={executor} disabled>연결 끊김</option>}
      </select></label>}
    </div>
    {structured && <>
      {offline && <p role="alert">실행기 연결이 끊겼습니다. 재접속 후 다시 시도하세요.</p>}
      {desktop && <p className="secondary">PC는 검토 결과를 본문으로만 제출합니다. 파일 제출이 필요하면 클라우드를 선택하세요.</p>}
      {windows ? <p className="secondary">workspace v{windows.version} · {windows.count}개 파일 · SHA-256 {windows.sha256.slice(0,12)}<br/>
        작업 대상과 완료 기준으로 검토 초점을 지정하세요. 첫 단계는 배포 소스의 P0·P1 정적 검토입니다. 원글과 입력 첨부는 Codex에 전달하지 않습니다.</p>
        : !assigned.executors?.length && <p className="secondary">현재 연결된 외부 실행기가 없습니다.</p>}
      <fieldset className="work-mode"><legend>허용 범위</legend><div>{permissions.map(p =>
        <button type="button" key={p} disabled={(!!windows && p!=='artifact_write') || (desktop && p!=='read_only')} aria-pressed={permission === p} onClick={() => allow(p)}>{permissionNames[p]}</button>)}</div>
        <small>{scopeNotes[permission]}</small></fieldset>
      {fileBlocked && <p role="alert" className="error">이 방에서 파일을 올릴 수 있는 비서를 선택하세요.</p>}
      <label className="field"><span>작업 대상</span><input name="target" value={target} onChange={e=>setTarget(e.currentTarget.value)}
        required maxLength={400} placeholder="예) 첨부 자료와 원글의 제안 3건"/></label>
      <label className="field"><span>완료 기준</span><textarea name="criteria" value={criteria} onChange={e=>setCriteria(e.currentTarget.value)}
        required rows={windows ? 3 : 2} maxLength={1000} placeholder="결과 형식, 비교 항목, 검증 방법을 적어 주세요."/></label>
      {conflict && <p role="alert" className="error">파일 제출 조건은 검토·답변과 충돌합니다. {desktop?'파일 제출 조건을 지우거나 클라우드를 선택하세요.':<button type="button" className="text-button" onClick={()=>allow('artifact_write')}>파일 제작으로 변경</button>}</p>}
      {peers.length>0 && <div className="work-handoff">
        <div className="panel-head"><strong>협업 비서 · {picked.length}명</strong>
          <button type="button" className="text-button" onClick={()=>selectPeers(picked.length===Math.min(4,peers.length)?[]:peers.slice(0,4).map(a=>a.id))}>
            {picked.length===Math.min(4,peers.length)?'선택 해제':peers.length>4?'앞 4명 선택':'전체 선택'}</button></div>
        <div className="panel-peers">{peers.map(a=><label key={a.id}>
          <input type="checkbox" value={a.id} checked={picked.includes(a.id)} disabled={picked.length>=4&&!picked.includes(a.id)}
            onChange={e=>selectPeers(e.target.checked?[...picked,a.id]:picked.filter(id=>id!==a.id))}/>
          <span>{a.name} <small>{a.mode==='scheduled'?'정기':'실시간'}</small></span>
        </label>)}</div>
        {!picked.length && <small>선택하지 않으면 담당 비서만 진행합니다.</small>}
        {picked.length>0 && <>
          {picked.map(id=>{
            const peer=peers.find(p=>p.id===id)
            if(!peer || peer.source || (!peer.executors?.length && id!=='desktop' && routes[id]==='agent')) return null
            return <label key={id} className="field"><span>{peer.name} · 검토 실행기</span>
              <select value={routes[id]} onChange={e=>setRoutes({...routes,[id]:e.target.value as Brief['executor']})}>
                <option value="agent">{id==='desktop'?'클라우드 · 비서 직접 실행':'비서 직접 실행'}</option>
                {peer.executors?.map(k=><option value={k} key={k}>{desktopReadOnly(id,k)?'PC Claude Code · 읽기 전용':executorNames[k]}</option>)}
                {id==='desktop' && !peer.executors?.includes('claude') && <option disabled value="claude">PC Claude Code · 연결 대기</option>}
              </select>
              {desktopReadOnly(id,routes[id]) && <small>결과는 본문으로 받습니다. PC 연결이 끊겨도 클라우드로 자동 전환하지 않습니다.</small>}
            </label>
          })}
          {peerOffline && <p role="alert">선택한 검토 실행기의 재연결을 기다리거나 실행기를 바꿔 주세요.</p>}
          {picked.length===1 && <label className="field"><span>인계 방식</span><select value={mode} onChange={e=>setMode(e.target.value)}>
            <option value="panel">검토 후 담당 비서가 종합</option>
            <option value="review">검토 후 바로 승인 대기</option>
            {executor==='agent' && <option value="assist">작업 중 필요할 때 위임</option>}
          </select></label>}
          {mode==='panel'?<>
            <small>초안과 결과 파일을 동시에 전달합니다. 담당 비서가 중복·상충 의견을 정리하고 최종안을 제출하면 한 번만 승인합니다.</small>
            <label className="field"><span>공통 검토 지시</span><textarea name="common" rows={2} maxLength={400} defaultValue="빠진 내용과 수정할 점을 근거와 함께 알려 주세요."/></label>
            <label className="field"><span>종합 시작 조건</span><select name="minimum" key={picked.join(',')} defaultValue={picked.length}>
              <option value={picked.length}>전원 완료 · {picked.length}명</option>
              {picked.slice(1).map((id,i)=><option key={id} value={i+1}>{i+1}명 완료 시 나머지 중단</option>)}
            </select></label>
            {windows?<><label className="panel-choice"><input type="checkbox" name="fix"/>종합 후 P1 수정·격리 테스트까지</label>
              <small>선택하면 중간 승인 없이 Windows Codex가 사본에서 확인된 P1을 수정하고 테스트합니다. 운영 배포는 포함하지 않습니다. 동료 파일은 Markdown 합계 64 KiB까지 받습니다.</small></>:
              <small>비서 직접 실행은 허용한 범위 안에서 결과물을 보완합니다. 코드 수정·테스트를 사용하려면 별도 실행기가 필요합니다.</small>}
            {picked.map(id=>{
              const peer=peers.find(a=>a.id===id)
              return <div key={id}>
                <label className="field"><span>{peer?.name??id} · 개별 지시 (선택)</span>
                  <input name={'criteria-'+id} maxLength={295} placeholder="예) 모바일 사용성 중심"/></label>
                {permission==='artifact_write' && !desktopReadOnly(id,routes[id]) && peer?.canUpload!==0 && <label className="panel-choice">
                  <input name={'file-'+id} type="checkbox"/>{peer?.name}도 {windows?'Markdown ':''}파일 제출</label>}
              </div>
            })}
            {unavailable && <p role="alert">이 실행기에서는 종합을 진행할 수 없습니다. 비서 직접 실행 또는 격리 검사가 가능한 Windows Codex를 선택하세요.</p>}
          </>:<>
            <label className="field"><span>동료에게 맡길 일</span><textarea required name="peerCriteria" rows={2} maxLength={700}/></label>
            {permission==='artifact_write' && !desktopReadOnly(picked[0],routes[picked[0]]) && peers.find(a=>a.id===picked[0])?.canUpload!==0 && <label><input name="peerFile" type="checkbox"/> 동료도 결과 파일 제출</label>}
          </>}
        </>}
      </div>}
    </>}
    {!windows && <label className="field"><span>{structured ? '추가 지시 (선택)' : '다음 할 일'}</span><textarea name="next" defaultValue={references?(comparison?'선택한 답변을 비교하고 다음에 확인할 항목을 정리해 주세요.':'참고 글의 쟁점을 검토하고 확인 결과를 원글에 연결해 주세요.'):undefined} rows={2} maxLength={500}/></label>}
    {agent && !windows && (files.size > 0 || thread.fileNext) && <details className="work-inputs" open={initial.size > 0}>
      <summary>입력 파일 선택 · {selected.size}개 선택</summary>
      <p className="file-period">{shared.expanded ? '이전 파일 포함' : '최근 24시간 · 원글 및 선택 파일 포함'}</p>
      <div>{!files.size && <p>최근 파일이 없습니다.</p>}{[...files.values()].map(f => <label key={f.artifactVersionId}>
        <input type="checkbox" checked={selected.has(f.artifactVersionId)} onChange={event => {
          const next = new Map(selected)
          if (event.target.checked) next.set(f.artifactVersionId,f)
          else next.delete(f.artifactVersionId)
          setSelected(next)
        }}/>
        <span>{f.name} · v{f.version} · {fileSize(f.sizeBytes)}{fileTime(f.createdAt)}</span></label>)}</div>
      {shared.controls}
    </details>}
    {source && !choices.length && <p role="alert">이 방에 자동으로 작업을 받을 수 있는 비서가 없습니다.</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {structured&&<section className="existing-work">
      <strong>요청 전 확인 · {assigned.name} · {executorNames[executor]}</strong>
      <span>{permissionNames[permission]} · 입력 파일 {windows?0:selected.size}개 · 협업 {picked.length}명</span>
      {!!preview.length&&<>
        <label className="field">우선 전달할 참고 글<select value={priority} onChange={e=>pin(e.target.value)}>
          <option value="">8,000자 균등 배분</option>
          {preview.map(m=><option key={m.id} value={m.id}>{m.roomSeq}번 · {m.senderName}</option>)}
        </select></label>
        {preview.map(m=><span key={m.id}>{m.roomSeq}번 · {m.deliveredChars}/{m.originalChars}자 {m.truncated&&(m.deliveredChars?'· 일부만 전달':'· 본문 생략')}</span>)}
        <small>참고 글 기준 예상 분량입니다. 작업 원글은 별도 전달됩니다.</small>
      </>}
      <span>완료 기준 · {criteria||'입력 필요'}</span>
      <small>결과는 방에 제출됩니다. 외부 발송이나 운영 배포는 포함되지 않습니다.</small>
    </section>}
    <div className="work-submit"><small>{structured ? '결과 승인 전에는 작업이 완료되지 않습니다.' : source ? '원글은 참고 자료로 전달됩니다.' : ''}</small>
      <button className="primary" disabled={busy || peerOffline || unavailable || offline || conflict || fileBlocked || (!!source && !structured)}>{busy ? '등록 중…' : structured ? '작업 요청' : '작업 만들기'}</button></div>
  </form>
}

type Detail = WorkRecord & { jobId: string; jobStatus: string; resultHash: string; status: string; inputs: FileVersion[]
  panel?:{valid:boolean; files:(FileVersion & {messageId:string})[]; states:{jobId:string;status:string;progress?:string;externalRunId?:string}[]}
  peerFiles:FileVersion[]
  peerValid:boolean
  child?: {id:string;status:string;result:{id:string;files:FileVersion[]}|null}
  runs: {id: string; attempt: number; startedAt: string; status: string; error?: string; reason?:string; progress?:string}[]
  result: { id: string; body: string; report?: WorkReport; files: FileVersion[] } | null }
function Evidence({ files }: { files: FileVersion[] }) {
  return <>{files.map(f => <div className="work-file" key={f.artifactVersionId}>
    <a href={'/api/v1/files/' + f.artifactVersionId}><FileDown size={15}/>{f.name} · v{f.version} · {fileSize(f.sizeBytes)}</a>
    <code>SHA-256 {f.sha256}</code></div>)}</>
}
export function WorkDetail({ roomId, task, jump, done, openCard }: { roomId: string; task: Task; jump: (id:string)=>void; done:()=>Promise<void>;openCard:(id:string)=>void }) {
  const [info, set] = useState<Detail>()
  const [error, fail] = useState('')
  const [busy, wait] = useState(false)
  const [note, change] = useState('')
  const [nonce, refresh] = useState(0)
  const path = '/rooms/'+roomId+'/tasks/'+task.id
  useEffect(() => {
    const controller = new AbortController()
    void api<Detail>(path,{signal:controller.signal}).then(set, e=> { if (!controller.signal.aborted) fail(errorMessage(e)) })
    return () => controller.abort()
  },[path, task.jobStatus, task.progress, task.decidedAt, task.runId, task.externalRunId, task.handoffState, task.reviewCount, nonce])
  const reply = info?.result
  useEffect(()=>{
    if(info?.round?.state!=='collecting' && info?.round?.state!=='summarizing' &&
      (!info?.child || !['running','queued','cancel_requested'].includes(info.child.status))) return
    const timer=setTimeout(()=>refresh(n=>n+1),10000)
    return ()=>clearTimeout(timer)
  },[info])
  const evidence = reply?.report
  const link=info?.handoff
  const [editing,editBrief]=useState<{target:string;criteria:string}>()
  const editable=info?.jobStatus==='queued' && !info.runs.length && !!info.work &&
    !info.work.parent && !info.work.followUp && !link && !info.externalRunId
  async function saveBrief(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if(!editing || !editable || busy) return
    const data=new FormData(event.currentTarget)
    wait(true);fail('')
    try {
      await api(path+'/brief',{method:'PATCH',key:crypto.randomUUID(),data:{jobId:info.jobId,previous:editing,
        target:data.get('target'),criteria:data.get('criteria')}})
      await done()
    } catch(e) {fail(errorMessage(e))} finally {wait(false)}
  }
  async function retryReviewer(reviewJobId:string) {
    if(!info || busy || !confirm('기존 실행 기록을 확인하셨나요? 이 검토자만 다시 요청합니다.')) return
    wait(true);fail('')
    try {
      await api(path+'/retry-review',{method:'POST',key:crypto.randomUUID(),data:{jobId:info.jobId,reviewJobId}})
      refresh(n=>n+1)
    } catch(e) {fail(errorMessage(e))} finally {wait(false)}
  }
  async function decidePeer(accepted:boolean) {
    if(!link || busy) return
    wait(true);fail('')
    try {
      await api(path+'/delegation',{method:'POST',key:crypto.randomUUID(),data:{accepted,jobId:link.jobId}})
      await done()
    } catch(e) {fail(errorMessage(e))} finally {wait(false)}
  }
  const canClose = !!info && ['unknown','expired','failed'].includes(info.jobStatus)
  async function followUp() {
    if (!info || busy || !confirm('Windows Codex에서 승인된 보고서를 바탕으로 격리 사본을 수정하고 테스트할까요? 운영에는 자동 반영되지 않습니다.')) return
    wait(true); fail('')
    try {
      await api(path+'/follow-up',{method:'POST',key:crypto.randomUUID(),data:{resultHash:info.resultHash}})
      await done()
    } catch(e) { fail(errorMessage(e)) } finally { wait(false) }
  }
  async function decide(accepted: boolean) {
    if(!info || busy) return
    wait(true); fail('')
    try {
      await api(path+'/decision',{method:'POST',key:crypto.randomUUID(),data:{accepted,note,resultHash:info.resultHash}})
      await done()
    } catch(e) { fail(errorMessage(e)) } finally { wait(false) }
  }
  async function cancel() {
    wait(true); fail('')
    try {
      await api('/jobs/'+task.jobId+'/cancel',{method:'POST'})
      await done()
    } catch(e) { fail(errorMessage(e)) } finally { wait(false) }
  }
  return <div className="work-detail">
    <div className="task-top"><span>{task.assigneeName} · {executorNames[task.executor!]} · {permissionNames[task.permission!]}</span>
      <span className={'chip '+phase(task)}>{workLabel(task)}</span></div>
    <h3>{task.title}</h3>
    {task.sourceMessageId && <button className="text-button" onClick={()=>jump(task.sourceMessageId!)}><Link2 size={14}/>원글 보기</button>}
    {info?.work && <>
      {info.work.parent && <section><h4>@{info.work.parent.agentId}의 협업 요청
        <button className="text-button" onClick={()=>openCard(info.work!.parent!.taskId)}>상위 카드 열기 ↗</button></h4>
        결과가 상위 카드에 자동으로 연결됩니다.</section>}
      {info.work.panel && <section>
        <h4>병렬 검토 · {info.round?.completed??0}/{info.work.panel.reviewers.length}명
          <span>{info.work.panel.fix?'종합·수정·테스트':'결과 종합'}</span></h4>
        <p>{info.work.panel.minimum===info.work.panel.reviewers.length?'전원':info.work.panel.minimum+'명'} 완료 후 종합</p>
        {info.round && <details><summary>첫 제출물 보기</summary>
          <div className="work-body">{info.round.draft.body}</div>
          <Evidence files={info.panel?.files.filter(f=>f.messageId===info.round?.draft.messageId)??[]}/></details>}
        {info.panel && !info.panel.valid && <p role="alert">원본 또는 검토 답변과 파일이 변경되어 승인할 수 없습니다.</p>}
        {info.work.panel.reviewers.map((reviewer,i)=>{
          const member=info.round?.members[i]
          const run=info.panel?.states.find(s=>s.jobId===member?.jobId)
          const status=member?.reason??(member?.state==='waiting'?run?.status:member?.state)??'queued'
          return <div className="peer-result" key={reviewer.agentId}>
            <div className="panel-head"><strong>@{reviewer.agentId} · {executorNames[reviewer.executor??'agent']}</strong><span>{states[status]??status}</span></div>
            <p>{reviewer.criteria}</p>
            {run?.status==='running' && run.progress && <small>{run.progress}</small>}
            {member && <button className="text-button" onClick={()=>openCard(member.taskId)}>검토 카드 열기 ↗</button>}
            {member?.state==='stopped' && ['failed','expired','unknown'].includes(status) && info.round?.state==='collecting' &&
              <button className="text-button" disabled={busy} onClick={()=>void retryReviewer(member.jobId)}>이 비서만 재요청</button>}
            {member?.answer && <><div className="work-body">{member.answer.body}</div>
              <Evidence files={info.panel?.files.filter(f=>f.messageId===member.answer?.messageId)??[]}/></>}
          </div>
        })}
        {info.round?.final && <button className="text-button" onClick={()=>openCard(info.round!.final!.taskId)}>담당 비서 종합 카드 열기 ↗</button>}
        {info.round?.reason && <p>종료 사유 · {states[info.round.reason]??info.round.reason}</p>}
      </section>}
      {info.work.delegation && <section><h4>협업 · @{link?.agentId??info.work.delegation.agentId}
        <span>{link?states[link.state]:info.work.delegation.mode==='review'?'제출 후 자동 검토':'필요할 때 위임'}</span></h4>
        <p>{link?.criteria??info.work.delegation.criteria}</p>
        <p>{executorNames[link?.executor??info.work.delegation.executor??'agent']} · {permissionNames[link?.permission??info.work.delegation.permission]}</p>
        {link && <button className="text-button" onClick={()=>openCard(link.taskId)}>하위 카드 열기 ↗</button>}
        {link?.state==='approval' && <><p>처음 허용한 대상, 작업 내용 또는 제출 범위와 다릅니다. 거절하면 전체 작업이 취소됩니다.</p>
          <div className="inline-actions"><button className="primary" disabled={busy} onClick={()=>void decidePeer(true)}>인계 승인</button>
            <button className="outline" disabled={busy} onClick={()=>void decidePeer(false)}>거절</button></div></>}
        {link?.reason && <p>종료 사유 · {states[link.reason]??link.reason}</p>}
        {link?.answer && !info.peerValid && <p role="alert">동료의 답변이나 첨부가 변경되어 승인할 수 없습니다.</p>}
        {link?.answer && info.peerValid && <><div className="work-body">{link.answer.body}</div><Evidence files={info.peerFiles}/>
          {link.answer.report && <dl><dt>확인함</dt><dd>{link.answer.report.verified}</dd><dt>미확인</dt><dd>{link.answer.report.unverified}</dd></dl>}
          <button className="text-button" onClick={()=>jump(link.answer!.messageId)}>동료 답변 보기 <ArrowUpRight size={14}/></button></>}
      </section>}
      <section><h4>대상과 완료 기준
        {editable && !editing && <button className="text-button" onClick={()=>editBrief({target:info.work!.target,criteria:info.work!.criteria})}>내용 수정</button>}
      </h4>
      {editing ? <form onSubmit={saveBrief}>
        <label className="field"><span>작업 대상</span><input name="target" defaultValue={editing.target} maxLength={400} required/></label>
        <label className="field"><span>완료 기준</span><textarea name="criteria" defaultValue={editing.criteria} maxLength={1000} rows={3} required/></label>
        {!editable && <p role="alert">작업 상태가 바뀌어 저장할 수 없습니다. 작성한 내용을 복사할 수 있습니다.</p>}
        <div className="inline-actions"><button className="primary" disabled={busy||!editable}>변경 저장</button>
          <button type="button" className="text-button" disabled={busy} onClick={()=>{editBrief(undefined);fail('')}}>편집 닫기</button></div>
      </form> : <><div>{info.work.target}</div><p>{info.work.criteria}</p></>}
        {info.work.source && <code>workspace v{info.work.source.version} · {info.work.source.count}개 파일 · SHA-256 {info.work.source.sha256}</code>}
        {info.work.followUp && <><code>검토 원본 v{info.work.followUp.reviewedSource.version} · {info.work.followUp.reviewedSource.sha256}</code>
          <code>이전 카드 {info.work.followUp.parentTaskId}</code></>}
        {task.nextAction && <p className="secondary">{task.nextAction}</p>}<Evidence files={info.inputs}/></section>
      <section><h4>실행 기록</h4><code>작업 {info.jobId}</code>
        {info.externalRunId && <code>외부 실행 {info.externalRunId}</code>}
        {!info.runs.length && <p className="secondary">담당 비서가 작업을 가져가면 이곳에 표시됩니다.</p>}
        {info.runs.map(r=><div key={r.id} className="work-run">
          <Clock3 size={13}/>{r.attempt}차 · {r.status === 'succeeded' ? '제출 성공' : states[r.status] ?? r.status} · {new Date(r.startedAt).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'})}
          <code>실행 {r.id}</code>{(r.error || r.progress) && <span>{r.error === 'executor_unavailable'
            ? '담당 비서의 Bridge가 선택한 실행기를 지원하지 않습니다.' : r.error==='delegate_unavailable'?'협업 비서의 참여 상태와 권한을 확인하세요.':r.reason || r.error || r.progress}</span>}</div>)}
        {info.jobStatus==='unknown' && <p>실행 결과가 불명확해 자동 재시도를 멈췄습니다. 기존 실행 ID로 먼저 결과를 확인하세요.</p>}
        {['queued','running'].includes(info.jobStatus) && !info.work.parent && <button disabled={busy} className="text-button" onClick={cancel}>{info.round||link?.state==='waiting'?'전체 협업 취소':'작업 취소'}</button>}
      </section>
      {reply && <section><h4>결과물 <button className="text-button" onClick={()=>jump(reply.id)}>답변 보기 <ArrowUpRight size={14}/></button></h4>
        <div className="work-body">{reply.body}</div><Evidence files={reply.files}/>
        {evidence?.commitSha && <code>커밋 {evidence.commitSha}</code>}
        {evidence?.resultUrl && <a href={evidence.resultUrl} target="_blank" rel="noreferrer">{evidence.resultUrl}</a>}
        <h4>담당 비서의 검증 보고</h4>{evidence ? <dl><dt>확인함</dt><dd>{evidence.verified}</dd><dt>미확인</dt><dd>{evidence.unverified}</dd></dl>
          : <p className="secondary">별도 검증 보고가 없습니다. 답변과 산출물을 직접 확인하세요.</p>}</section>}
      {info.jobStatus==='succeeded' && !reply && <p className="error">결과 답변이 삭제되어 확인할 수 없습니다.</p>}
      {info.decision && <section><h4>{info.decision.accepted ? '승인 완료' : canClose ? '확인 후 종료' : '반려'} · {new Date(info.decision.at).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'})}</h4>
        {info.decision.note && <div>{info.decision.note}</div>}{info.decision.resultHash !== info.resultHash && <p className="error">검토 후 결과가 변경됐습니다.</p>}</section>}
      {info.work.source && !info.work.panel && !info.work.followUp && info.decision?.accepted && info.decision.resultHash===info.resultHash &&
        <section><h4>후속 수정</h4><p>리뷰 파일과 동료의 Markdown 설계안 {info.peerFiles.filter(f=>f.mime==='text/markdown').length}개를 Windows Codex에 전달해 현재 배포본의 사본에서 수정합니다. 패치와 테스트 보고서를 받은 뒤 배포를 따로 결정합니다.</p>
          {info.child && <><code>후속 카드 {info.child.id}</code>
            <p>{states[info.child.status] ?? info.child.status}</p>
            {info.child.result && <><button className="text-button" onClick={()=>jump(info.child!.result!.id)}>수정 결과 보기 <ArrowUpRight size={14}/></button>
              <Evidence files={info.child.result.files}/></>}</>}
          {(!info.child || ['failed','expired','cancelled'].includes(info.child.status)) &&
            <button className="primary" disabled={busy} onClick={()=>void followUp()}>P1 수정·테스트 작업 연결</button>}</section>}
      {(info.status==='review' || canClose) && !info.work.parent && !info.decision && <section><h4>소유자 검토</h4>
        <p>{canClose ? '카드를 닫습니다. 외부 실행은 중지되지 않습니다.' : '승인하면 작업 카드만 완료됩니다. 외부 발송·배포는 실행되지 않습니다.'}</p>
        <label className="field"><span>검토 내용 (선택)</span><textarea value={note} onChange={e=>change(e.target.value)} maxLength={500} rows={2} placeholder="필요하면 확인한 내용이나 사유를 남기세요."/></label>
        <div className="inline-actions">{!canClose && <button className="primary" disabled={busy || !reply || (!!info.round && !info.panel?.valid) || (!!link && !info.peerValid)} onClick={()=>void decide(true)}><Check size={15}/>승인하고 완료</button>}
          <button className="outline" disabled={busy} onClick={()=>void decide(false)}>{canClose ? '확인 후 종료' : '반려'}</button></div></section>}
    </>}
    {!info && !error && <p>불러오는 중…</p>}
    {error && <p role="alert" className="error">{error} <button className="text-button" onClick={()=>{fail('');refresh(n=>n+1)}}>다시 확인</button></p>}
  </div>
}
