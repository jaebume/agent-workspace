import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { fileTime, useFilePages } from './FilePages.js'
import manifest from '../../package.json' with {type:'json'}
import { createRoot } from 'react-dom/client'
import { ArrowDownToLine, Asterisk, AtSign, Bell, Check, CircleHelp, ClipboardList, Download, FilePlus2, Files, ListChecks,
  Hash, LayoutDashboard, LockKeyhole, LogOut, Menu, MessageSquare, PanelRight, Paperclip, Pencil, Plus, Reply, Send, Smile, Trash2, UsersRound, WifiOff, X } from 'lucide-react'
import { chatEmoji } from '../shared/chat.js'
import type { ChatEmoji } from '../shared/chat.js'
import { api, ApiError, authenticate, fileSize, uploadFile } from './api.js'
import { dateFormatter, indexThread, requestFence, resetPages, timelineRows, withLatest } from './timeline.js'
import type { HistoryPage, RoomPages } from './timeline.js'
import { RoomProgress } from './RoomProgress.js'
import { RoomDesk } from './RoomDesk.js'
import { Recovery, deliver, pendingPosts, forgetPost } from './postRecovery.js'
import type { PendingPost } from './postRecovery.js'
import { PendingCalls } from './PendingCalls.js'
import { MemoryOverview } from './MemoryOverview.js'
import { WorkBoard, WorkCard, WorkDetail, WorkEditor, workLabel } from './WorkBoard.js'
import { LocalRoom } from './LocalRoom.js'
import { ExportBar, Minutes } from './ConversationExport.js'
import { hasText, reviewRange, selectFrom, selectedMessages, selectionChanged, verifiedSelection } from './conversation.js'
import type { Agent, FileVersion, Job, Message, Task, Thread, User, Workspace } from './api.js'
import './style.css'

const agentStates: Record<string, string> = { online: '온라인', offline: '오프라인', busy: '실행 중',
  unverified: '미검증', scheduled: '정기 확인', manual: '수동 전달', disabled: '중지' }
const modes: Record<string, string> = { realtime: '실시간', scheduled: '정기', manual: '수동' }
const jobs: Record<string, string> = { queued: '대기', running: '실행 중', succeeded: '답변 완료', failed: '실패',
  cancel_requested: '취소 요청', cancelled: '취소됨', expired: '기한 만료', unknown: '확인 필요' }
