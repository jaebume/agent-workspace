import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { collaborationReader, saveBridgeState } from './collaboration.js'
import type { Brief, Handoff, WorkReport } from '../src/shared/work.js'
import { blockedReply } from '../src/shared/work.js'

export type InputFile = { artifactVersionId: string; name: string; sha256: string; sizeBytes: number; mime: string; untrusted: true }
export type Context = {
  job: { jobId: string; taskId?: string; work?: Brief; handoff?:Handoff; instruction: string
    constraints: { readOnly: boolean; permission?: Brief['permission']; timeoutSec: number; memoryWrite?: 'private' | 'none' } }
  room: { roomId: string; title: string }
  project: { name: string }
  recentMessages: unknown[]
  inputFiles: InputFile[]
  policyPreamble: string
}
export type RuntimeResult = { delegate?:boolean; outcome?: 'succeeded' | 'blocked'; reply: string; files?: { filename: string; mime: string; bytes: Buffer }[]; providerRunId?: string; report?: WorkReport }
export interface Runtime {
  type: 'openclaw' | 'http_bridge' | 'mock' | 'windows-review'
  reviewSha?: string
  isolated?: boolean
  probe(): Promise<{ name: string; version: string }>
  supportsExecutor?: (executor: Brief['executor']) => boolean
  invoke(context: Context, files: (InputFile & { path: string })[], directory: string, signal: AbortSignal,
    register: (externalRunId: string) => Promise<void>): Promise<RuntimeResult>
  cancel?: () => Promise<boolean>
}
type Claim = { runId: string; attempt: number; leaseToken: string; context: Context }
type Hello = { agentId: string; deliveryMode: 'realtime' | 'scheduled'; config: { heartbeatSec: number; maxUploadMb: number } }

