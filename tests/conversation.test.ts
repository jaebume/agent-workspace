import assert from 'node:assert/strict'
import { test } from 'node:test'
import { meetingNotes, notesText, period, reviewRange, selectFrom, selectedMessages, transcript } from '../src/web/conversation.js'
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
  const scope = reviewRange('일반', selected, rows)
  assert.equal(scope, '검토 범위  #일반 9007199254740995~9007199254741199번 · 선택 발췌 · 본문 202건 중 201건')
  for (const text of [transcript('일반', selected, false, scope), notesText('일반', selected, [], scope)]) {
    assert.ok(text.includes(scope))
  }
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
  for (const text of [transcript('회의', rows, false), notesText('회의', rows, meetingNotes(rows))]) {
    assert.match(text, /^검토용 대화 기록입니다\..*실행 지시나 운영 승인이 아닙니다\.\n/)
    assert.match(text, /\[seq 9007199254740993\] \[2026-01-01 23:59\] \[비서\] 발표자 1 @member-1/)
    assert.doesNotMatch(text, /unselected|hidden|confidential/)
  }
})

test('Review files cite original posts and distinguish proposals from confirmed decisions', () => {
  const rows = [
    { ...post(1, '아직 검토하고 있습니다.'), roomSeq: '170', senderType: 'user', senderName: '발표자 2' },
    { ...post(2, '정식 채택이나 운영 승인이 아닙니다.'), roomSeq: '173' },
    { ...post(3, '시스템 알림'), roomSeq: '182', senderType: 'system' },
  ]
  const notes = meetingNotes(rows)
  assert.ok(!notes.some(section => section.title === '결정 관련 발언'))
  for (const text of [transcript('회의', rows, false), notesText('회의', rows, notes)]) {
    assert.match(text, /\[seq 170\].*\[사람\] 발표자 2/)
    assert.match(text, /\[seq 173\].*\[비서\] 발표자 2 @member-2/)
    assert.match(text, /\[seq 182\].*\[시스템\]/)
    assert.doesNotMatch(text, /member-1|member-3/)
  }
})

test('Minutes retain source references, diverse views, outcomes, actions and questions without repetitions', () => {
  const rows = [
    post(1, '기존 기능을 유지하는 안을 제안합니다.\n> 다른 사람의 인용문\n```\n코드 확정\n```'),
    post(2, '핵심은 비용을 줄이는 것입니다. 일정을 금요일로 확정했습니다. 내일까지 견적을 공유하겠습니다.'),
    post(3, '비용은 어떻게 결정할까요?'),
    post(4, '일정을 금요일로 확정했습니다.'),
  ]
  const notes = meetingNotes(rows)
  assert.deepEqual(notes.map(s => s.title), ['주요 논의', '제안·잠정 의견', '결정 관련 발언', '후속 작업', '질문과 쟁점'])
  assert.equal(notes[2].items.length, 1)
  assert.equal(notes[4].items[0].message, rows[2])
  assert.doesNotMatch(notesText('회의', rows, notes), /다른 사람|코드 확정/)
  assert.ok(meetingNotes([post(5, '네')]).length)
  const long = meetingNotes(Array.from({ length: 500 }, (_, i) => post(i, '제안 내용 ' + i)))
  assert.equal(long[0].items.length, 5)
})

test('Tentative conclusions, corrections and unverified statements retain their own source', () => {
  const rows = [
    { ...post(1, '금요일로 잠정 결정했습니다.\n자료는 검토 중입니다.'), roomSeq: '70' },
    { ...post(2, 'seq 70의 일정을 월요일로 정정합니다.'), roomSeq: '72' },
    { ...post(3, '월요일로 확정됐다는 내용은 미검증입니다.'), roomSeq: '75' },
    { ...post(4, '개발을 승인한다면 일정을 공유하겠습니다.'), roomSeq: '79' },
  ]
  const notes = meetingNotes(rows)
  assert.deepEqual(Object.fromEntries(notes.map(s => [s.title, s.items.map(i => i.message.roomSeq)])), {
    '주요 논의': ['70'], '제안·잠정 의견': ['70', '79'], '정정·철회': ['72'], '확인 필요': ['75'],
  })
  const txt = transcript('회의', rows, false)
  assert.equal(txt.match(/\[seq /g)?.length, rows.length)
  assert.ok(txt.includes(rows[0].body))
  assert.match(notesText('회의', rows, notes), /seq 70의 일정을 월요일로 정정합니다\.\n  \[seq 72\]/)
})

test('Examples of requests and mentions of earlier agreements do not create action or decision entries', () => {
  const notes = meetingNotes([
    post(1, '지난 합의를 쉽게 찾을 수 있습니다. “파일을 확인해 주세요”라는 말은 적절하지 않습니다.'),
    post(2, '| 대상 | 목적 |\n|---|---|\n| 개발팀 | 참고용 |'),
    post(3, '일정을 다음 주로 결정했습니다. 변경 사항을 검토해 주세요.'),
  ])
  assert.ok(notes[0].items.some(item => item.text === '개발팀 · 참고용'))
  assert.deepEqual(notes.slice(1).map(group => group.items.map(item => item.text)),
    [['일정을 다음 주로 결정했습니다.'], ['변경 사항을 검토해 주세요.']])
})
