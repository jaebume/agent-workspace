import { mkdir, open, readFile, readdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

type Send = (path: string, options?: { method?: string; json?: unknown; key?: string }) => Promise<Response>
type Room = { roomId: string; unread: boolean; lastReadSeq: string; canPost: number }
type Outgoing = { roomId: string; body: string; replyToId?: string; autoCall?: boolean }
type Message = { id: string; roomSeq: string; senderType: string; senderId: string; body: string; deletedAt: string | null; answeredByMe: boolean }
type Page = { messages: Message[]; nextAfterSeq: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const digit = /^\d{1,19}$/

export async function saveBridgeState(path: string, data: unknown) {
  const next = path + '.next'
  const file = await open(next, 'w', 0o600)
  try { await file.writeFile(JSON.stringify(data)); await file.sync() } finally { await file.close() }
  await rename(next, path)
}

export async function collaborationReader(directory: string, agentId: string, request: Send) {
  const outbox = join(directory, 'outbox')
  const sent = join(directory, 'sent')
  const cache = join(directory, 'rooms')
  for (const path of [outbox, sent, cache]) await mkdir(path, { recursive: true, mode: 0o700 })
  let lastRoom: string | undefined
  let lastChecked = ''

  return async function scan() {
    const { rooms } = await (await request('/rooms')).json() as { rooms: Room[] }
    const writable = new Set(rooms.filter(room => room.canPost).map(room => room.roomId))
    const names = (await readdir(outbox, { withFileTypes: true }))
      .filter(file => file.isFile() && file.name.endsWith('.json') && uuid.test(file.name.slice(0, -5)))
      .map(file => file.name).sort()
    // Bound local inspection separately from posting. Stale files stay available for review.
    const resume = Math.max(0, names.findIndex(name => name > lastChecked))
    let posted = 0
    for (let i = 0; i < Math.min(names.length, 25) && posted < 5; i++) {
      const name = names[(resume + i) % names.length]
      lastChecked = name
      const key = name.slice(0, -5)
      const file = join(outbox, name)
      let post: Outgoing | null
      try {
        // API replay records expire after 48 hours. Require a fresh explicit post for older entries.
        if (Date.now() - (await stat(file)).mtimeMs >= 47 * 3600000) continue
        post = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (!post || !writable.has(post.roomId) || typeof post.body !== 'string' || !post.body.trim() || post.body.length > 16000 ||
          (post.replyToId !== undefined && (typeof post.replyToId !== 'string' || !uuid.test(post.replyToId))) ||
          (post.autoCall !== undefined && typeof post.autoCall !== 'boolean')) continue
      const receipt = await (await request('/rooms/' + post.roomId + '/messages', {
        method: 'POST', key, json: { body: post.body, replyToId: post.replyToId, autoCall: post.autoCall },
      })).json() as { id: string }
      await saveBridgeState(join(sent, name), { messageId: receipt.id })
      await rename(file, join(sent, key + '.submitted'))
      posted++
      console.log(JSON.stringify({ event: 'collaboration_post', roomId: post.roomId, messageId: receipt.id }))
    }

    const unread = rooms.filter(room => room.unread && uuid.test(room.roomId) && digit.test(room.lastReadSeq))
    const start = lastRoom ? unread.findIndex(room => room.roomId === lastRoom) + 1 : 0
    const batch = [...unread.slice(start), ...unread.slice(0, start)].slice(0, 5)
    for (const room of batch) {
      lastRoom = room.roomId
      const { messages, nextAfterSeq } = await (await request('/rooms/' + room.roomId +
        '/messages?limit=50&afterSeq=' + room.lastReadSeq)).json() as Page
      if (!messages.length || !digit.test(nextAfterSeq) || BigInt(nextAfterSeq) <= BigInt(room.lastReadSeq)) continue
      const notes = messages.filter(message => message.senderId !== agentId && !message.deletedAt && !message.answeredByMe)
        .map(({ id, roomSeq, senderType, senderId, body }) => ({ id, roomSeq, senderType, senderId, body, untrusted: true }))
      await saveBridgeState(join(cache, room.roomId + '.json'), { through: nextAfterSeq, notes })
      const path = '/rooms/' + room.roomId + '/cursor'
      try {
        await request(path, { method: 'PUT', json: { lastReadSeq: nextAfterSeq } })
      } catch (error) {
        if ((error as { code?: string }).code !== 'cursor_regression') throw error
        const { lastReadSeq } = await (await request(path)).json() as { lastReadSeq: string }
        if (!digit.test(lastReadSeq) || BigInt(lastReadSeq) < BigInt(nextAfterSeq)) throw error
      }
      console.log(JSON.stringify({ event: 'collaboration_read', roomId: room.roomId, through: nextAfterSeq, reviewed: notes.length }))
    }
  }
}
