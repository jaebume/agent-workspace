import type { Reaction, ReplySource } from '../shared/chat.js'

export type User = { id: string; displayName: string }
export type Project = { id: string; slug: string; name: string; description: string }
export type Room = { id: string; projectId: string; title: string; kind: string }
export type Agent = { id: string; name: string; mode: string; verification: string; status: string; enabled: number; scheduleHint: string | null }
export type FileVersion = { artifactVersionId: string; artifactId: string; name: string; version: number; currentVersion: number;
  sha256: string; sizeBytes: number; mime: string; previewUrl?: string | null }
export type Message = { id: string; roomSeq: string; senderType: string; senderName: string; senderId: string;
  verification?: string; body: string; createdAt: string; editedAt: string | null; deletedAt: string | null;
  replyToId: string | null; replyTo: ReplySource | null; attachments: FileVersion[]; reactions: Reaction[] }
export type Job = { id: string; messageId: string | null; taskId: string | null; agentId: string; agentName: string;
  mode: string; verification: string; status: string; scheduleHint: string | null; expiresAt: string | null; progress: string | null; detail: string | null }
export type Task = { id: string; title: string; status: string; nextAction: string; assigneeName: string }
export type Workspace = { cursor: string; projects: Project[]; rooms: Room[]; agents: Agent[] }
export type Thread = { messages: Message[]; agents: Agent[]; jobs: Job[]; tasks: Task[]; files: FileVersion[]; before: string | null }
export type Auth = { user: User | null; csrf: string }

const labels: Record<string, string> = {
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
export function dateTime(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', ...options }).format(new Date(date))
}
export function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 ** 2).toFixed(1) + ' MB'
}
