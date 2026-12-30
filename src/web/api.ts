import type { Reaction, ReplySource } from '../shared/chat.js'
import type { Brief, ReviewSource } from '../shared/work.js'

export type User = { id: string; displayName: string }
export type Project = { id: string; slug: string; name: string; description: string }
export type Room = { id: string; projectId: string; title: string; kind: string }
export type Agent = { id: string; name: string; adapter: string; mode: string; verification: string;
  capabilities?:Brief['requires']
  executors?: Brief['executor'][]; source?: ReviewSource
  status: string; enabled: number; canPost?: number; canUpload?: number; scheduleHint: string | null; lastSeenAt: string | null; roomReadAt?: string | null }
export type FileVersion = { artifactVersionId: string; artifactId: string; name: string; version: number; currentVersion: number;
  sha256: string; sizeBytes: number; mime: string; createdAt?: string; previewUrl?: string | null }
export type Message = { correctionId?:string;category?:string; id: string; roomSeq: string; senderType: string; senderName: string; senderId: string;
  verification?: string; body: string; createdAt: string; editedAt: string | null; deletedAt: string | null;
  replyToId: string | null; replyTo: ReplySource | null; attachments: FileVersion[]; reactions: Reaction[] }
export type Job = { id: string; messageId: string | null; taskId: string | null; agentId: string; agentName: string;
  mode: string; verification: string; status: string; messageRead: number; scheduleHint: string | null;
  expiresAt: string | null; progress: string | null; detail: string | null }
export type Task = { id: string; title: string; status: string; nextAction: string; assigneeName: string
  assigneeId?:string; localStatus?: string
  reviewCount?:number; reviewTotal?:number
  peerId?:string; handoffState?:string; parentTaskId?:string
  runError?: string
  jobId?: string; jobStatus?: string; externalRunId?: string; sourceMessageId?: string; resultMessageId?: string; permission?: Brief['permission']
  executor?: Brief['executor']; criteria?: string; decidedAt?: string; progress?: string; runId?: string }
export type Workspace = { serverVersion?: string; cursor: string; projects: Project[]; rooms: Room[]; agents: Agent[] }
export type FilePage = { files: FileVersion[]; fileNext?: string | null }
export type Thread = FilePage & { pendingCount?:number; messages: Message[]; agents: Agent[]; jobs: Job[]; tasks: Task[]; before: string | null }
export type Auth = { user: User | null; csrf: string }

const labels: Record<string, string> = {
  client_id_collision:'이미 다른 내용으로 전송된 글입니다. 원문을 확인하세요.',
  open_work_exists:'같은 요청의 작업 카드가 열려 있습니다. 기존 카드에서 진행 상황을 확인하세요.',
  reference_changed:'참고 글이 삭제되었거나 다른 방의 글입니다. 다시 선택해 주세요.',
  local_busy: '진행 중인 로컬 점검이 끝나면 다시 시도해 주세요.',
  link_changed: '폴더 연결이 바뀌었습니다. 현재 연결을 확인해 주세요.',
  device_offline: '연결된 PC에서 로컬 실행기를 시작해 주세요.',
  delegation_closed: '이미 인계했거나 실행이 종료된 작업입니다.', delegation_scope: '담당자와 다른 동료를 선택하고 원래 작업 범위 안에서 요청하세요.',
  source_mismatch:'배포 소스가 바뀌었습니다. 현재 연결된 소스를 다시 확인하세요.',
  desktop_read_only:'PC에서는 검토·답변만 사용할 수 있습니다.',
  file_scope_conflict:'결과 파일을 제출하려면 파일 제작을 선택하세요.', executor_unavailable:'실행기 연결을 확인하고 카드를 다시 열어 주세요.',
  review_scope:'Windows 리뷰는 배포 소스만 사용합니다. 파일 제작을 선택하고 입력 첨부를 해제하세요.',
  invalid_assignee: '이 작업을 수행할 수 있는 담당자를 선택하세요.', review_closed: '이미 검토가 끝났거나 아직 결과가 없습니다.',
  design_too_large: '동료의 Markdown 설계안은 모두 합쳐 64 KiB, 19개까지 전달할 수 있습니다.',
  brief_changed:'다른 화면에서 내용을 변경했습니다. 카드를 다시 열어 확인하세요.',
  invalid_panel:'중복되지 않는 검토자와 필요한 응답 수를 확인해 주세요.',
  brief_closed:'이미 접수되었거나 종료된 작업입니다. 변경 사항을 저장하지 않았습니다.',
  result_changed: '결과가 바뀌었습니다. 카드를 다시 열어 확인하세요.', managed_task: '실행 작업은 결과 검토 후 완료할 수 있습니다.',
  login_required: '다시 로그인해 주세요.', invalid_login: '계정, 비밀번호, 인증 코드를 확인해 주세요.',
  rate_limited: '요청이 많습니다. 잠시 후 다시 시도해 주세요.',
  empty_message: '메시지나 파일을 추가해 주세요.', unsupported_file_type: '지원하는 파일 형식인지 확인해 주세요.',
  file_too_large: '업로드 가능한 파일 크기를 초과했습니다.', invalid_origin: '작업실의 등록 주소에서 다시 접속해 주세요.',
  not_found: '항목을 찾을 수 없습니다.', invalid_request: '입력값을 확인해 주세요.', conflict: '같은 이름 또는 식별자가 이미 있습니다.',
  checksum_mismatch: '파일 체크섬이 일치하지 않습니다. 파일을 다시 선택해 주세요.',
}
export class ApiError extends Error {
  constructor(public status: number, public data: { code?: string; currentVersion?: number }) {
    super(labels[data.code ?? ''] ?? (data.code === 'version_conflict'
      ? '최신 버전이 v' + data.currentVersion + '으로 바뀌었습니다.' : '요청을 처리하지 못했습니다. 다시 시도해 주세요.'))
  }
}
let csrf = ''
type Options = { method?: string; data?: unknown; file?: File; key?: string; signal?: AbortSignal }
export async function api<T = void>(path: string, options: Options = {}): Promise<T> {
  const headers = new Headers()
  if (options.data !== undefined) headers.set('Content-Type', 'application/json')
  if (options.file) headers.set('Content-Type', 'application/octet-stream')
  if (options.method) headers.set('X-CSRF-Token', csrf)
  if (options.key) headers.set('Idempotency-Key', options.key)
  let response: Response
  try {
    response = await fetch('/api/v1' + path, {
      method: options.method, headers, signal: options.signal,
      body: options.file ?? (options.data === undefined ? undefined : JSON.stringify(options.data)),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new Error('서버에 연결할 수 없습니다. 연결 상태를 확인해 주세요.')
  }
  if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => ({})))
  if (response.status === 204) return undefined as T
  return response.json()
}
export async function authenticate(path: string, data?: unknown) {
  const auth = await api<Auth>('/auth/' + path, data ? { method: 'POST', data } : undefined)
  csrf = auth.csrf
  return auth.user
}
export async function uploadFile(roomId: string, file: File, base?: { artifactId: string; baseVersion: number }) {
  const { uploadId } = await api<{ uploadId: string }>('/uploads', {
    method: 'POST', key: crypto.randomUUID(),
    data: { roomId, filename: file.name, mime: file.type || 'application/octet-stream', sizeBytes: file.size },
  })
  await api('/uploads/' + uploadId + '/content', { method: 'PUT', file })
  return {
    finalize: (version = base) => api<FileVersion>('/uploads/' + uploadId + '/finalize', {
      method: 'POST', key: crypto.randomUUID(), data: version ?? {},
    }),
  }
}
export function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MB'
}
