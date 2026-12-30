import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, FolderLock, Link2Off, RefreshCw } from 'lucide-react'
import { api, ApiError } from './api.js'
import type { Message, Room } from './api.js'
import './local-room.css'

type Link = { linkId: string; deviceId: string; folderId: string; alias: string; online: boolean }
type Registration = Omit<Link, 'online'> & { roomId: string; tokenHash: string }
const status = { queued:'접수 대기', running:'실행 중', succeeded:'완료', blocked:'진행 보류', cancelled:'취소됨' }
const reasons = { changed:'파일이 변경되었습니다.', unsafe:'허용 범위를 확인해 주세요.', unavailable:'파일을 읽을 수 없습니다.' }
type Check = {
  taskId: string; title: string; status: keyof typeof status; alias: string; createdAt: string; sourceMessageId: string | null
  result: null | { status:'ok'; files:number; bytes:number; lines:number; sha256:string; conflicts:number; todoLines:number }
    | { status:'blocked'; reason:keyof typeof reasons }
}
type Snapshot = { canManage: boolean; link: Link | null; tasks: Check[] }
type Action = { kind:'connect'; data:Registration } | { kind:'disconnect'; data:{linkId:string} }
  | { kind:'check'; data:{linkId:string; title:string; sourceMessageId?:string} }
type Controls = { busy:boolean; submit:(action:Action) => Promise<boolean> }
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

function registration(text:string, roomId:string): Registration {
  const invalid = Error('실행기에 표시된 연결 정보 JSON만 붙여 넣어 주세요.')
  let value
  try { value = JSON.parse(text) } catch { throw invalid }
  // Never forward the raw clipboard or allow extra fields such as a token or path.
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 6) throw invalid
  const { linkId, deviceId, folderId, alias, tokenHash } = value
  if (![value.roomId, linkId, deviceId, folderId].every(id => typeof id === 'string' && uuid.test(id)) ||
    typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash) ||
    typeof alias !== 'string' || !alias.trim() || !/^[가-힣a-zA-Z0-9 _.-]{1,40}$/.test(alias)) throw invalid
  if (value.roomId !== roomId) throw Error('다른 방의 연결 정보입니다. 이 방의 ID로 실행기를 다시 시작해 주세요.')
  return { roomId, linkId, deviceId, folderId, alias, tokenHash }
}

function Connect({ room, busy, submit }: Controls & {room:Room}) {
  const [candidate, setCandidate] = useState<Registration>()
  const [error, setError] = useState('')
  if (candidate) return <div className="local-stack">
    <p><strong>{room.title}</strong> 방에 <strong>{candidate.alias}</strong> 폴더를 연결합니다. PC 화면의 식별자와 대조해 주세요.</p>
    <div className="local-code">기기 {candidate.deviceId}<br/>폴더 {candidate.folderId}</div>
    <div className="local-row">
      <button className="primary" disabled={busy} onClick={() => void submit({kind:'connect', data:candidate})}>이 방에 연결</button>
      <button className="outline" disabled={busy} onClick={() => setCandidate(undefined)}>취소</button>
    </div>
  </div>
  return <form className="local-stack" onSubmit={event => {
    event.preventDefault()
    const form = event.currentTarget
    try {
      setCandidate(registration(String(new FormData(form).get('registration')), room.id))
      setError('')
    } catch (e) { setError((e as Error).message) }
    form.reset()
  }}>
    <p>연결할 PC의 작업실 프로젝트에서 아래 명령의 별칭과 경로를 바꿔 실행하세요. 점검 중에는 실행기를 켜 두세요.</p>
    <code className="local-code">npm run local:reader -- --url {location.origin} --room {room.id} --alias "별칭" --root "절대경로" --file "상대경로"</code>
    <p className="secondary">텍스트 파일을 하나씩 지정하세요. 여러 파일은 --file 옵션을 반복해 최대 32개까지 선택할 수 있습니다.</p>
    <label className="field">연결 정보 JSON
      <textarea name="registration" required spellCheck={false} autoComplete="off" maxLength={2048} rows={3}
        placeholder="실행기에서 복사한 JSON만 입력하세요. 비밀 토큰이나 경로는 입력하지 마세요."/>
    </label>
    {error && <p role="alert" className="error">{error}</p>}
    <div><button className="outline" disabled={busy}>연결 정보 확인</button></div>
  </form>
}

