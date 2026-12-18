import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { notificationName } from '../src/shared/owner-notification.ts'

const scopePath = '/api/v1/agent/owner-notifications'
const snowflake = /^\d{17,22}$/
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

class RequestError extends Error {
  constructor(status, retryAfter) {
    super('Notification request returned HTTP ' + status)
    this.status = status
    this.retryAfter = retryAfter
  }
}

async function request(url, authorization, method, json, fetcher, signal) {
  const response = await fetcher(url, {
    method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    headers: { authorization, ...(json && { 'content-type': 'application/json' }) },
    body: json ? JSON.stringify(json) : undefined,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new RequestError(response.status, Number(response.headers.get('Retry-After')) || 0)
  }
  return response.status === 204 ? undefined : await response.json()
}

export async function sendOwnerDiscord({ botToken, recipient, workspaceOrigin, notification, deadline, signal, fetcher = fetch }, beforeSend = async () => {}) {
  if (!snowflake.test(recipient)) throw Error('The owner Discord user ID must be set explicitly')
  const link = new URL(notification.link)
  if (link.origin !== workspaceOrigin || link.username || link.password || link.pathname !== '/' ||
      !uuid.test(link.searchParams.get('room') ?? '') || link.searchParams.get('message') !== notification.messageId) {
    throw Error('Unexpected workspace notification link')
  }
  const safeLink = new URL('/', workspaceOrigin)
  safeLink.searchParams.set('room', link.searchParams.get('room'))
  safeLink.searchParams.set('message', notification.messageId)
  const { senderId, senderName } = notification
  let title = '작업실에 새 답글이 있습니다.'
  if (typeof senderId === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(senderId)) {
    const name = notificationName(senderName)
    const label = name && name !== senderId ? `${name} (@${senderId})` : `@${senderId}`
    title = '작업실 새 답글 · ' + label
  }
  const discord = (path, input) => request('https://discord.com/api/v10' + path, 'Bot ' + botToken, 'POST', input, fetcher, signal)
  const channel = await discord('/users/@me/channels', { recipient_id: recipient })
  if (channel.type !== 1 || !snowflake.test(channel.id) ||
      channel.recipients?.length !== 1 || channel.recipients[0].id !== recipient) {
    throw Error('Discord did not confirm the configured private DM recipient')
  }
  if (!Number.isFinite(deadline) || performance.now() + 11000 >= deadline) throw Error('Discord notification window expired')
  await beforeSend()
  if (performance.now() + 11000 >= deadline) throw Error('Discord notification window expired')
  const sent = await discord('/channels/' + channel.id + '/messages', {
    content: title + '\n' + safeLink.href,
    flags: 4, allowed_mentions: { parse: [] }, enforce_nonce: true,
    nonce: createHash('sha256').update(notification.messageId).digest('base64url').slice(0, 25),
  })
  if (sent.channel_id !== channel.id || !snowflake.test(sent.id)) throw Error('Discord did not confirm delivery')
  return sent.id
}

async function protectedSecret(filename) {
  const file = await lstat(filename)
  if (!file.isFile() || (process.platform !== 'win32' && (file.mode & 0o007))) throw Error('Credential file permissions are too broad')
  const secret = (await readFile(filename, 'utf8')).trim()
  if (!secret) throw Error('Credential file is empty')
  return secret
}
async function persist(path, record) {
  const temp = path + '.next'
  const file = await open(temp, 'w', 0o600)
  try { await file.writeFile(JSON.stringify(record)); await file.sync() } finally { await file.close() }
  await rename(temp, path)
}

async function preservePending(path, pending) {
  const archive = path + '.unconfirmed-' + randomUUID() + '.json'
  await rename(path, archive)
  console.warn(JSON.stringify({ event: 'owner_dm_unconfirmed', notificationId: pending.messageId, archive }))
}

export async function processOwnerPending(path, pending, workspaceRequest, send) {
  if (!uuid.test(pending.messageId) || !uuid.test(pending.deliveryId) ||
      (pending.receipt != null && !snowflake.test(pending.receipt)) ||
      (!pending.receipt && pending.phase !== 'prepared')) {
    await preservePending(path, pending)
    return
  }
  const target = '/' + pending.messageId
  if (!pending.receipt) {
    const claimStarted = performance.now()
    const notice = await workspaceRequest(target + '/claim', 'PUT', {
      deliveryId: pending.deliveryId, renewUnsent: true,
    })
    if (notice.messageId !== pending.messageId) throw Error('Unexpected claimed notification')
    if (notice.delivered) { await unlink(path); return }
    const deadline = claimStarted + notice.remainingMs
    if (!Number.isFinite(deadline) || performance.now() + 22000 >= deadline) return
    const sending = { ...pending, phase: 'sending' }
    const receipt = await send(notice, deadline, () => persist(path, sending))
    pending = { ...sending, receipt }
    await persist(path, pending)
  }
  await workspaceRequest(target + '/ack', 'PUT', { deliveryId: pending.deliveryId, receipt: pending.receipt })
  console.log(JSON.stringify({ event: 'owner_dm_delivered', notificationId: pending.messageId }))
  await unlink(path)
}

async function relay() {
  const workspace = new URL(process.env.AW_WORKSPACE_URL)
  if (workspace.protocol !== 'https:' || workspace.href !== workspace.origin + '/') throw Error('Set the workspace HTTPS origin')
  const recipient = process.env.AW_OWNER_DISCORD_USER_ID_FILE
    ? await protectedSecret(process.env.AW_OWNER_DISCORD_USER_ID_FILE) : process.env.AW_OWNER_DISCORD_USER_ID
  if (!snowflake.test(recipient ?? '')) throw Error('Set the owner Discord user ID')
  const workspaceToken = await protectedSecret(process.env.AW_OWNER_RELAY_TOKEN_FILE)
  const botToken = await protectedSecret(process.env.AW_DISCORD_BOT_TOKEN_FILE)
  const path = resolve(process.env.AW_OWNER_RELAY_STATE_FILE || 'data/owner-relay/pending.json')
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  process.once('SIGTERM', () => stop.abort())
  const wait = ms => delay(ms, undefined, { signal: stop.signal }).catch(() => {})
  const workspaceRequest = (suffix, method = 'GET', input) => request(workspace.origin + scopePath + suffix,
    'Bearer ' + workspaceToken, method, input, fetch, stop.signal)
  const reported = new Set()
  while (!stop.signal.aborted) {
    let pending
    try {
      try { pending = JSON.parse(await readFile(path, 'utf8')) } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (!pending) {
        const { notifications, staleClaims = [] } = await workspaceRequest('')
        for (const item of staleClaims) {
          if (reported.has(item.messageId)) continue
          console.warn(JSON.stringify({ event: 'owner_dm_stale_claim', notificationId: item.messageId, claimedAt: item.claimedAt }))
          reported.add(item.messageId)
        }
        const item = notifications[0]
        if (!item) { await wait(15000); continue }
        if (!uuid.test(item.messageId)) throw Error('Invalid notification ID')
        pending = { messageId: item.messageId, deliveryId: randomUUID(), phase: 'prepared' }
        await persist(path, pending)
      }
      await processOwnerPending(path, pending, workspaceRequest, (notification, deadline, beforeSend) =>
        sendOwnerDiscord({ botToken, recipient, workspaceOrigin: workspace.origin, notification, deadline, signal: stop.signal }, beforeSend))
      if (await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })) await wait(5000)
    } catch (error) {
      if (stop.signal.aborted) return
      if (error instanceof RequestError && [401, 403].includes(error.status)) throw error
      if (error instanceof RequestError && [404, 409].includes(error.status) && pending) {
        console.warn(JSON.stringify({ event: 'owner_dm_unavailable', notificationId: pending.messageId, status: error.status }))
        await preservePending(path, pending)
        continue
      }
      await wait(Math.max(5000, (error.retryAfter ?? 0) * 1000))
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void relay().catch(error => {
    console.error(JSON.stringify({ event: 'owner_dm_relay_stopped', status: error.status ?? null }))
    process.exitCode = 1
  })
}
