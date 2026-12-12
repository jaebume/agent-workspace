import { mkdir, open, readFile, readdir, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

type Send = (path: string, options?: { method?: string; json?: unknown; key?: string }) => Promise<Response>
type Room = { roomId: string; unread: boolean; lastReadSeq: string }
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

  return async function scan() {
    const { rooms } = await (await request('/rooms')).json() as { rooms: Room[] }
    const checked = new Set(rooms.map(room => room.roomId))
    for (const name of (await readdir(outbox)).filter(file => file.endsWith('.json')).sort().slice(0, 5)) {
      const key = name.slice(0, -5)
      if (!uuid.test(key)) continue
      const file = join(outbox, name)
      // API replay records expire after 48 hours. Require a fresh explicit post for older entries.
      if (Date.now() - (await stat(file)).mtimeMs >= 47 * 3600000) continue
      const post = JSON.parse(await readFile(file, 'utf8')) as { roomId: string; body: string; replyToId?: string }
      if (!checked.has(post.roomId) || typeof post.body !== 'string' || !post.body.trim() || post.body.length > 16000 ||
          (post.replyToId !== undefined && !uuid.test(post.replyToId))) continue
      const receipt = await (await request('/rooms/' + post.roomId + '/messages', {
        method: 'POST', key, json: { body: post.body, replyToId: post.replyToId },
      })).json() as { id: string }
      await saveBridgeState(join(sent, name), { messageId: receipt.id })
      await rename(file, join(sent, key + '.submitted'))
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