function Connected({ link, pending, messages, busy, submit }: Controls & {link:Link; pending:boolean; messages:Message[]}) {
  const [disconnect, setDisconnect] = useState(false)
  const [source, setSource] = useState('')
  const [title, setTitle] = useState('')
  const recent = messages.filter(m => !m.deletedAt && m.senderType !== 'system').slice(-30).reverse()
  const outdated = source !== '' && !recent.some(m => m.id === source)
  const ready = link.online && !busy && !pending && title.trim() && !outdated
  const { linkId } = link
  return <div className="local-stack">
    <div className="local-row">
      <strong>{link.alias}</strong>
      <span className="secondary">기기 {link.deviceId.slice(0,8)} · 폴더 {link.folderId.slice(0,8)}</span>
      {!disconnect && <button className="outline" disabled={busy} onClick={() => setDisconnect(true)}><Link2Off size={14}/>연결 해제</button>}
    </div>
    {disconnect ? <>
      <p>이 방의 폴더 연결을 해제할까요? 대기·진행 중인 점검은 취소되고 이전 결과는 남습니다.</p>
      <div className="local-row">
        <button className="outline" disabled={busy} onClick={() => void submit({kind:'disconnect',data:{linkId}})}>해제 확인</button>
        <button className="outline" disabled={busy} onClick={() => setDisconnect(false)}>취소</button>
      </div>
    </> : <form className="local-stack" onSubmit={async event => {
      event.preventDefault()
      if (!ready) return
      if (await submit({kind:'check', data:{linkId, title:title.trim(), ...(source && { sourceMessageId:source })}})) {
        setTitle(''); setSource('')
      }
    }}>
      <div className="local-fields">
        <label className="field">점검 이름<input required maxLength={100} disabled={busy} value={title}
          placeholder="예) 배포 전 문서 점검" onChange={event => setTitle(event.target.value)}/></label>
        <label className="field">연결할 원글<select disabled={busy} value={source} onChange={event => setSource(event.target.value)}>
          <option value="">원글 없이 점검</option>
          {outdated && <option value={source} disabled>원글을 다시 선택하세요</option>}
          {recent.map(m => <option key={m.id} value={m.id}>#{m.roomSeq} {m.senderName} · {m.body.slice(0,50) || '첨부 파일'}</option>)}
        </select></label>
      </div>
      <div className="local-row">
        <button className="primary" disabled={!ready}>점검 카드 만들기</button>
        <span className="secondary">{!link.online ? '실행기 응답을 기다립니다. PC에서 실행기를 다시 시작했다면 연결을 해제하고 새 JSON을 등록하세요.' :
          pending ? '현재 점검이 끝나면 새 카드를 만들 수 있습니다.' : '원글은 이력에만 연결되며 명령으로 실행되지 않습니다.'}</span>
      </div>
    </form>}
  </div>
}

type Props = { room: Room; messages: Message[]; target?: {taskId:string}; refreshBoard:()=>void; openSource:(id:string)=>void }
export function LocalRoom({ room, messages, target, refreshBoard, openSource }: Props) {
  const path = '/rooms/' + room.id + '/local-link'
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [readError, setReadError] = useState('')
  const [feedback, setFeedback] = useState<{error:boolean; text:string}>()
  const read = useRef<AbortController | null>(null)
  const write = useRef<AbortController | null>(null)
  const attempt = useRef({body:'',key:''})
  const panel = useRef<HTMLElement>(null)
  const requested = useRef<string | undefined>(undefined)
  const load = useCallback(async () => {
    if (write.current) return
    read.current?.abort()
    const controller = read.current = new AbortController()
    try {
      const result = await api<Snapshot>(path, { signal:controller.signal })
      if (controller.signal.aborted) return
      setReadError(''); setSnapshot(result)
    } catch (error) {
      if (controller.signal.aborted) return
      setReadError((error as Error).message)
      if (error instanceof ApiError && [401,403,404].includes(error.status)) setSnapshot(undefined)
    } finally { if (read.current === controller) read.current = null }
  }, [path])
  useEffect(() => () => { read.current?.abort(); write.current?.abort() }, [path])
  useEffect(() => {
    void load()
    const timer = setInterval(() => { if (!document.hidden && !read.current) void load() }, expanded ? 5000 : 30000)
    return () => clearInterval(timer)
  }, [expanded,load])
  useEffect(() => {
    if (!target) return
    requested.current = target.taskId
    setExpanded(true)
  }, [target])
  useEffect(() => {
    if (!expanded || !snapshot || !requested.current) return
    const row = document.getElementById('local-check-' + requested.current) ?? panel.current
    row?.focus({ preventScroll:true })
    row?.scrollIntoView({ block:'nearest' })
    requested.current = undefined
  }, [expanded,snapshot,target])

  async function submit(action:Action) {
    if (write.current || !snapshot?.canManage || readError) return false
    read.current?.abort()
    const controller = write.current = new AbortController()
    const body = JSON.stringify(action)
    if (attempt.current.body !== body) attempt.current = {body,key:crypto.randomUUID()}
    setBusy(true); setFeedback(undefined)
    try {
      await api(path + (action.kind === 'check' ? '/tasks' : ''), { method:action.kind === 'disconnect' ? 'DELETE' : 'POST',
        data:action.data, key:attempt.current.key, signal:controller.signal })
      if (controller.signal.aborted) return false
      attempt.current = {body:'',key:''}
      setFeedback({error:false,text:{connect:'이 방에 폴더를 연결했습니다.',disconnect:'폴더 연결을 해제했습니다.',check:'점검 카드를 만들었습니다.'}[action.kind]})
      refreshBoard()
      return true
    } catch (error) {
      if (!controller.signal.aborted) setFeedback({error:true,text:(error as Error).message})
      return false
    } finally {
      write.current = null
      if (!controller.signal.aborted) { await load(); setBusy(false) }
    }
  }
  const link = snapshot?.link
  const controls = {busy:busy || !!readError, submit}
  return <section className="local-room" ref={panel} tabIndex={-1} aria-label="로컬 폴더 점검">
    <button className="local-toggle" aria-label="로컬 폴더 연결" aria-expanded={expanded} aria-controls="local-room-body"
      onClick={() => setExpanded(!expanded)}>
      <FolderLock size={17}/>로컬 폴더 연결
      <span className={'chip ' + (link?.online ? 'done' : '')}>{readError ? '확인 필요' : !snapshot ? '확인 중' :
        !snapshot.canManage ? '소유자 전용' : !link ? '미연결' : link.online ? '온라인' : '오프라인'}</span>
      <ChevronDown size={16}/>
    </button>
    <div id="local-room-body" hidden={!expanded}>
      <div className="local-stack">
        <div className="local-row">
          <p className="secondary">{snapshot && !snapshot.canManage ? '소유자만 폴더를 연결하고 점검 이력을 열 수 있습니다.' :
            '허용한 텍스트 파일의 통계와 SHA-256만 확인합니다. 파일명·경로·내용은 PC에 남습니다.'}</p>
          <button className="icon" aria-label="연결 상태 새로고침" disabled={busy} onClick={() => void load()}><RefreshCw size={15}/></button>
        </div>
        {readError && <p role="alert" className="error">{readError}</p>}
        {snapshot?.canManage && <>
          {link ? <Connected key={link.linkId} {...controls} link={link} messages={messages}
            pending={snapshot.tasks.some(t => t.status === 'queued' || t.status === 'running')}/> :
            <Connect room={room} {...controls}/>}
          {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'error' : 'secondary'}>{feedback.text}</p>}
          {!!snapshot.tasks.length && <div className="local-history">
            <h3>점검 이력</h3>
            {snapshot.tasks.length >= 30 && <p className="secondary">최근 점검 30건을 표시합니다.</p>}
            {snapshot.tasks.map(({taskId,title,status:state,alias,createdAt,sourceMessageId,result}) =>
              <article key={taskId} id={'local-check-' + taskId} tabIndex={-1}>
                <div className="local-row"><strong>{title}</strong><span className={'chip ' + state}>{status[state]}</span>
                  {sourceMessageId && <button className="text-button" onClick={() => openSource(sourceMessageId)}>원글 보기</button>}</div>
                <p className="secondary">{alias} · {new Date(createdAt).toLocaleString('ko-KR')}</p>
                {result?.status === 'blocked' && <p className="error">{reasons[result.reason]}</p>}
                {result?.status === 'ok' && <>
                  <p>파일 {result.files}개 · {result.bytes}바이트 · {result.lines}줄 · 충돌 표식 {result.conflicts}줄 · TODO/FIXME {result.todoLines}줄</p>
                  <code>SHA-256 {result.sha256}</code>
                </>}
              </article>)}
          </div>}
        </>}
      </div>
    </div>
  </section>
}
