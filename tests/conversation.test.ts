import assert from 'node:assert/strict'
import { test } from 'node:test'
import { meetingNotes, notesText, period, selectFrom, selectedMessages, transcript } from '../src/web/conversation.js'
import type { Message, Thread } from '../src/web/api.js'
import { withLatest } from '../src/web/timeline.js'

const post = (id: number, body = '발언 ' + id): Message => ({
  id: String(id), roomSeq: String(9007199254740992n + BigInt(id)), body, createdAt: '2026-01-01T15:01:00Z',
  senderId: 'member-' + id, senderName: '발표자 ' + id, senderType: 'agent',
  editedAt: null, deletedAt: null, replyToId: null, replyTo: null, attachments: [], reactions: [],
})

test('Inclusive range crosses pages, supports holes and excludes later arrivals and removed bodies', () => {
  const rows = Array.from({ length: 208 }, (_, i) => post(i))
  rows[30].body = '  '
  rows[201].deletedAt = '2026-01-02'
  const checked = selectFrom(rows, '3')
  assert.equal(checked.size, 203)
  assert.equal(selectFrom(rows, 'unknown').size, 0)
  checked.delete('44')
  rows[45].deletedAt = '2026-01-02'
  rows[3].body = '수정본'
  rows.push(post(208))
  const selected = selectedMessages(rows, checked)
  assert.equal(selected.length, 201)
  assert.equal(selected[0].body, '수정본')
  assert.equal(selected.at(-1)?.id, '207')
  assert.ok(selected.every(row => !['30', '44', '45', '201'].includes(row.id)))
})

test('Live refresh retains the checked boundary as the room grows past one page', () => {
  const messages = Array.from({ length: 100 }, (_, i) => post(i))
  const initial = { messages, before: null, agents: [], jobs: [], files: [], tasks: [] } satisfies Thread
  const current = { ...initial, messages: [...messages.slice(1), post(100)], before: messages[1].roomSeq }
  const page = withLatest({ messages: [], before: null }, initial, current)
  const selected = selectedMessages([...page.earlier!.messages, ...current.messages], selectFrom(messages, '0'))
  assert.deepEqual(selected, messages)
})

test('Transcript uses chronological text, multiline Unicode, KST and no file, job or parent content', () => {
  const first = post(1, '한글 🍀\n여러 줄')
  first.createdAt = '2026-01-01T14:59:00Z'
  const second = post(2, '두 번째')
  second.replyTo = { id: '0', body: 'unselected', senderName: 'hidden', deleted: false }
  second.attachments.push({ name: 'confidential.pdf' } as Message['attachments'][number])
  const rows = selectedMessages([first, second], new Set(['2', '1']))
  assert.equal(period(rows), '2026-01-01 23:59 – 2026-01-02 00:01 KST')
  assert.equal(transcript('회의', rows, true), '한글 🍀\n여러 줄\n\n두 번째')
  assert.match(transcript('회의', rows, false), /발표자 1 @member-1\n한글/)
  for (const text of [transcript('회의', rows, false), notesText('회의', rows, meetingNotes(rows))])
    assert.doesNotMatch(text, /unselected|hidden|confidential/)
})

test('Minutes retain source references, diverse views, outcomes, actions and questions without repetitions', () => {
  const rows = [
    post(1, '기존 기능을 유지하는 안을 제안합니다.\n> 다른 사람의 인용문\n```\n코드 확정\n```'),
    post(2, '핵심은 비용을 줄이는 것입니다. 일정을 금요일로 확정했습니다. 내일까지 견적을 공유하겠습니다.'),
    post(3, '비용은 어떻게 결정할까요?'),
    post(4, '일정을 금요일로 확정했습니다.'),
  ]
  const notes = meetingNotes(rows)
  assert.deepEqual(notes.map(s => s.title), ['주요 논의', '결정 관련 발언', '후속 작업', '질문과 쟁점'])
  assert.equal(notes[1].items.length, 1)
  assert.equal(notes[3].items[0].message, rows[2])
  assert.doesNotMatch(notesText('회의', rows, notes), /다른 사람|코드 확정/)
  assert.ok(meetingNotes([post(5, '네')]).length)
  const long = meetingNotes(Array.from({ length: 500 }, (_, i) => post(i, '제안 내용 ' + i)))
  assert.equal(long[0].items.length, 5)
})
