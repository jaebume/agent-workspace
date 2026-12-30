import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { prepareSelection } from './selection.js'

type Options = { url: string; room: string; alias: string; root: string; file: string[] }
const identity = z.strictObject({
  roomId: z.uuid(), linkId: z.uuid(), deviceId: z.uuid(), folderId: z.uuid(), taskId: z.uuid(),
})

function origin(value: string) {
  const url = new URL(value)
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      (!loopback && url.protocol !== 'https:')) throw Error('origin')
  return url.origin
}

export function createReader(options: Options, send: typeof fetch = fetch) {
  const base = origin(options.url) + '/api/v1/local-reader/'
  const alias = options.alias.trim()
  if (!/^[A-Za-z0-9가-힣 _.-]{1,40}$/.test(alias)) throw Error('alias')
  const link = { roomId: z.uuid().parse(options.room), linkId: randomUUID(), deviceId: randomUUID(), folderId: randomUUID() }
  const scan = prepareSelection(options.root, options.file)
  const token = randomBytes(32).toString('hex')
  const registration = { ...link, alias, tokenHash: createHash('sha256').update(token).digest('hex') }
  let connected = false
  let revoked = false

  const post = (action: string, data: object, stop: AbortSignal) => send(base + action, {
    method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    signal: AbortSignal.any([stop, AbortSignal.timeout(10_000)]), body: JSON.stringify(data),
  })
  function revoke() {
    revoked = true
    return false
  }
  async function poll(stop: AbortSignal) {
    if (revoked || stop.aborted) return false
    const reply = await post('poll', link, stop)
    if (reply.status === 404) return connected ? revoke() : true
    if (reply.status === 401 || reply.status === 403 || reply.status === 409) return revoke()
    if (reply.status === 204) { connected = true; return true }
    if (reply.status !== 200) throw Error('poll')
    connected = true
    const parsed = identity.safeParse(await reply.json())
    if (!parsed.success || parsed.data.roomId !== link.roomId || parsed.data.linkId !== link.linkId ||
        parsed.data.deviceId !== link.deviceId || parsed.data.folderId !== link.folderId) return revoke()
    const task = { ...link, taskId: parsed.data.taskId }
    const check = await post('check', task, stop)
    if (check.status === 409) return true // A single task was cancelled.
    if ([401, 403, 404].includes(check.status) || stop.aborted) return revoke()
    if (check.status !== 204) throw Error('check')
    const complete = await post('complete', { ...task, result: scan() }, stop)
    if ([401, 403, 404].includes(complete.status)) return revoke()
    if (complete.status !== 204 && complete.status !== 409) throw Error('complete')
    return true
  }
  return { registration, poll }
}