const statuses: Record<string, string> = { todo: '할 일', in_progress: '진행 중', review: '검토 중', done: '완료', cancelled: '취소됨' }
const stamp = dateFormatter({ month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const errorText = (error: unknown) => error instanceof Error ? error.message : '요청을 처리하지 못했습니다.'
function tone(value: string) {
  let sum = 0
  for (const char of value) sum += char.codePointAt(0) ?? 0
  return 'tone-' + sum % 5
}
function Brand() {
  return <div className="brand"><div className="brand-mark"><Asterisk size={25} strokeWidth={2.3}/></div>
    <div><strong>Agent Workspace</strong><div className="secondary">개인 AI 작업실</div></div></div>
}
function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}
function Avatar({ name, identity = name }: { name: string; identity?: string }) {
  return <span className={'avatar ' + tone(identity)} aria-hidden="true">{Array.from(name)[0] ?? '?'}</span>
}
function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => { element.close() }
  }, [])
  return <dialog ref={dialog} onCancel={event => { event.preventDefault(); close() }} aria-labelledby="dialog-title">
    <div className="modal-head"><h2 id="dialog-title">{title}</h2>
      <button className="icon" aria-label="닫기" onClick={close}><X size={18}/></button></div>{children}</dialog>
}
function Form({ onSubmit, submit, children }: { onSubmit: (data: FormData) => Promise<void>; submit: string; children: ReactNode }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function handle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true); setError('')
    try { await onSubmit(data) } catch (error) { setError(errorText(error)) } finally { setBusy(false) }
  }
  return <form onSubmit={handle}>{children}{error && <p className="error" role="alert">{error}</p>}
    <div className="form-action"><button className="primary" disabled={busy} type="submit">{busy ? '처리 중…' : submit}</button></div></form>
}
function Field({ name, label, ...props }: { name: string; label: string } & React.ComponentPropsWithoutRef<'input'>) {
  return <label className="field"><span>{label}</span><input name={name} {...props}/></label>
}
function FileCard({ file, versions = [], revise, attach }: { file: FileVersion; versions?: FileVersion[];
  revise?: (file: FileVersion) => void; attach?: (file: FileVersion) => void }) {
  const [picked, setPicked] = useState(file.artifactVersionId)
  const current = versions.find(version => version.artifactVersionId === picked) ?? file
  return <div className="file-card">
    <span className="file-icon"><Files size={19}/></span>
    <div className="file-name"><strong>{current.name}</strong><span>{fileSize(current.sizeBytes)}{fileTime(current.createdAt)} · SHA {current.sha256.slice(0, 8)}</span></div>
    {versions.length > 1 ? <select aria-label={file.name + ' 버전'} value={current.artifactVersionId}
      onChange={event => setPicked(event.target.value)}>{versions.map(version =>
      <option key={version.artifactVersionId} value={version.artifactVersionId}>v{version.version}</option>)}</select> : <span className="version">v{current.version}</span>}
    <div className="file-actions">
      {attach && <button className="icon" title="채팅에 첨부" aria-label={current.name + ' 채팅에 첨부'} onClick={() => attach(current)}><Paperclip size={16}/></button>}
      {revise && <button className="icon" title="수정본 올리기" aria-label={current.name + ' 수정본 올리기'} onClick={() => revise(current)}><FilePlus2 size={16}/></button>}
      <a className="icon" title="파일 받기" aria-label={current.name + ' 다운로드'} href={'/api/v1/files/' + current.artifactVersionId}><Download size={16}/></a>
    </div>
  </div>
}
function ImagePreview({ file, expand }: { file: FileVersion; expand: () => void }) {
  const [failed, setFailed] = useState(false)
  if (!file.previewUrl || failed) return null
  if (file.sizeBytes > 4 * 1024 ** 2) return <button className="outline image-open" type="button" onClick={expand}>이미지 보기</button>
  return <button className="image-thumb" type="button" onClick={expand} aria-label={file.name + ' 크게 보기'}>
    <img src={file.previewUrl} alt={file.name} loading="lazy" decoding="async" onError={() => setFailed(true)}/>
  </button>
}
function AgentList({ agents }: { agents: Agent[] }) {
  if (!agents.length) return <p className="secondary">참여 에이전트가 없습니다.</p>
  return <div className="agent-list">{agents.map(agent =>
    <div className="agent" key={agent.id}><Avatar name={agent.name} identity={agent.id}/><div className="grow">
      <strong>{agent.name}</strong> {agent.verification === 'mock' && <span className="chip mock">mock</span>}
      <div className="secondary"><code>@{agent.id}</code> · {agent.adapter}</div>
      <div className="secondary">{modes[agent.mode]}{agent.scheduleHint && ' · 다음 확인 ' + agent.scheduleHint}</div>
      <div className="secondary">마지막 접속 {agent.lastSeenAt ? <time dateTime={agent.lastSeenAt}>{stamp(agent.lastSeenAt)}</time> : '기록 없음'}</div>
      <div className="secondary">이 방 읽음 {agent.roomReadAt ? <time dateTime={agent.roomReadAt}>{stamp(agent.roomReadAt)}</time> : '기록 없음'}</div>
    </div><span className={'status ' + agent.status}><i/>{agentStates[agent.status]}</span></div>)}</div>
}
function JobRow({ job, cancel, manual, retry }: { job: Job; cancel: (id: string) => void; manual: (job: Job) => void; retry?: () => void }) {
  const active = ['queued', 'running'].includes(job.status)
  const waitingAfterRead = job.status === 'queued' && Boolean(job.messageRead)
  return <div className="job"><span className={'chip ' + (waitingAfterRead ? 'acknowledged' : job.status)}>
    {job.agentName} · {waitingAfterRead ? '확인함 (답변 전)' : jobs[job.status]}{job.verification === 'mock' && ' · mock'}</span>
    {job.mode === 'scheduled' && job.status === 'queued' && <span>{job.scheduleHint ? '다음 확인 ' + job.scheduleHint : '정기 확인'}{job.expiresAt && ' · 기한 ' + stamp(job.expiresAt)}</span>}
    {job.progress && job.status === 'running' && <span>{job.progress}</span>}
    {job.detail === 'runtime_cancel_unsupported' && <span>런타임 종료 미확인</span>}
    {job.mode === 'manual' && job.status === 'queued' && <button className="text-button" onClick={() => manual(job)}>수동 전달</button>}
    {job.status === 'expired' && retry && <button className="text-button" onClick={retry}>다시 요청</button>}
    {active && <button className="text-button" onClick={() => cancel(job.id)}>취소</button>}
  </div>
}
function Login({ ready, enter }: { ready: boolean; enter: (user: User) => void }) {
  return <main className="login"><div className="login-panel"><Brand/><h1>로그인</h1>
    {ready ? <Form submit="작업실 열기" onSubmit={async data => {
      const user = await authenticate('login', Object.fromEntries(data))
      if (user) enter(user)
    }}><Field label="계정" name="login" autoComplete="username" required/>
      <Field label="비밀번호" name="password" type="password" autoComplete="current-password" required/>
      <Field label="인증 코드를 입력하세요" name="code" autoComplete="one-time-code" placeholder="6자리 TOTP 또는 복구 코드" required/>
      <p className="hint"><LockKeyhole size={14}/> 인증 앱 또는 1회용 복구 코드가 필요합니다.</p></Form> : <p className="secondary">연결 확인 중…</p>}
  </div></main>
}
type WindowName = 'project' | 'room' | 'members' | 'task' | 'manual' | 'notifications' | 'policy' | 'version' | 'source' | 'image' | 'edit' | 'delete' | 'minutes' | 'progress' | 'compare' | 'desk'
type DialogState = { type: WindowName; job?: Job; task?: Task; file?: FileVersion; projectId?: string; message?: Message; verified?: Message[]; references?:Message[]; comparison?:boolean; compareId?:string }
const titles: Record<WindowName, string> = {
  project: '프로젝트 만들기', room: '방 만들기', members: '참여 에이전트', task: '작업 카드',
  manual: '수동 전달', notifications: '알림 설정', policy: '실행 정책', version: '수정본 올리기',
  source: '답글 원문', image: '이미지 미리보기', edit: '글 수정', delete: '글 삭제',
  desk:'방 도구', minutes: '회의록 요약', progress:'요청 현황', compare:'답변 모아보기',
}
function MemberFields({ list, selected = [] }: { list: Agent[]; selected?: string[] }) {
  return <fieldset className="choices"><legend>에이전트</legend>{list.length ? list.map(agent =>
    <label key={agent.id}><input type="checkbox" name="agents" value={agent.id} defaultChecked={selected.includes(agent.id)}/>
      <span>{agent.name} <code className="agent-handle">@{agent.id}</code> · {modes[agent.mode]} {agent.verification === 'mock' && ' · mock'}</span></label>)
    : <p className="secondary">등록된 에이전트가 없습니다.</p>}</fieldset>
}
function Notifications() {
  const [config, setConfig] = useState<{ publicKey: string | null; discord: boolean }>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { void api<typeof config>('/push').then(setConfig, error => setError(errorText(error))) }, [])
  async function update(enable: boolean) {
    setBusy(true); setError(''); setMessage('')
    try {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw Error('이 브라우저에서 푸시 알림을 사용할 수 없습니다.')
      if (enable && await Notification.requestPermission() !== 'granted') throw Error('브라우저에서 알림 권한을 허용해 주세요.')
      const registration = await navigator.serviceWorker.register('/sw.js')
      await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      if (enable && config?.publicKey) {
        subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: config.publicKey })
        const { endpoint, keys } = subscription.toJSON()
        await api('/push', { method: 'POST', data: { endpoint, keys } })
        setMessage('이 기기에서 알림을 받습니다.')
      } else if (!enable) {
        if (subscription) {
          await api('/push', { method: 'DELETE', data: { endpoint: subscription.endpoint } })
          await subscription.unsubscribe()
        }
        setMessage('이 기기의 알림을 껐습니다.')
      }
    } catch (error) { setError(errorText(error)) } finally { setBusy(false) }
  }
  return <><p>답변, 기한 만료, 실행 확인이 필요한 경우에 알립니다. 메시지 본문은 알림에 포함하지 않습니다.</p>
    <p className="secondary">iPhone과 iPad에서는 홈 화면에 작업실을 추가한 뒤 알림을 켤 수 있습니다.</p>
    {config && !config.publicKey && <p className="secondary">서버의 Web Push 설정을 확인해 주세요.</p>}
    {config?.discord && <p className="secondary">Discord 알림이 설정되어 있습니다.</p>}
    {config?.publicKey && <div className="inline-actions"><button className="primary" disabled={busy} onClick={() => void update(true)}>알림 켜기</button>
      <button className="outline" disabled={busy} onClick={() => void update(false)}>알림 끄기</button></div>}
    {message && <p role="status">{message}</p>}{error && <p className="error" role="alert">{error}</p>}</>
}
function WorkspaceView({ account, logout }: { account: User; logout: () => void }) {
  const [workspace, setWorkspace] = useState<Workspace>()
  const [roomId, setRoomId] = useState(() => new URLSearchParams(location.search).get('room') ?? '')
  const [tab, setTab] = useState('chat')
  const [localTarget, setLocalTarget] = useState<{ roomId:string; taskId:string }>()
  const [{ thread, earlier }, setPages] = useState<RoomPages>({})
  const [loadingOlder, setLoadingOlder] = useState(false)
  const historyRequest = useRef<AbortController | null>(null)
  const roomRequest = useRef(0)
  const workspaceRequest = useRef(0)
  const olderRequests = useRef(requestFence())
  const exportRequest = useRef<AbortController | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [invalidSelection, setInvalidSelection] = useState(false)
  const stopExport = useCallback(() => {
    exportRequest.current?.abort()
    exportRequest.current = null
    setVerifying(false)
  }, [])
  const invalidatePages = useCallback(() => {
    roomRequest.current++
    olderRequests.current.reset()
    historyRequest.current?.abort()
    historyRequest.current = null
    setLoadingOlder(false)
    stopExport()
    setPages(resetPages())
    setDialog(current => current?.type === 'minutes' ? undefined : current)
  }, [stopExport])
  const [drawer, setDrawer] = useState<'nav' | 'info' | null>(null)
  const [dialog, setDialog] = useState<DialogState>()
  const [online, setOnline] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [draft, setDraft] = useState('')
  const [pendingQueue,refreshPosts]=useState<PendingPost[]>([])
  const queue=pendingQueue.filter(p=>p.room===roomId&&p.user===account.id)
  useEffect(()=>{
    const sync=()=>refreshPosts(pendingPosts(account.id,roomId))
    sync()
    const timer=setInterval(sync,60000)
    window.addEventListener('storage',sync)
    return ()=>{clearInterval(timer);window.removeEventListener('storage',sync)}
  },[account.id,roomId])
  function clearPending(p:PendingPost,seq?:string,deleted=false){
    forgetPost(p)
    if(latestRoom.current!==p.room) return
    refreshPosts(pendingPosts(account.id,roomId))
    if(messageKey.current===p.payload.clientMsgId){
      messageKey.current=undefined
      if(seq){setDraft('');setMentions([]);setAttached([]);setReplyTo(undefined)}
    }
    if(seq){
      setError('');setNotice(seq+'번 '+(deleted?'게시 후 삭제됨':'전송 완료'))
      void loadRoom(roomId).catch(report)
    }
  }
  const [mentions, setMentions] = useState<string[]>([])
  const [attached, setAttached] = useState<FileVersion[]>([])
  const [replyTo, setReplyTo] = useState<Message>()
  const [skipAuthor, setSkipAuthor] = useState(false)
  const [showMention, setShowMention] = useState(false)
  const [showEmoji, setShowEmoji] = useState(false)
  const [reactionPicker, setReactionPicker] = useState<string>()
  const [selection, setSelection] = useState<Set<string>>()
  const [rangeSelected, setRangeSelected] = useState(false)
  const selecting = useRef(false)
  selecting.current = selection !== undefined
  const [busy, setBusy] = useState(false)
  const cursor = useRef<string | undefined>(undefined)
  const linkedMessage = useRef(new URLSearchParams(location.search).get('message'))
  const messageKey = useRef<string | undefined>(undefined)
  const pickFiles = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [showLatest,setShowLatest] = useState(false)
  function trackEnd(node: HTMLDivElement) {
    stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
    setShowLatest(!stick.current)
  }
  function jumpLatest() {
    historyRequest.current?.abort()
    stick.current = true
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
    setShowLatest(false)
  }
  const composer = useRef<HTMLTextAreaElement>(null)
  const latestRoom = useRef(roomId)
  const earlierMessages = useRef(earlier?.messages)
  earlierMessages.current = earlier?.messages
  latestRoom.current = roomId
  const room = workspace?.rooms.find(room => room.id === roomId)
  useLayoutEffect(() => {
    setSelection(undefined)
    if (tab !== 'tasks') setLocalTarget(undefined)
    setDialog(current => current?.type === 'minutes' ? undefined : current)
  }, [roomId, tab])
  useLayoutEffect(() => {
    stopExport()
    setInvalidSelection(false)
    return () => { exportRequest.current?.abort() }
  }, [roomId, tab, selection, stopExport])
  useLayoutEffect(() => {
    return () => { exportRequest.current?.abort() }
  }, [dialog])
  const project = workspace?.projects.find(project => project.id === room?.projectId)
  const report = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) { logout(); return }
    setError(errorText(error))
  }, [logout])
  const refreshOlderMessage = useCallback(async (forRoom: string, id: string) => {
    if (latestRoom.current !== forRoom || !earlierMessages.current?.some(message => message.id === id || message.replyToId === id)) return
    const current = olderRequests.current.begin(id)
    const message = await api<Message>('/rooms/' + forRoom + '/messages/' + id)
    if (latestRoom.current !== forRoom || !current()) return
    setPages(state => {
      if (!state.earlier || !current() || latestRoom.current !== forRoom) return state
      const messages = state.earlier.messages.map(item => item.id === id ? message
        : item.replyToId === id ? { ...item, replyTo: { id, senderName: message.senderName, body: message.body.slice(0, 160), deleted: Boolean(message.deletedAt) } }
          : item)
      return { ...state, earlier: { ...state.earlier, messages } }
    })
  }, [])
  const loadWorkspace = useCallback(async () => {
    const request = ++workspaceRequest.current
    const result = await api<Workspace>('/workspace')
    if (request !== workspaceRequest.current) return
    cursor.current ??= result.cursor
    setWorkspace(result)
    setRoomId(active => result.rooms.some(room => room.id === active) ? active : result.rooms[0]?.id ?? '')
  }, [])
  const loadRoom = useCallback(async (id: string, signal?: AbortSignal) => {
    if (!id || latestRoom.current !== id) return
    const request = ++roomRequest.current
    const result = await api<Thread>('/rooms/' + id + '/messages?files=recent', { signal })
    if (!signal?.aborted && latestRoom.current === id && roomRequest.current === request) {
      // An arriving message can displace the first checked row, including
      // when the room crosses the first 100-message page boundary.
      const retainPage = selecting.current
      setPages(state => request !== roomRequest.current || latestRoom.current !== id || signal?.aborted ? state
        : withLatest(state.earlier ?? (retainPage && state.thread
          ? { before: state.thread.before, messages: [] } : undefined), state.thread, result))
    }
  }, [])
  useEffect(() => { void loadWorkspace().catch(report) }, [loadWorkspace, report])
  useLayoutEffect(() => {
    const controller = new AbortController()
    invalidatePages(); setDraft(''); setMentions([]); setAttached([]); setReplyTo(undefined)
    setShowEmoji(false); setReactionPicker(undefined)
    setShowMention(false); messageKey.current = undefined; stick.current = true
    void loadRoom(roomId, controller.signal).catch(error => { if (!controller.signal.aborted) report(error) })
    return () => {
      controller.abort()
      roomRequest.current++
      olderRequests.current.reset()
      exportRequest.current?.abort()
      historyRequest.current?.abort()
      historyRequest.current = null
    }
  }, [roomId, loadRoom, report, invalidatePages])
  const mounted = !!workspace
  useEffect(() => {
    if (!mounted) return
    let source: EventSource | undefined
    let scheduled: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      clearTimeout(scheduled)
      scheduled = setTimeout(() => void loadRoom(latestRoom.current).catch(report), 45)
    }
    const connect = () => {
      source?.close()
      const connection = new EventSource('/api/v1/events?after=' + (cursor.current ?? '0'))
      source = connection
      connection.onopen = () => { if (source === connection) { setOnline(true); refresh() } }
      connection.onerror = () => { if (source === connection) setOnline(false) }
      connection.onmessage = event => {
        if (source !== connection) return
        cursor.current = event.lastEventId
        const data = JSON.parse(event.data) as { roomId: string; type: string; subjectId: string }
        if (data.type === 'room.updated') void loadWorkspace().catch(report)
        if (data.roomId === latestRoom.current && data.type === 'message.updated') {
          stopExport()
          setDialog(current => current?.type === 'minutes' ? undefined : current)
          if (historyRequest.current) {
            historyRequest.current.abort()
            historyRequest.current = null
            setLoadingOlder(false)
          }
          void refreshOlderMessage(data.roomId, data.subjectId).catch(report)
        }
        if (data.roomId === latestRoom.current) refresh()
      }
      connection.addEventListener('resync', event => {
        if (source !== connection) return
        cursor.current = (event as MessageEvent).lastEventId
        invalidatePages()
        void loadWorkspace().catch(report); refresh()
      })
    }
    const wake = () => { if (document.visibilityState === 'visible') connect() }
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible') { refresh(); void loadWorkspace().catch(report) }
    }, 20000)
    connect()
    document.addEventListener('visibilitychange', wake)
    return () => {
      source?.close(); source = undefined; clearTimeout(scheduled); clearInterval(poll); document.removeEventListener('visibilitychange', wake)
    }
  }, [mounted, loadRoom, loadWorkspace, refreshOlderMessage, report, invalidatePages, stopExport])
  useLayoutEffect(() => {
    const node = scroll.current
    if (tab !== 'chat' || !node) return
    if (stick.current) node.scrollTop = node.scrollHeight
    trackEnd(node)
  }, [thread, tab, roomId])
  useEffect(() => {
    const node = scroll.current
    if (tab !== 'chat' || !node) return
    const observer = new ResizeObserver(() => {
      if (stick.current) node.scrollTop = node.scrollHeight
      trackEnd(node)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [tab])
  useEffect(() => {
    if (tab === 'tasks' && scroll.current) scroll.current.scrollTop = 0
  }, [roomId, tab])
  function selectRoom(id: string) {
    if (id !== latestRoom.current) {
      latestRoom.current = id
      invalidatePages()
      setSelection(undefined)
    }
    setRoomId(id); setTab('chat'); setDrawer(null)
    linkedMessage.current = null
    const url = new URL(location.href)
    url.searchParams.set('room', id); url.searchParams.delete('message')
    history.replaceState(null, '', url)
  }
  async function addFiles(files: File[]) {
    const forRoom = roomId
    setBusy(true); setError('')
    try {
      for (const file of files) {
        const request = await uploadFile(forRoom, file)
        const uploaded = await request.finalize()
        if (latestRoom.current === forRoom) {
          messageKey.current = undefined
          setAttached(list => [...list, uploaded].slice(0, 20))
        }
      }
      await loadRoom(forRoom)
    } catch (error) { report(error) } finally { setBusy(false) }
  }
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if ((!draft.trim() && !attached.length) || busy || queue.some(p=>p.payload.clientMsgId===messageKey.current)) return
    const commentOnly = replyTo && skipAuthor
    setBusy(true); setError('')
    const sentKey = messageKey.current ??= crypto.randomUUID()
    try {
      await deliver({user:account.id,room:roomId,created:Date.now(),payload:{
        clientMsgId: sentKey, body: draft, mentionAgentIds: mentions,
        attachments: attached.map(file => file.artifactVersionId), replyToId: replyTo?.id,
        autoCall: commentOnly ? false : undefined,
      } })
      if (roomId === latestRoom.current && messageKey.current === sentKey) {
        setDraft(''); setMentions([]); setAttached([]); setReplyTo(undefined); messageKey.current = undefined; stick.current = true
      }
      await loadRoom(roomId)
    } catch (error) {
      if(roomId===latestRoom.current) refreshPosts(pendingPosts(account.id,roomId))
      report(error)
    } finally { setBusy(false) }
  }
  async function older() {
    const before = earlier ? earlier.before : thread?.before
    if (!before || !thread || historyRequest.current) return
    const controller = new AbortController()
    historyRequest.current = controller
    setLoadingOlder(true)
    try {
      const page = await api<HistoryPage>('/rooms/' + roomId + '/messages?before=' + before + '&view=history',
        { signal: controller.signal })
      if (controller.signal.aborted || latestRoom.current !== roomId) return
      const previousHeight = scroll.current?.scrollHeight ?? 0
      stick.current = false
      setPages(state => {
        if (!state.thread || controller.signal.aborted || latestRoom.current !== roomId) return state
        if (state.earlier) {
          if (state.earlier.before !== before) return state
          return { ...state, earlier: { before: page.before, messages: [...page.messages, ...state.earlier.messages] } }
        }
        return earlier ? state : withLatest(page, thread, state.thread)
      })
      requestAnimationFrame(() => {
        if (!controller.signal.aborted && latestRoom.current === roomId && scroll.current) scroll.current.scrollTop += scroll.current.scrollHeight - previousHeight
      })
    } catch (error) {
      if (!controller.signal.aborted) report(error)
    } finally {
      if (controller === historyRequest.current) { historyRequest.current = null; setLoadingOlder(false) }
    }
  }
  function retry(message: Message, job: Pick<Job,'agentId'>) {
    setDraft(message.body); setMentions([job.agentId]); setAttached(message.attachments); setReplyTo(message); setSkipAuthor(true)
    messageKey.current = undefined; setTab('chat'); composer.current?.focus()
  }
  const openSource = useCallback(async (id: string) => {
    const anchor = document.getElementById('chat-message-' + id)
    if (anchor) {
      stick.current = false
      anchor.focus({ preventScroll: true })
      anchor.scrollIntoView({ block: 'center' })
      return
    }
    const forRoom = roomId
    try {
      const message = await api<Message>('/rooms/' + forRoom + '/messages/' + id)
      if (latestRoom.current === forRoom) setDialog({ type: 'source', message })
    } catch (error) { report(error) }
  }, [roomId, report])
  useEffect(() => {
    const target = linkedMessage.current
    if (target && room && thread && roomId === new URLSearchParams(location.search).get('room')) {
      linkedMessage.current = null
      if (/^[a-f0-9-]{36}$/i.test(target)) void openSource(target)
    }
  }, [room, thread, roomId, openSource])
  function insertEmoji(emoji: ChatEmoji) {
    const input = composer.current
    if (!input) return
    const { selectionStart: start, selectionEnd: end } = input
    const value = draft.slice(0, start) + emoji + draft.slice(end)
    if (value.length > 16000) return
    setDraft(value); setShowEmoji(false); messageKey.current = undefined
    input.focus()
    requestAnimationFrame(() => input.setSelectionRange(start + emoji.length, start + emoji.length))
  }
  async function reactTo(message: Message, emoji: ChatEmoji) {
    const forRoom = roomId
    const mine = message.reactions.some(reaction => reaction.emoji === emoji && reaction.mine)
    setReactionPicker(undefined)
    try {
      await api('/rooms/' + forRoom + '/messages/' + message.id + '/reactions/' + encodeURIComponent(emoji), { method: mine ? 'DELETE' : 'PUT' })
      await Promise.all([loadRoom(forRoom), refreshOlderMessage(forRoom, message.id)])
    } catch (error) { report(error) }
  }
  const shared = useFilePages(roomId, tab === 'files' ? thread : undefined)
  const groups = new Map<string,FileVersion[]>()
  for (const file of shared.files) {
    const group = groups.get(file.artifactId)
    if (group) group.push(file)
    else groups.set(file.artifactId,[file])
  }
  const { files: fileGroups, byMessage, byTask, pending } = useMemo(() => indexThread(thread), [thread])
  const ordered = useMemo(() => timelineRows(earlier?.messages, thread?.messages), [earlier?.messages, thread?.messages])
  const visibleMessages = useMemo(() => new Map(ordered.map(({ message }) => [message.id, message])), [ordered])
  const messages = useMemo(() => ordered.map(row => row.message), [ordered])
  const selected = useMemo(() => selection ? selectedMessages(messages, selection) : [], [messages, selection])
  const missingSelection = invalidSelection || (selection && selected.length !== selection.size)
  const scope = reviewRange(room?.title ?? '', selected, messages, rangeSelected)
  function verifyExport(use: (fresh: Message[]) => void) {
    if (!selection || !selected.length || missingSelection || latestRoom.current !== roomId || tab !== 'chat') return
    exportRequest.current?.abort()
    const controller = new AbortController()
    exportRequest.current = controller
    const current = () => !controller.signal.aborted && exportRequest.current === controller && latestRoom.current === roomId
    setVerifying(true)
    void verifiedSelection(selected, id => api<Message>('/rooms/' + roomId + '/messages/' + id,
      { signal: controller.signal }), current).then(fresh => {
      if (!fresh || !current()) return
      use(fresh)
    }).catch(error => {
      if (!current()) return
      setDialog(value => value?.type === 'minutes' ? undefined : value)
      if ((error instanceof ApiError && error.status === 404) || (error instanceof Error && error.message === selectionChanged)) {
        setInvalidSelection(true)
      } else report(error)
    }).finally(() => {
      if (exportRequest.current === controller) { exportRequest.current = null; setVerifying(false) }
    })
  }
  function startSelection(id?: string) {
    setReactionPicker(undefined)
    setShowMention(false)
    setShowEmoji(false)
    setRangeSelected(false)
    setSelection(new Set(id ? [id] : []))
  }
  function toggleSelection(id: string) {
    setRangeSelected(false)
    setSelection(current => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }
  const agentNames = useMemo(() => new Map((workspace?.agents ?? []).map(agent => [agent.id, agent.name])), [workspace?.agents])
  const directAuthor = replyTo?.senderType === 'agent' ? thread?.agents.find(a => a.id === replyTo.senderId) : undefined
  const canCallAuthor = directAuthor?.enabled && directAuthor.canPost !== 0 && !replyTo?.deletedAt
  const displayName = (message: Message) => (message.senderType === 'agent' ? agentNames.get(message.senderId) : undefined) ?? message.senderName
  const taskEdit = (task: Task) => {
    if (!task.localStatus) return setDialog({ type: 'task', task })
    setDrawer(null); setDialog(undefined); setTab('tasks')
    setLocalTarget({ roomId, taskId: task.id })
  }
  const cancel = (id: string) => void api('/jobs/' + id + '/cancel', { method: 'POST' }).then(() => loadRoom(roomId)).catch(report)
  const manual = (job: Job) => setDialog({ type: 'manual', job })
  const close = () => setDialog(undefined)
  const taskRows = thread?.tasks ?? []
  const related = useMemo(() => {
    const byMessage = new Map<string, Task[]>()
    for (const task of thread?.tasks ?? []) {
      for (const id of [task.sourceMessageId, task.resultMessageId]) {
        if (id) byMessage.set(id, [...(byMessage.get(id) ?? []), task])
      }
    }
    return byMessage
  }, [thread?.tasks])
  function assign(list:Message[],comparison=false) {
    if(latestRoom.current!==roomId) return
    if(!list.length||list.length>20){setError('한 작업에 최대 20개 글을 선택하세요.');return}
    setSelection(undefined)
    setDialog({type:'task',message:list[0],references:list,comparison})
  }
  const selectedTask = taskRows.find(t => t.id === dialog?.task?.id) ?? dialog?.task
  const finishWork = async () => {
    await loadRoom(roomId)
    if (latestRoom.current !== roomId) return
    close(); setDrawer(null); setTab('tasks')
    if (scroll.current) scroll.current.scrollTop = 0
  }
  const update = workspace?.serverVersion && workspace.serverVersion !== manifest.version &&
    <div className="banner" role="status">새 버전이 있습니다.
      <button type="button" onClick={() => {
        if (confirm('새로고침하면 작성 중인 내용이 사라집니다. 계속할까요?')) location.reload()
      }}>새로고침</button>
    </div>
  return <div className="workspace">
    {drawer && <button className="scrim" aria-label="패널 닫기" onClick={() => setDrawer(null)}/>}
    <aside className={'sidebar ' + (drawer === 'nav' ? 'shown' : '')}>
      <Brand/><nav className="navigation" aria-label="작업실">
        <button className={'nav-button ' + (tab === 'home' ? 'current' : '')} onClick={() => { setTab('home'); setDrawer(null) }}>
          <LayoutDashboard size={17}/> 대시보드</button>
        <div className="nav-heading"><span>프로젝트</span><button aria-label="프로젝트 만들기" className="icon" onClick={() => setDialog({ type: 'project' })}><Plus size={16}/></button></div>
        {workspace?.projects.map(project => <div className="project-nav" key={project.id}>
          <div className="project-label"><span>{project.name}</span><button className="icon" aria-label={project.name + '에 방 만들기'}
            onClick={() => setDialog({ type: 'room', projectId: project.id })}><Plus size={15}/></button></div>
          {workspace.rooms.filter(room => room.projectId === project.id).map(item =>
            <button className={'nav-button ' + (item.id === roomId && tab !== 'home' ? 'current' : '')} key={item.id} onClick={() => selectRoom(item.id)}>
              {item.kind === 'dm' ? <MessageSquare size={16}/> : <Hash size={16}/>}<span>{item.title}</span></button>)}
        </div>)}
        <a className="nav-button memory-link" href="/memory"><Files size={16}/>비서 기억 저장소</a>
        <div className="nav-heading"><span>에이전트</span></div>
        {workspace?.agents.map(item => <div className="nav-agent" key={item.id}>
          <span className={'status ' + item.status}><i/></span><span>{item.name}</span><small>{modes[item.mode]}{item.verification === 'mock' && ' · mock'}</small>
        </div>)}
      </nav>
      <div className="account"><Avatar name={account.displayName}/><div className="grow"><strong>{account.displayName}</strong>
      <div className="secondary">작업실 소유자</div></div>
      <button className="icon" aria-label="알림 설정" onClick={() => setDialog({ type: 'notifications' })}><Bell size={17}/></button>
      <button className="icon" aria-label="로그아웃" onClick={() => {
        const count=pendingPosts(account.id,'').length
        if(count&&!confirm('이 브라우저의 모든 방에서 미확인 전송 '+count+'건의 복구 정보가 지워집니다. 로그아웃할까요?'))return
        void api('/auth/logout', { method: 'POST' }).then(()=>{pendingPosts(account.id,'',true);logout()}).catch(report)
      }}><LogOut size={17}/></button>
      </div>
    </aside>
    <main className="main">
      <header className="room-header">
        <button className="icon mobile" onClick={() => setDrawer('nav')} aria-label="프로젝트 메뉴"><Menu size={21}/></button>
        <div className="grow"><div className="breadcrumb">{tab !== 'home' && project ? project.name : 'Agent Workspace'}</div>
          <h1>{tab === 'home' ? '대시보드' : room ? <><Hash size={19}/>{room.title}</> : '개인 작업실'}</h1></div>
        <button className="policy-button" aria-label="실행 정책" onClick={() => setDialog({ type: 'policy' })}><LockKeyhole size={14}/><span>실행 정책</span></button>
        <button className="icon inspector-toggle" aria-label="참여 에이전트 패널" onClick={() => setDrawer('info')}><PanelRight size={21}/></button>
      </header>
      {room && tab !== 'home' && <nav className="tabs" aria-label="방 메뉴">
        {[['chat', '채팅', MessageSquare], ['tasks', '작업', ClipboardList], ['files', '파일', Files]].map(([key, title, Icon]) => {
          const TabIcon = Icon as typeof Files
          return <button className={tab === key ? 'active' : ''} key={String(key)} onClick={() => setTab(String(key))}>
            <TabIcon size={15}/>{String(title)}{key === 'tasks' && taskRows.length > 0 && <small>{taskRows.length}</small>}
            {key === 'files' && fileGroups.size > 0 && <small>{fileGroups.size}{thread?.fileNext ? '+' : ''}</small>}</button>
        })}
        <button aria-label="방 도구" title="결정함 · 검색 · 비서 상태 · 전송함" onClick={()=>setDialog({type:'desk'})}>결정함{thread?.pendingCount?<small> {thread.pendingCount}</small>:null}</button>
        <button aria-label="요청 현황" onClick={()=>setDialog({type:'progress'})}>현황</button>
        {tab === 'chat' && <button className="export-toggle" aria-label="대화 저장" title="대화 저장 및 회의록 요약"
          disabled={!thread || !messages.some(hasText)} aria-pressed={!!selection}
          onClick={() => selection ? setSelection(undefined) : startSelection()}>
          <ListChecks size={17}/><span>대화 저장</span>
        </button>}
      </nav>}
      {!dialog && update}
      {!online && mounted && <div className="banner" role="status"><WifiOff size={15}/> 실시간 연결을 복구하고 있습니다.</div>}
      {error && <div className="banner error" role="alert">{error}<button className="icon" aria-label="오류 닫기" onClick={() => setError('')}><X size={16}/></button></div>}
      {notice && <div className="banner" role="status">{notice}<button className="icon" aria-label="알림 닫기" onClick={() => setNotice('')}><X size={16}/></button></div>}
      <div className="content" ref={scroll} onScroll={event => {
        if (tab === 'chat') trackEnd(event.currentTarget)
      }}>
        {!workspace && <Empty>작업실을 불러오는 중입니다…</Empty>}
        {workspace && (tab === 'home' || !room) && <div className="room-list"><div className="section-title">
          <h2>프로젝트와 방</h2><button className="outline" onClick={() => setDialog({ type: 'project' })}><Plus size={16}/> 프로젝트</button></div>
          {!workspace.projects.length && <Empty>프로젝트를 만들어 첫 대화를 시작하세요.</Empty>}
          {workspace.projects.map(item => <section className="overview-project" key={item.id}><div className="section-title">
            <h3>{item.name}</h3><button className="outline" onClick={() => setDialog({ type: 'room', projectId: item.id })}><Plus size={15}/> 방</button></div>
            {item.description && <p className="secondary">{item.description}</p>}
            {workspace.rooms.filter(room => room.projectId === item.id).map(room => <button className="nav-button"
              key={room.id} onClick={() => selectRoom(room.id)}><Hash size={16}/>{room.title}</button>)}</section>)}</div>}
        {room && tab !== 'home' && !thread && <Empty>방을 불러오는 중입니다…</Empty>}
        {room && thread && tab === 'chat' && <>
          {(earlier ? earlier.before : thread.before) && <button className="outline earlier" disabled={loadingOlder} onClick={() => void older()}>
            {loadingOlder ? '불러오는 중…' : '이전 메시지 불러오기'}</button>}
          {!ordered.length && <div className="welcome"><div className="welcome-icon"><Hash size={25}/></div>
            <h2>{room.title}</h2><p>메시지를 보내거나 @ 호출에서 에이전트를 선택하세요.</p></div>}
          {ordered.map(({ message, dayLabel, timeLabel }) => <div key={message.id}>
            {dayLabel && <div className="day"><time>{dayLabel}</time></div>}
            <article id={'chat-message-' + message.id} tabIndex={-1}
              className={'message ' + message.senderType + (selection?.has(message.id) && hasText(message) ? ' picked' : '')}>
              {selection && hasText(message) ? <label className="message-check">
                <input type="checkbox" aria-label={displayName(message) + ' ' + message.roomSeq + '번 글 선택'}
                  checked={selection.has(message.id)} onChange={() => toggleSelection(message.id)}/>
              </label> : hasText(message) ? <button className="avatar-select" title="이 글 선택" aria-label="이 글 선택"
                  onClick={() => startSelection(message.id)}>
                <Avatar name={displayName(message)} identity={message.senderId}/><ListChecks size={19}/>
              </button> : <Avatar name={displayName(message)} identity={message.senderId}/>}
              <div className="message-content"><div className="message-meta"><strong>{displayName(message)}</strong>
                {message.senderType === 'agent' && <code className="agent-handle">@{message.senderId}</code>}
                {message.verification === 'mock' && <span className="chip mock">mock</span>}
                <time dateTime={message.createdAt}>{timeLabel}</time>
                {message.editedAt && !message.deletedAt && <span className="secondary">수정됨</span>}
                {selection && hasText(message) && <button className="text-button range-select"
                  title="선택을 이 글부터 현재 마지막 글까지로 바꿉니다"
                  onClick={() => { setRangeSelected(true); setSelection(selectFrom(messages, message.id)) }}><ArrowDownToLine size={14}/>여기부터 끝까지</button>}
                {!selection && message.senderType !== 'system' && !message.deletedAt && <div className="message-actions">
                  <button className="icon" aria-label="결정 등록과 답글 보기" title="결정 등록과 답글 보기" onClick={()=>setDialog({type:'desk',message})}><ListChecks size={15}/></button>
                  <button className="icon" aria-label="이 글로 작업 만들기" title="이 글로 작업 만들기"
                    onClick={() => setDialog({ type: 'task', message })}><ClipboardList size={15}/></button>
                  <button className="icon" aria-label="이모지 반응 추가" aria-expanded={reactionPicker === message.id}
                    onClick={() => setReactionPicker(id => id === message.id ? undefined : message.id)}><Smile size={15}/></button>
                  <button className="icon" aria-label="메시지에 답글" onClick={() => {
                    messageKey.current = undefined; setReplyTo(message); setSkipAuthor(false); composer.current?.focus()
                  }}><Reply size={15}/></button>
                  {message.senderType === 'user' && message.senderId === account.id && <>
                    <button className="icon" aria-label="글 수정" onClick={() => setDialog({ type: 'edit', message })}><Pencil size={14}/></button>
                    <button className="icon" aria-label="글 삭제" onClick={() => setDialog({ type: 'delete', message })}><Trash2 size={14}/></button>
                  </>}
                </div>}</div>
                {message.replyToId && <button type="button" className="quoted" onClick={() => void openSource(message.replyToId!)}>
                  <strong>{message.replyTo?.senderName ?? '이전 메시지'}</strong>
                  <span>{message.replyTo?.deleted ? '삭제된 메시지' : message.replyTo?.body || '원문 보기'}</span>
                </button>}
                {message.correctionId&&<button className="compare-link" onClick={()=>void openSource(message.correctionId!)}>작성자 정정 답글 보기 ↗</button>}
                <div className="message-text">{message.deletedAt ? '삭제된 메시지입니다.' : message.body}</div>
                {message.attachments.map(file => <div key={file.artifactVersionId}>
                  <ImagePreview file={file} expand={() => setDialog({ type: 'image', file })}/>
                  <FileCard file={file} versions={fileGroups.get(file.artifactId)}/>
                </div>)}
                {(message.reactions.length > 0 || reactionPicker === message.id) && <div className="reaction-list" aria-label="이모지 반응">
                  {(reactionPicker === message.id ? chatEmoji : message.reactions.map(item => item.emoji)).map(emoji => {
                    const reaction = message.reactions.find(item => item.emoji === emoji)
                    return <button key={emoji} type="button" aria-label={emoji + ' 반응'} aria-pressed={Boolean(reaction?.mine)}
                      onClick={() => void reactTo(message, emoji)}>{emoji}{reaction && <span>{reaction.count}</span>}</button>
                  })}
                </div>}
                {related.get(message.id)?.map(task => <button key={task.id} className="work-link" onClick={()=>taskEdit(task)}>
                  <ClipboardList size={14}/><span>{task.title}</span><b>{workLabel(task)}</b></button>)}
                {!message.deletedAt&&!!byMessage.get(message.id)?.length&&<button className="compare-link" onClick={()=>setDialog({type:'compare',message})}>
                  답변 모아보기 · {byMessage.get(message.id)!.filter(j=>j.status==='succeeded').length}/{byMessage.get(message.id)!.length} ↗</button>}
                {byMessage.get(message.id)?.map(job =>
                  <JobRow key={job.id} job={job} cancel={cancel} manual={manual} retry={() => retry(message, job)}/>)}</div>
            </article>
          </div>)}</>}
        {room && thread && tab === 'tasks' && <WorkBoard key={room.id} tasks={taskRows} edit={taskEdit}
          create={()=>setDialog({ type: 'task' })} extra={task=>byTask.get(task.id)?.map(job =>
            <JobRow key={job.id} job={job} cancel={cancel} manual={manual}/>)}>
          <LocalRoom room={room} messages={thread.messages} target={localTarget?.roomId === room.id ? localTarget : undefined}
            refreshBoard={() => void loadRoom(room.id).catch(report)} openSource={openSource}/>
        </WorkBoard>}
        {room && thread && tab === 'files' && <>
          <div className="section-title"><h2>공유 파일</h2><button className="primary" disabled={busy} onClick={() => pickFiles.current?.click()}><Plus size={16}/> 파일 올리기</button></div>
          <p className="file-period">{shared.expanded ? '이전 파일 포함' : '최근 24시간'} · 파일 {groups.size}개 · {shared.files.length}개 버전</p>
          {!groups.size && <Empty>{thread.fileNext ? '최근 24시간에 공유된 파일이 없습니다.' : '이 방에 공유된 파일이 없습니다.'}</Empty>}
          <div className="file-list">{Array.from(groups.values(), versions => <FileCard key={versions[0].artifactId}
            file={versions[0]} versions={versions} revise={file => setDialog({ type: 'version', file })}
            attach={file => {
              messageKey.current = undefined
              setAttached(list => Array.from(new Map([...list, file].map(item => [item.artifactVersionId, item])).values()).slice(0, 20))
              setTab('chat')
            }}/>)}</div>
          {shared.controls}</>}
      </div>
      {room && tab === 'chat' && showLatest && <div className="jump-latest">
        <button type="button" onClick={jumpLatest}><ArrowDownToLine size={16}/>맨 끝 글로</button>
      </div>}
      <input type="file" multiple ref={pickFiles} hidden onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''
        if (files.length) void addFiles(files)
      }}/>
      {room && tab === 'chat' && selection && <ExportBar title={room.title} messages={selected} scope={scope}
        missing={!!missingSelection} verify={verifyExport} verifying={verifying}
        clear={() => setSelection(new Set())} close={() => setSelection(undefined)}
        assign={()=>verifyExport(list=>assign(list))} summarize={verified => setDialog({ type: 'minutes', verified })}/>}
      {room&&tab==='chat'&&!selection&&!busy&&queue.length>0&&<Recovery key={queue[0].payload.clientMsgId}
        posts={queue} done={clearPending} discard={p=>clearPending(p)}/>}
      {room && tab === 'chat' && <form hidden={!!selection} className="composer" onSubmit={event => void send(event)}>
        {showEmoji && <div className="emoji-list" aria-label="기본 이모지">
          {chatEmoji.map(emoji => <button key={emoji} type="button" aria-label={emoji + ' 입력'} onClick={() => insertEmoji(emoji)}>{emoji}</button>)}
        </div>}
        {showMention && <div className="mention-popover" aria-label="호출할 에이전트">
          <div className="section-title"><strong>호출할 에이전트</strong><button className="icon" type="button" aria-label="호출 목록 닫기" onClick={() => setShowMention(false)}><X size={15}/></button></div>
          {!thread?.agents.some(agent => agent.enabled) && <p className="secondary">호출 가능한 에이전트가 없습니다.</p>}
          {thread?.agents.filter(agent => agent.enabled).map(agent => <button key={agent.id} type="button" className="nav-button" aria-pressed={mentions.includes(agent.id)}
            onClick={() => {
              messageKey.current = undefined
              setMentions(items => items.includes(agent.id) ? items.filter(id => id !== agent.id) : [...items, agent.id])
            }}><Avatar name={agent.name} identity={agent.id}/><span>{agent.name} <code className="agent-handle">@{agent.id}</code> · {modes[agent.mode]}{agent.verification === 'mock' && ' · mock'}</span>
            {mentions.includes(agent.id) && <Check size={15}/>}</button>)}</div>}
        <div className="compose-box">
          {replyTo && <div className="compose-reply" key={replyTo.id}>
            <Reply size={15}/><span>{displayName(replyTo)}에게 답글</span>
            <button className="icon" type="button" aria-label="답글 취소"
              onClick={() => { setReplyTo(undefined); messageKey.current = undefined }}><X size={15}/></button>
            {replyTo.senderType === 'agent' && !canCallAuthor && <span>작성자 호출 불가</span>}
            {canCallAuthor && !skipAuthor && !mentions.includes(replyTo.senderId) &&
              <span className="chip">자동 호출 @{replyTo.senderId}</span>}
            {(!mentions.length || (canCallAuthor && !mentions.includes(replyTo.senderId))) &&
              <label className="comment-only">
                <input type="checkbox" name="commentOnly" disabled={busy} checked={skipAuthor}
                  onChange={event => { setSkipAuthor(event.target.checked); messageKey.current = undefined }}/>
                {mentions.length ? '선택한 비서만 호출' : '호출 없이 답글'}
              </label>}
          </div>}
          {(mentions.length > 0 || attached.length > 0) && <div className="selections">
            {mentions.map(id => <button type="button" className="chip selection" key={id} onClick={() => {
              messageKey.current = undefined; setMentions(values => values.filter(value => value !== id))
            }}>@{thread?.agents.find(agent => agent.id === id)?.name ?? id}<X size={13}/></button>)}
            {attached.map(file => <button type="button" className="chip selection" key={file.artifactVersionId}
              onClick={() => { setAttached(items => items.filter(item => item !== file)); messageKey.current = undefined }}>
              <Paperclip size={13}/>{file.name}<X size={13}/></button>)}</div>}
          <textarea ref={composer} aria-label="메시지" value={draft} maxLength={16000} placeholder="메시지를 입력하세요"
            onChange={event => { setDraft(event.target.value); messageKey.current = undefined }}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                event.preventDefault(); event.currentTarget.form?.requestSubmit()
              }
            }}/>
          <div className="compose-actions">
            <button type="button" disabled={busy} onClick={() => pickFiles.current?.click()}><Paperclip size={16}/>첨부</button>
            <button type="button" aria-expanded={showMention} onClick={() => setShowMention(value => !value)}><AtSign size={16}/>호출</button>
            <button type="button" aria-expanded={showEmoji} aria-label="이모지 입력" onClick={() => setShowEmoji(value => !value)}><Smile size={16}/></button>
            <button type="button" onClick={() => setDialog({ type: 'task' })}><Plus size={16}/>작업</button>
            <button className="primary send" disabled={busy || queue.some(p=>p.payload.clientMsgId===messageKey.current) || (!draft.trim() && !attached.length)} type="submit">
              {busy ? '처리 중' : '전송'}<Send size={16}/></button>
          </div>
        </div>
      </form>}
    </main>
    <aside className={'inspector ' + (drawer === 'info' ? 'shown' : '')} aria-label="방 정보">
      <div className="section-title"><h2><UsersRound size={17}/> 참여 에이전트</h2>
        {room && <button className="icon" aria-label="참여 에이전트 설정" onClick={() => setDialog({ type: 'members' })}><Plus size={17}/></button>}
        <button className="icon inspector-toggle" aria-label="방 정보 닫기" onClick={() => setDrawer(null)}><X size={18}/></button></div>
      <AgentList agents={thread?.agents ?? []}/>
      {room && <PendingCalls calls={pending} messages={visibleMessages} open={id => {
        setDrawer(null)
        void openSource(id)
      }}/>}
      <section className="inspector-section"><div className="section-title"><h2><ClipboardList size={16}/> 작업 현황</h2>
        {room && <button className="text-button" onClick={() => { setTab('tasks'); setDrawer(null) }}>전체 보기</button>}</div>
        {taskRows.length ? taskRows.slice(0, 4).map(task => <WorkCard key={task.id} task={task} edit={taskEdit}/>)
          : <p className="secondary">등록된 작업이 없습니다.</p>}</section>
      <button className="policy-card" onClick={() => setDialog({ type: 'policy' })}><CircleHelp size={17}/><span><strong>실행 정책</strong>
        <span className="secondary">선택한 에이전트에게 검토·작성을 요청합니다.</span></span></button>
    </aside>
    {dialog && <Modal title={titles[dialog.type]} close={close}>
      {update}
      {dialog.type==='desk'&&<RoomDesk key={roomId} roomId={roomId} source={dialog.message} posts={queue}
        recover={p=>{refreshPosts([p,...pendingQueue.filter(x=>x!==p)]);setTab('chat');close()}}
        jump={id=>{close();setTab('chat');stick.current=false;requestAnimationFrame(()=>void openSource(id))}}/>}
      {(dialog.type==='progress'||dialog.type==='compare')&&thread&&<RoomProgress key={roomId+dialog.type}
        roomId={roomId} thread={thread} source={dialog.compareId??dialog.message?.id} compare={compareId=>setDialog({type:'compare',compareId})} card={taskEdit} assign={assign}
        jump={id=>{close();setTab('chat');stick.current=false;requestAnimationFrame(()=>void openSource(id))}}
        retry={(m,agentId)=>{
          if(latestRoom.current!==roomId)return
          if(draft||attached.length||mentions.length||replyTo){close();setError('작성 중인 글을 먼저 정리해 주세요.');return}
          close();setSelection(undefined);retry(m,{agentId})
        }}/>}
      {dialog.type === 'minutes' && room && dialog.verified && <Minutes assign={m=>verifyExport(list=>assign(list.filter(x=>x.id===m.id)))} title={room.title} messages={dialog.verified} scope={scope}
        missing={!!missingSelection} verify={verifyExport} verifying={verifying}
        jump={id => { close(); requestAnimationFrame(() => void openSource(id)) }}/>}
      {dialog.type === 'source' && dialog.message && <div className="source-message">
        <strong>{dialog.message.senderName}</strong>
        <div className="message-text">{dialog.message.deletedAt ? '삭제된 메시지입니다.' : dialog.message.body}</div>
        {dialog.message.attachments.map(file => <FileCard key={file.artifactVersionId} file={file}/>)}
      </div>}
      {dialog.type === 'image' && dialog.file && <img className="image-full" src={dialog.file.previewUrl ?? undefined} alt={dialog.file.name}/>}
      {(dialog.type === 'edit' || dialog.type === 'delete') && dialog.message && <Form
        submit={dialog.type === 'edit' ? '저장' : '삭제'} onSubmit={async data => {
          const id = dialog.message!.id
          await api('/rooms/' + roomId + '/messages/' + id, { method: dialog.type === 'edit' ? 'PATCH' : 'DELETE',
            key: crypto.randomUUID(), data: dialog.type === 'edit' ? { body: data.get('body') } : undefined })
          await Promise.all([loadRoom(roomId), refreshOlderMessage(roomId, id)]); close()
        }}>
        {dialog.type === 'edit' ? <label className="field"><span>메시지</span>
          <textarea name="body" required maxLength={16000} defaultValue={dialog.message.body}/></label>
          : <p>이 글의 본문과 첨부 표시를 채팅에서 삭제합니다.</p>}
      </Form>}
      {dialog.type === 'project' && <Form submit="만들기" onSubmit={async data => {
        await api('/projects', { method: 'POST', data: { name: data.get('name'), slug: data.get('slug'), description: data.get('description') || undefined } })
        await loadWorkspace(); setTab('home'); close()
      }}><Field label="프로젝트 이름" name="name" required maxLength={200}/><Field label="주소 식별자" name="slug" required pattern="[a-z0-9][a-z0-9\-]{1,62}" placeholder="예: booksummary"/>
        <Field label="개요" name="description" maxLength={2000}/></Form>}
      {dialog.type === 'room' && <Form submit="만들기" onSubmit={async data => {
        const created = await api<{ id: string }>('/projects/' + dialog.projectId + '/rooms', { method: 'POST',
          data: { title: data.get('title'), kind: data.get('kind'), agentIds: data.getAll('agents') } })
        await loadWorkspace(); selectRoom(created.id); close()
      }}><Field label="방 이름" name="title" required maxLength={200}/><label className="field"><span>유형</span><select name="kind">
        <option value="project">프로젝트 방</option><option value="dm">개인 채팅</option></select></label>
        <MemberFields list={workspace?.agents.filter(agent => agent.enabled) ?? []}/></Form>}
      {dialog.type === 'members' && <Form submit="저장" onSubmit={async data => {
        await api('/rooms/' + roomId + '/members', { method: 'PUT', data: { agentIds: data.getAll('agents') } })
        await loadRoom(roomId); close()
      }}><MemberFields list={workspace?.agents ?? []} selected={thread?.agents.map(agent => agent.id)}/></Form>}
      {dialog.type === 'task' && thread && !selectedTask && <WorkEditor roomId={roomId} thread={thread}
        user={account} attached={attached} source={dialog.message} references={dialog.references} comparison={dialog.comparison} openExisting={taskEdit} done={finishWork}/>}
      {dialog.type === 'task' && selectedTask && (selectedTask.permission
        ? <WorkDetail key={selectedTask.id} task={selectedTask} roomId={roomId} done={finishWork}
          openCard={id=>{const target=taskRows.find(t=>t.id===id);if(target) taskEdit(target)}} jump={id=>{
          close(); setDrawer(null); setTab('chat'); stick.current=false; requestAnimationFrame(()=>void openSource(id))
        }}/>
        : <Form submit="저장" onSubmit={async data => {
          await api('/rooms/'+roomId+'/tasks/'+selectedTask.id, { method:'PATCH', data:{status:data.get('status'),nextAction:data.get('nextAction')} })
          await finishWork()
        }}><h3>{selectedTask.title}</h3><label className="field"><span>상태</span><select name="status" defaultValue={selectedTask.status}>
          {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="field"><span>다음 할 일</span><textarea name="nextAction" rows={3} defaultValue={selectedTask.nextAction ?? ''} maxLength={500}/></label></Form>)}
      {dialog.type === 'manual' && dialog.job && <Form submit="결과 대신 올리기" onSubmit={async data => {
        const file = data.get('file') as File
        const attachments = file.size ? [(await (await uploadFile(roomId, file)).finalize()).artifactVersionId] : []
        await api('/jobs/' + dialog.job!.id + '/manual', { method: 'POST', key: crypto.randomUUID(), data: { body: data.get('result'), attachments } })
        await loadRoom(roomId); close()
      }}><p>{dialog.job.agentName}에게 요청을 전달하고 결과를 이 방에 올립니다.</p>
        <button className="outline" type="button" onClick={() => void api<{ job: { instruction: string }; inputFiles: FileVersion[] }>(
          '/jobs/' + dialog.job!.id + '/manual').then(async context => {
          const files = context.inputFiles.map(file => file.name + ' · v' + file.version + ' · SHA ' + file.sha256).join('\n')
          await navigator.clipboard.writeText(context.job.instruction + (files ? '\n\n참조 파일\n' + files : ''))
          setNotice('요청문을 복사했습니다.')
        }).catch(report)}>요청문 복사</button>
        <label className="field"><span>응답 내용</span><textarea name="result" rows={4} maxLength={16000}/></label><Field label="응답 파일" name="file" type="file"/>
      </Form>}
      {dialog.type === 'version' && dialog.file &&
        <Revision roomId={roomId} file={dialog.file} done={async () => { await loadRoom(roomId); close() }}/>}
      {dialog.type === 'notifications' && <Notifications/>}
      {dialog.type === 'policy' && <p>작업 카드에서 검토·답변, 파일 제작, 외부 작업 초안을 선택합니다. 원글과 첨부는 참고 자료입니다. 결과 승인은 카드만 완료하며 외부 발송, 푸시, 배포를 실행하지 않습니다. 비서의 외부 접근 권한은 각 실행 환경에서 제한하세요.</p>}
    </Modal>}
  </div>
}
function Revision({ roomId, file, done }: { roomId: string; file: FileVersion; done: () => Promise<void> }) {
  const [conflict, setConflict] = useState<{ version: number; file?: FileVersion }>()
  const staged = useRef<Awaited<ReturnType<typeof uploadFile>> | undefined>(undefined)
  async function finalize(version: number) {
    try {
      await staged.current!.finalize({ artifactId: file.artifactId, baseVersion: version })
      await done()
    } catch (error) {
      if (!(error instanceof ApiError && error.data.currentVersion)) throw error
      const currentVersion = error.data.currentVersion
      const current = await api<Thread>('/rooms/' + roomId + '/messages')
      setConflict({ version: currentVersion, file: current.files.find(item => item.artifactId === file.artifactId && item.version === currentVersion) })
    }
  }
  return <Form submit={conflict ? '최신 v' + conflict.version + ' 기준으로 올리기' : 'v' + file.version + '의 수정본 올리기'}
    onSubmit={async data => {
      if (!conflict) staged.current = await uploadFile(roomId, data.get('file') as File)
      await finalize(conflict?.version ?? file.version)
    }}><p>{file.name}</p>{conflict ? <p className="error">다른 수정본이 먼저 반영됐습니다. {conflict.file &&
      <a href={'/api/v1/files/' + conflict.file.artifactVersionId}>최신 v{conflict.version} 받기</a>}</p>
    : <Field label="수정 파일" name="file" type="file" required/>}</Form>
}
function App() {
  const [account, setAccount] = useState<User | null>(null)
  const [ready, setReady] = useState(false)
  const [failure, setFailure] = useState('')
  const begin = useCallback(() => {
    setReady(false); setFailure('')
    void authenticate('bootstrap').then(user => { setAccount(user); setReady(true) }, error => setFailure(errorText(error)))
  }, [])
  useEffect(begin, [begin])
  if (failure) return <main className="login"><div className="login-panel"><Brand/><p className="error" role="alert">{failure}</p>
    <button className="primary" onClick={begin}>다시 연결</button></div></main>
  if (account && location.pathname === '/memory') return <MemoryOverview/>
  return account ? <WorkspaceView account={account} logout={begin}/> : <Login ready={ready} enter={setAccount}/>
}
createRoot(document.getElementById('root')!).render(<App/>)