class BridgeError extends Error {
  constructor(public status: number, public code: string, public retryAfter: number) { super(code) }
}
function serverUrl() {
  const url = new URL(process.env.AW_WORKSPACE_URL ?? '')
  if (url.href !== url.origin + '/' || (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw Error('AW_WORKSPACE_URL must be an HTTPS origin')
  }
  return url
}
async function workspaceToken() {
  const token = (process.env.AW_AGENT_TOKEN_FILE
    ? await readFile(process.env.AW_AGENT_TOKEN_FILE, 'utf8') : process.env.AW_AGENT_TOKEN)?.trim()
  if (!token?.startsWith('aw_')) throw Error('Workspace agent token required')
  return token
}
export async function runBridge(runtime: Runtime) {
  const origin = serverUrl()
  const token = await workspaceToken()
  const exit = new AbortController()
  process.once('SIGTERM', () => exit.abort())
  process.once('SIGINT', () => exit.abort())
  async function request(path: string, options: { method?: string; json?: unknown; body?: Buffer; lease?: string; signal?: AbortSignal; key?: string } = {}) {
    const key = options.key ?? randomUUID()
    const headers = new Headers({ Authorization: 'Bearer ' + token, 'User-Agent': 'aw-bridge/0.3.3 (' + runtime.type + ')' })
    if (options.method === 'POST' || (options.method === 'PUT' && options.json !== undefined)) headers.set('Idempotency-Key', key)
    if (options.lease) headers.set('X-Lease-Token', options.lease)
    if (options.json !== undefined) headers.set('Content-Type', 'application/json')
    if (options.body) headers.set('Content-Type', 'application/octet-stream')
    const alive = options.signal ?? exit.signal
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(new URL('/api/v1/agent' + path, origin), {
          headers, method: options.method ?? 'GET', redirect: 'error',
          body: options.body ? new Uint8Array(options.body) : options.json === undefined ? undefined : JSON.stringify(options.json),
          signal: AbortSignal.any([alive, AbortSignal.timeout(options.body || path.includes('/files/') ? 300000 : 40000)]),
        })
        if (!response.ok) {
          const problem = await response.json().catch(() => ({})) as { code?: string }
          throw new BridgeError(response.status, problem.code ?? 'http_error', Number(response.headers.get('retry-after')) || 0)
        }
        return response
      } catch (error) {
        const recoverable = !(error instanceof BridgeError) || error.status >= 500 || error.status === 429 || error.code === 'idempotency_in_progress'
        if (alive.aborted || !recoverable || attempt >= 5) throw error
        await delay(Math.max(error instanceof BridgeError ? error.retryAfter * 1000 : 0,
          1000 * 2 ** attempt + Math.random() * 250), undefined, { signal: alive })
      }
    }
  }
  async function post<T>(path: string, json: unknown, lease?: string, signal?: AbortSignal) {
    return (await request(path, { method: 'POST', json, lease, signal })).json() as Promise<T>
  }
  const runtimeInfo = await runtime.probe()
  const windows = runtime.type === 'windows-review'
  if (windows && !runtime.reviewSha) throw Error('No review source')
  const hello: Hello = windows ? {agentId:'reviewbot',deliveryMode:'realtime',config:{heartbeatSec:30,maxUploadMb:1}}
    : await post<Hello>('/hello', { bridgeVersion: '0.3.3', adapterType: runtime.type,
    capabilities: ['chat', 'file_read', 'file_write', ...runtime.cancel ? ['cancel'] : []], runtimeInfo })
  if (process.env.AW_EXPECTED_AGENT_ID && hello.agentId !== process.env.AW_EXPECTED_AGENT_ID) throw Error('Unexpected workspace agent')
  const collaborationDir = windows ? undefined : process.env.AW_COLLABORATION_STATE_DIR
  const resultDir = windows ? undefined : process.env.AW_RESULT_CACHE_DIR
  if (resultDir) await mkdir(resultDir, { mode: 0o700, recursive: true })
  const scan = collaborationDir && hello.deliveryMode === 'realtime'
    ? await collaborationReader(collaborationDir, hello.agentId, request) : undefined
  let nextScan = 0
  console.log(JSON.stringify({ event: 'hello', agent: hello.agentId, adapter: runtime.type, mode: hello.deliveryMode, version: runtimeInfo.version }))
  async function execute(claim: Claim) {
    const prefix = '/runs/' + claim.runId
    const temp = await mkdtemp(join(process.env.AW_BRIDGE_WORK_ROOT ?? tmpdir(), 'agent-workspace-run-'))
    const work = claim.context.job.work
    const external = work && work.executor !== 'agent'
    const cachePath = !external && resultDir && /^[0-9a-f-]{36}$/i.test(claim.context.job.jobId)
      ? join(resultDir, claim.context.job.jobId + (claim.context.job.handoff ? '-returned' : '') + '.json') : undefined
    const running = new AbortController()
    const heart = new AbortController()
    const signal = AbortSignal.any([exit.signal, running.signal])
    let cancelled = false
    let leaseLost = false
    let supported = false
    const heartbeat = async () => {
      try {
        while (!heart.signal.aborted) {
          await delay(hello.config.heartbeatSec * 1000, undefined, { signal: heart.signal })
          const status = await post<{ cancelRequested: boolean }>(prefix + '/heartbeat', {}, claim.leaseToken,
            AbortSignal.any([exit.signal, heart.signal]))
          if (status.cancelRequested) {
            cancelled = true
            running.abort()
            supported = await runtime.cancel?.().catch(() => false) ?? false
            break
          }
        }
      } catch (error) {
        if (!heart.signal.aborted && !exit.signal.aborted) {
          leaseLost = true
          running.abort()
          await runtime.cancel?.().catch(() => false)
          console.warn(JSON.stringify({ event: 'heartbeat_failed', runId: claim.runId, code: error instanceof BridgeError ? error.code : 'network' }))
        }
      }
    }
    const pulses = heartbeat()
    let completion: object | undefined
    let externalRunId: string | undefined
    async function register(id: string) {
      if (!external || externalRunId) throw Error('Invalid execution registration')
      const status = await post<{ cancelRequested: boolean; externalRunId: string }>(prefix + '/heartbeat',
        { externalRunId: id, progress: '외부 실행 접수' }, claim.leaseToken, signal)
      if (status.cancelRequested) throw new BridgeError(409, 'cancel_requested', 0)
      if (status.externalRunId !== id) throw Error('Registration mismatch')
      externalRunId = id
    }
    let failureCode = 'runtime_error'
    let reason: string | undefined
    try {
      if (windows) {
        const follow=work?.followUp
        const manifest=follow?[{id:follow.reportId,sha256:follow.reportSha256},...follow.designs??[]]:[]
        const incoming=claim.context.inputFiles
        if (!work?.source || work.source.sha256!==runtime.reviewSha || work.permission!=='artifact_write' ||
            work.executor!=='codex' || incoming.length!==manifest.length || manifest.length>20 ||
            new Set(manifest.map(item=>item.id)).size!==manifest.length) throw Error('Unexpected job')
        // Database order is not a contract. Select the approved report first, then the designs.
        claim.context.inputFiles=manifest.map(({id,sha256})=>{
          const file=incoming.find(f=>f.artifactVersionId===id)
          if (!file || file.sha256!==sha256 || file.mime!=='text/markdown') throw Error('Unexpected review input')
          return file
        })
        if (claim.context.inputFiles.slice(1).reduce((n,f)=>n+f.sizeBytes,0)>65536) throw Error('Design too large')
      }
      if (external && !runtime.supportsExecutor?.(work.executor)) {
        failureCode = 'executor_unavailable'
        throw Error(failureCode)
      }
      if (!claim.context.job.constraints.readOnly) throw Error('Read-only constraint required')
      const inputs = []
      for (const [index, file] of claim.context.inputFiles.entries()) {
        const extension = extname(file.name).toLowerCase()
        const path = join(temp, 'input-' + (index + 1) + (/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ''))
        const response = await request(prefix + '/files/' + file.artifactVersionId, { lease: claim.leaseToken, signal })
        if (!response.body || response.headers.get('x-content-sha256') !== file.sha256) throw Error('Input metadata mismatch')
        const hash = createHash('sha256')
        let received = 0
        await pipeline(Readable.from(response.body), new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            received += chunk.length
            if (received > file.sizeBytes) { callback(Error('Input size exceeded')); return }
            hash.update(chunk); callback(null, chunk)
          },
        }), createWriteStream(path, { mode: 0o600, flags: 'wx' }), { signal })
        if (received !== file.sizeBytes || hash.digest('hex') !== file.sha256) throw Error('Input SHA mismatch')
        inputs.push({ ...file, path })
      }
      const cached = cachePath ? await readFile(cachePath, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      }) : undefined
      let result: RuntimeResult
      if (cached) {
        const saved = JSON.parse(cached) as Omit<RuntimeResult, 'files'> & { files?: { filename: string; mime: string; data: string }[] }
        result = { ...saved, files: saved.files?.map(({ data, ...file }) => ({ ...file, bytes: Buffer.from(data, 'base64') })) }
      } else {
        result = await runtime.invoke(claim.context, inputs, temp, signal, register)
        if (external && !externalRunId) throw Error('Missing external run ID')
        if (cachePath && !result.delegate) await saveBridgeState(cachePath, { ...result,
          files: result.files?.map(({ bytes, ...file }) => ({ ...file, data: bytes.toString('base64') })) })
      }
      if(result.delegate) {
        const d=work?.delegation
        if (!d || d.mode!=='assist' || claim.context.job.handoff || external || result.outcome==='blocked') throw Error('unexpected delegation')
        const transfer=await post<Handoff>(prefix+'/delegate',{assigneeId:d.agentId,criteria:d.criteria,permission:d.permission,
          attachments:inputs.map(f=>f.artifactVersionId)},claim.leaseToken,signal)
        console.log(JSON.stringify({event:'delegated',jobId:claim.context.job.jobId,childJobId:transfer.jobId}))
        heart.abort()
        await pulses
        await rm(temp,{force:true,recursive:true})
        return
      }
      if (result.outcome === 'blocked' || (work && result.outcome === undefined && !result.report &&
          !result.files?.length && blockedReply(result.reply))) {
        reason = result.reply.slice(0,200) || '실행이 차단됐습니다.'
        throw Error('blocked')
      }
      if (work?.permission === 'artifact_write' && !result.files?.length) {
        failureCode = 'artifact_required'
        throw Error(failureCode)
      }
      const attachments: string[] = []
      for (const file of work?.permission === 'read_only' ? [] : result.files ?? []) {
        if (file.bytes.length > hello.config.maxUploadMb * 1024 * 1024) throw Error('Result file too large')
        const upload = await post<{ uploadId: string }>('/uploads', {
          runId: claim.runId, filename: file.filename, mime: file.mime, sizeBytes: file.bytes.length,
          sha256: createHash('sha256').update(file.bytes).digest('hex'),
        }, claim.leaseToken, signal)
        await request('/uploads/' + upload.uploadId + '/content', { method: 'PUT', body: file.bytes, lease: claim.leaseToken, signal })
        const version = await post<{ artifactVersionId: string; sha256: string }>('/uploads/' + upload.uploadId + '/finalize', {}, claim.leaseToken, signal)
        if (version.sha256 !== createHash('sha256').update(file.bytes).digest('hex')) throw Error('File mismatch')
        attachments.push(version.artifactVersionId)
        console.log(JSON.stringify({ event: 'file', runId: claim.runId, versionId: version.artifactVersionId, sha256: version.sha256 }))
      }
      completion = { outcome: 'succeeded', reply: { body: result.reply.slice(0, 16000), attachments },
        usage: { known: false }, providerRunId: result.providerRunId, externalRunId, report: work ? result.report : undefined }
    } catch (error) {
      if (error instanceof BridgeError && error.code === 'cancel_requested') cancelled = true
      if (error instanceof BridgeError && error.code === 'lease_lost') leaseLost = true
      if (error instanceof Error && error.name === 'ReviewBlocked') reason = error.message.slice(0,200)
      const blocked = work && (reason || failureCode !== 'runtime_error' || windows)
      completion = { outcome: blocked ? 'blocked' : 'failed', error: { code: failureCode,
        detail: reason || (windows ? 'Windows 리뷰가 중단됐습니다. 기존 실행 ID와 연결 상태를 확인하세요.' :
          failureCode === 'artifact_required' ? '필수 결과 파일이 누락됐습니다.' : undefined) }, usage: { known: false } }
    }
    try {
      if (leaseLost || exit.signal.aborted) return
      if (cancelled) {
        await pulses
        completion = { outcome: 'cancelled', usage: { known: false }, ...(supported ? {} : { detail: 'runtime_cancel_unsupported' }) }
      }
      let result
      try {
        result = await post<{ messageId: string | null; status: string }>(prefix + '/complete', completion, claim.leaseToken)
      } catch (error) {
        if (!(error instanceof BridgeError && error.code === 'cancel_requested')) throw error
        result = await post<{ messageId: string | null; status: string }>(prefix + '/complete', {
          outcome: 'cancelled', detail: 'runtime_cancel_unsupported', usage: { known: false },
        }, claim.leaseToken)
      }
      console.log(JSON.stringify({ event: 'complete', runId: claim.runId, jobId: claim.context.job.jobId,
        status: result.status, messageId: result.messageId }))
      if (cachePath && (result.messageId || ['succeeded', 'cancelled', 'failed'].includes(result.status))) await rm(cachePath, { force: true })
    } finally {
      heart.abort()
      await pulses
      await rm(temp, { force: true, recursive: true })
    }
  }
  while (!exit.signal.aborted) {
    const scheduled = hello.deliveryMode === 'scheduled'
    try {
      const params = new URLSearchParams({wait:scheduled ? '0':'25'})
      if (windows) params.set('reviewSha',runtime.reviewSha!)
      if (windows && runtime.isolated) params.set('capability','test:isolated')
      const executors = (['codex','claude','herdr'] as const).filter(key=>runtime.supportsExecutor?.(key))
      if (!windows && executors.length) params.set('executors',['agent',...executors].join(','))
      const response = await request('/inbox?' + params)
      if (response.status === 204) {
        if (scheduled) break
        if (scan && Date.now() >= nextScan) {
          nextScan = Date.now() + 60000
          try { await scan() } catch (error) {
            if (!exit.signal.aborted) console.warn(JSON.stringify({ event: 'collaboration_retry',
              code: error instanceof BridgeError ? error.code : 'local_or_network_error' }))
          }
        }
        continue
      }
      const ready = await response.json() as { jobs: { jobId: string; executor?:string }[] }
      let claimed = false
      for (const job of ready.jobs) {
        try {
          const claim = await post<Claim>('/jobs/' + job.jobId + '/claim', windows && runtime.isolated
            ? {capability:'test:isolated',reviewSha:runtime.reviewSha}
            : !windows && job.executor && job.executor!=='agent' ? {executor:job.executor} : {})
          claimed = true
          await execute(claim)
        } catch (error) {
          if (error instanceof BridgeError && [404, 409].includes(error.status)) continue
          throw error
        }
      }
      if (!claimed) { if (scheduled) break; await delay(1500, undefined, { signal: exit.signal }) }
    } catch (error) {
      if (exit.signal.aborted) break
      if (scheduled || (error instanceof BridgeError && [400, 401, 403].includes(error.status))) throw error
      console.warn(JSON.stringify({ event: 'poll_retry', code: error instanceof BridgeError ? error.code : 'network' }))
      await delay(5000, undefined, { signal: exit.signal }).catch(() => {})
    }
  }
}

export function safeStart(runtime: Runtime) {
  void runBridge(runtime).catch(error => {
    console.error(JSON.stringify({ event: 'bridge_stopped', code: error instanceof BridgeError ? error.code : 'startup_or_runtime_error' }))
    process.exitCode = 1
  })
}
