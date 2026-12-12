import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { collaborationReader } from '../bridges/collaboration.js'
import type { Job, Message, Thread } from '../src/web/api.js'
import { PendingCalls } from '../src/web/PendingCalls.js'
import { indexThread, timelineRows, withLatest } from '../src/web/timeline.js'

const msg = (seq: bigint, createdAt = '2026-12-11T15:00:00Z'): Message => ({
  id: String(seq), roomSeq: String(seq), createdAt, body: '본문 ' + seq, senderType: 'user',
  senderName: '소유자', senderId: 'owner', replyToId: null, replyTo: null,
  editedAt: null, deletedAt: null, attachments: [], reactions: [],
})
const page = (start: bigint): Thread => ({
  messages: [msg(start), msg(start + 1n)], before: String(start), files: [], jobs: [], tasks: [], agents: [],
})
const job = (id: string, status: string, messageId: string | null, messageRead = 0): Job => ({
  id, status, messageId, taskId: messageId ? null : 'task', agentId: id, agentName: id,
  mode: 'scheduled', verification: 'mock', messageRead, scheduleHint: null,
  expiresAt: null, progress: null, detail: null,
})

test('History and live pages stay contiguous above the safe integer boundary', () => {
  const seq = 9007199254740993n
  const earlier = { messages: [msg(seq - 1n)], before: null }
  const first = page(seq)
  const next = page(seq + 1n)
  next.messages[0].body = '수정된 본문'
  const result = withLatest(earlier, first, next)
  const visible = timelineRows(result.earlier?.messages, result.thread?.messages)
  assert.deepEqual(visible.map(row => row.message.roomSeq), [-1n, 0n, 1n, 2n].map(n => String(seq + n)))
  assert.equal(visible[2].message.body, '수정된 본문')
  assert.equal(result.earlier?.before, null)
  assert.equal(withLatest(result.earlier, next, next).earlier, result.earlier)
  assert.equal(withLatest(undefined, first, next).earlier, undefined)
  const gap = page(seq + 3n)
  assert.deepEqual(withLatest(earlier, first, gap), { thread: gap })
})

test('Korean day separator and clock are stable across pages at midnight KST', () => {
  const rows = timelineRows([msg(1n, '2026-12-11T14:59:00Z')], [msg(2n), msg(3n)])
  assert.deepEqual(rows.map(row => row.dayLabel), ['2026년 12월 11일', '2026년 12월 12일', null])
  assert.deepEqual(rows.map(row => row.timeLabel), ['23:59', '00:00', '00:00'])
})

test('Job and file indexes preserve order and the pending panel distinguishes read from answered', () => {
  const thread = page(1n)
  thread.jobs = [job('one', 'queued', '1'), job('two', 'queued', '1', 1), job('three', 'running', '2'),
    job('old', 'queued', '0'), job('done', 'succeeded', '1'), job('expired', 'expired', '2'),
    job('cancel', 'cancel_requested', '1'), job('other', 'queued', null)]
  thread.files = [2, 1].map(version => ({ artifactId: 'a', artifactVersionId: String(version), version,
    name: 'guide.md', sizeBytes: 30, sha256: '0'.repeat(64), mime: 'text/plain', currentVersion: 2 }))
  const { files, pending, byMessage, byTask } = indexThread(thread)
  assert.deepEqual(files.get('a')?.map(file => file.version), [2, 1])
  assert.deepEqual(byMessage.get('1')?.map(item => item.id), ['one', 'two', 'done', 'cancel'])
  assert.deepEqual(byTask.get('task')?.map(item => item.id), ['other'])
  assert.deepEqual(pending.map(item => item.id), ['one', 'two', 'three', 'old'])
  const messages = new Map(thread.messages.map(message => [message.id, message]))
  messages.get('2')!.deletedAt = '2026-12-12T01:00:00Z'
  const render = (calls: typeof pending) => renderToStaticMarkup(createElement(PendingCalls, { calls, messages, open() {} }))
  assert.equal(render([]), '')
  const html = render(pending)
  assert.match(html, /답변 대기 4건/)
  assert.match(html, /@one · 대기/)
  assert.match(html, /@two · 확인함 \(답변 전\)/)
  assert.match(html, /@three · 실행 중/)
  assert.match(html, /삭제된 메시지/)
  assert.doesNotMatch(html, /본문 2|@done|@other/)
  assert.match(html, /이전 메시지 보기/)
})

const uuid = (n: number) => '00000000-0000-7000-8000-' + String(n).padStart(12, '0')
test('Outbox keeps invalid, expired and read-only files without starving the next five posts', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'aw-collaboration-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const keys: string[] = []
  const roomId = uuid(91)
  const body = JSON.stringify({ roomId, body: '승인된 예시', autoCall: false })
  const file = (i: number) => join(folder, 'outbox', uuid(i) + '.json')
  const scan = await collaborationReader(folder, 'mock', async (path, options) => {
    if (path === '/rooms') return Response.json({ rooms: [{ roomId, canPost: 1, unread: false },
      { roomId: uuid(92), canPost: 0, unread: false }] })
    assert.equal(path, '/rooms/' + roomId + '/messages')
    assert.equal(options?.method, 'POST')
    assert.equal((options?.json as { autoCall: boolean }).autoCall, false)
    keys.push(options!.key!)
    return Response.json({ id: uuid(100 + keys.length) })
  })
  await writeFile(file(0), body)
  await utimes(file(0), 0, 0)
  await writeFile(file(1), 'invalid JSON')
  await writeFile(file(2), 'null')
  await writeFile(file(3), JSON.stringify({ roomId: uuid(92), body: '읽기 전용 방' }))
  await writeFile(file(4), '{}')
  for (let i = 5; i <= 10; i++) await writeFile(file(i), body)
  await scan()
  assert.deepEqual(keys, [5, 6, 7, 8, 9].map(uuid))
  await scan()
  await scan()
  assert.deepEqual(keys, [5, 6, 7, 8, 9, 10].map(uuid))
  assert.equal((await readdir(join(folder, 'outbox'))).length, 5)
  assert.equal(await readFile(file(0), 'utf8'), body)
  assert.equal(await readFile(file(1), 'utf8'), 'invalid JSON')
  for (let i = 11; i < 38; i++) await writeFile(file(i), '{}')
  await writeFile(file(38), body)
  await scan()
  assert.equal(keys.length, 6)
  await scan()
  assert.equal(keys[6], uuid(38))
})

test('Collaboration reads only unread rooms and advances after saving a verified page', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'aw-cursor-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const roomId = uuid(99)
  const start = '9007199254740993'
  const end = '9007199254740994'
  const paths: string[] = []
  const scan = await collaborationReader(folder, 'mock', async (path, options) => {
    paths.push(path)
    if (path === '/rooms') return Response.json({ rooms: [false, true].map(unread => ({
      roomId: unread ? roomId : uuid(98), unread, canPost: 1, lastReadSeq: start,
    })) })
    if (path.endsWith('/cursor')) {
      const cache = JSON.parse(await readFile(join(folder, 'rooms', roomId + '.json'), 'utf8'))
      assert.equal(cache.through, end)
      assert.equal(cache.notes[0].untrusted, true)
      assert.equal(options?.method, 'PUT')
      assert.deepEqual(options?.json, { lastReadSeq: end })
      return Response.json({})
    }
    return Response.json({ messages: [{ ...msg(BigInt(end)), answeredByMe: false }], nextAfterSeq: end })
  })
  await scan()
  assert.deepEqual(paths, ['/rooms', '/rooms/' + roomId + '/messages?limit=50&afterSeq=' + start, '/rooms/' + roomId + '/cursor'])
})
