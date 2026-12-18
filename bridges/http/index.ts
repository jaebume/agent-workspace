import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { safeStart } from '../client.js'
import type { Runtime } from '../client.js'
import { externalId, reportInput } from '../../src/api/work.js'

const origin = new URL(process.env.AW_RUNTIME_URL ?? '')
if (origin.href !== origin.origin + '/' || (origin.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(origin.hostname))) {
  throw Error('AW_RUNTIME_URL must be an HTTPS origin')
}
const runtimeToken = process.env.AW_RUNTIME_TOKEN_FILE ? (await readFile(process.env.AW_RUNTIME_TOKEN_FILE, 'utf8')).trim() : undefined
const headers = new Headers()
if (runtimeToken) headers.set('Authorization', 'Bearer ' + runtimeToken)
const resultSchema = z.strictObject({
  delegate:z.boolean().optional(),
  externalRunId: externalId.optional(),
  report: reportInput.optional(),
  reply: z.string().max(500000).default(''), providerRunId: z.string().max(200).optional(),
  files: z.array(z.strictObject({ filename: z.string().max(255), mime: z.string().max(127), dataBase64: z.base64() })).max(5).default([]),
})
const cap = 24 * 1024 * 1024
let available: string[] = []
const adapter: Runtime = {
  type: 'http_bridge',
  supportsExecutor: name => available.includes(name),
  async probe() {
    const response = await fetch(new URL('/health', origin), { headers, redirect: 'error', signal: AbortSignal.timeout(8000) })
    if (!response.ok) throw Error('Runtime health failed')
    const { executors, ...info } = z.strictObject({
      name: z.string().min(1).max(50), version: z.string().min(1).max(100),
      executors: z.array(z.enum(['codex','claude','herdr'])).max(3).default([]),
    }).parse(await response.json())
    available = executors
    return info
  },
  async invoke(context, files, _directory, signal, register) {
    if (files.reduce((total, file) => total + file.sizeBytes, 0) > cap) throw Error('HTTP runtime input limit exceeded')
    const requestHeaders = new Headers(headers)
    requestHeaders.set('Content-Type', 'application/json')
    requestHeaders.set('Idempotency-Key', context.job.jobId+(context.job.handoff?'-returned':''))
    const response = await fetch(new URL('/invoke', origin), {
      method: 'POST', headers: requestHeaders, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(context.job.constraints.timeoutSec * 1000)]),
      body: JSON.stringify({ ...context, inputFiles: await Promise.all(files.map(async ({ path, ...file }) =>
        ({ ...file, dataBase64: (await readFile(path)).toString('base64') }))) }),
    })
    if (!response.ok || !response.body) throw Error('Runtime invocation failed')
    let runId: string | undefined
    if (context.job.work && context.job.work.executor !== 'agent') {
      try {
        runId = externalId.parse(response.headers.get('X-External-Run-Id'))
        await register(runId)
      } catch (error) {
        await response.body.cancel().catch(() => {})
        throw error
      }
    }
    const buffers: Buffer[] = []
    let received = 0
    for await (const chunk of response.body) {
      received += chunk.length
      if (received > 2 * cap) throw Error('Runtime output limit exceeded')
      buffers.push(Buffer.from(chunk))
    }
    const result = resultSchema.parse(JSON.parse(Buffer.concat(buffers).toString('utf8')))
    if (result.externalRunId !== runId) throw Error('External execution mismatch')
    if (!result.delegate && !result.reply.trim()) throw Error('Missing reply')
    return { delegate:result.delegate,reply: result.reply, providerRunId: result.providerRunId, report: result.report,
      files: result.files.map(file => ({ filename: file.filename, mime: file.mime, bytes: Buffer.from(file.dataBase64, 'base64') })) }
  },
}
safeStart(adapter)
