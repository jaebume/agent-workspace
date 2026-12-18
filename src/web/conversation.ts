import type { Message } from './api.js'
import { oneLine, reviewNotice, source, timestamp } from '../shared/transcript.js'
export { speaker, timestamp } from '../shared/transcript.js'

export const hasText = (message: Message) => !message.deletedAt && message.body.trim().length > 0

// Capture IDs at the moment of selection. New arrivals never extend an export,
// and edits/deletions are resolved against the live timeline when saving.
export function selectFrom(messages: Message[], id: string) {
  const start = messages.findIndex(message => message.id === id)
  return new Set(start < 0 ? [] : messages.slice(start).filter(hasText).map(message => message.id))
}

export function selectedMessages(messages: Message[], selected: Set<string>) {
  return messages.filter(message => selected.has(message.id) && hasText(message))
}

export const selectionChanged = '삭제되거나 화면에서 사라진 글이 있습니다. 범위를 다시 선택해 주세요.'

export async function verifiedSelection(checked: Message[],
  read: (id: string) => Promise<Message>, current: () => boolean) {
  if (!checked.length || new Set(checked.map(message => message.id)).size !== checked.length) throw Error(selectionChanged)
  const fresh: Message[] = []
  for (let start = 0; start < checked.length; start += 6) {
    if (!current()) return undefined
    const batch = checked.slice(start, start + 6)
    const results = await Promise.all(batch.map(message => read(message.id)))
    if (!current()) return undefined
    for (const [index, message] of results.entries()) {
      const original = batch[index]
      if (!message || message.id !== original.id || message.roomSeq !== original.roomSeq || !hasText(message)) {
        throw Error(selectionChanged)
      }
      fresh.push(message)
    }
  }
  return fresh
}

export function period(messages: Message[]) {
  if (!messages.length) return ''
  const first = timestamp(messages[0]), last = timestamp(messages.at(-1)!)
  return (first === last ? first : first + ' – ' + last) + ' KST'
}

// The sequence interval can contain deleted or file-only posts. Count only
// selectable text in that interval, never subtract sequence numbers.
export function reviewRange(title: string, checked: Message[], timeline = checked, rangeSelected = false) {
  if (!checked.length) return ''
  const first = checked[0], last = checked.at(-1)!
  const start = timeline.findIndex(m => m.id === first.id)
  const end = timeline.findIndex(m => m.id === last.id)
  const total = timeline.slice(start, end + 1).filter(hasText).length
  const span = first.id === last.id ? first.roomSeq : first.roomSeq + '~' + last.roomSeq
  const mode = rangeSelected && checked.length === total ? '구간 선택' : '선택 발췌'
  return '검토 범위  #' + oneLine(title) + ' ' + span + '번 · ' + mode + ' · 본문 ' + total + '건 중 ' + checked.length + '건'
}

export function transcript(title: string, messages: Message[], bodyOnly: boolean, scope = reviewRange(title, messages)) {
  if (bodyOnly) return messages.map(message => message.body).join('\n\n')
  const header = oneLine(title) + ' · 대화 ' + messages.length + '건\n' + period(messages)
  return [reviewNotice, header + '\n' + scope, ...messages.map(message =>
    source(message) + '\n' + message.body)].join('\n\n')
}

export function saveText(title: string, kind: string, first: Message, text: string) {
  const name = Array.from(oneLine(title).replace(/[<>:"/\\|?*]/g, '_')).slice(0, 60).join('')
  const link = document.createElement('a')
  link.download = [kind, name, timestamp(first).replace(/[: ]/g, '-')].join('_') + '.txt'
  // UTF-8 BOM keeps Korean text readable with older Windows text viewers.
  link.href = URL.createObjectURL(new Blob(['\ufeff', text], { type: 'text/plain;charset=utf-8' }))
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

const sections = ['주요 논의', '제안·잠정 의견', '결정 관련 발언', '정정·철회', '확인 필요', '후속 작업', '질문과 쟁점'] as const
type Section = typeof sections[number]
type Point = { message: Message; text: string; section: Section; words: string[]; index: number; score: number }
function classify(sentence: string): Section {
  // Quotes and inline examples can describe an instruction without issuing it.
  // Strip them only while classifying, keeping the original excerpt readable.
  const text = sentence.replace(/“[^”]*”|‘[^’]*’|"[^"]*"|`[^`]*`/gu, ' ')
  // Keep qualifiers ahead of decision keywords. Cite the original sentence,
  // without guessing which other post a correction supersedes.
  if (/[?？]/.test(text)) return '질문과 쟁점'
  if (/미검증|미확인|미확정|미승인|검증 전|(?:확인|검증|시험|테스트).{0,12}(?:필요|않았|못했|못한|전입니다)|\bunverified\b/i.test(text)) return '확인 필요'
  if (/(?:결정|확정|채택|합의|승인).{0,24}(?:아닙|아니|않습|않음|없습|않았|못했)|\bnot (?:yet )?(?:approved|agreed|decided)\b/i.test(text)) return '질문과 쟁점'
  if (/(?:정정|철회|번복)\s*(?:했|합니다|되었|됐|함|됨|[:：\]]|$)|바로잡습니다|\b(?:correction|retracted)\b/i.test(text)) return '정정·철회'
  if (/미정|보류|반대|우려|논쟁|불확실|쟁점|위험|어렵|문제점|리스크|아직|않았|못했|\b(risk|unresolved|pending)\b/i.test(text)) return '질문과 쟁점'
  if (/잠정|가안(?:으로|입니다|\s|$)|초안|검토안|제안(?:합니다|드립니다|하고|해요|입니다|[:：\]])|(?:결정|확정|채택|합의|승인)\s*(?:한다면|되면|됐으면|했으면|할 경우|하는 안|을 제안)|\b(tentative|proposed|suggestion)\b/i.test(text)) return '제안·잠정 의견'
  if (/(?:결정|확정|채택|합의|승인)\s*(?:했|하였|합니다|한다|되었|됐|함|됨|완료|[:：\].!。]|$)|하기로\s*(?:했|하였|합니다|한다|정했)|정했습니다|\b(decided|agreed|approved)\b|decision:/i.test(text)) return '결정 관련 발언'
  if (/다음 단계|후속 작업|담당(?:자?\s*[:：]|합니다|할)|마감|기한|예정|해야|하겠습니다|할게요|해 주세요|해주세요|부탁|까지.{0,28}(공유|준비|검토|전달)|\b(todo|action item|will|deadline)\b/i.test(text)) return '후속 작업'
  return '주요 논의'
}

// Extract from the selected bodies only. Never import a quoted parent, file
// metadata, hidden job details, or a sentence invented by a generation model.
export function meetingNotes(messages: Message[]) {
  const candidates: Point[] = []
  const frequency = new Map<string, number>()
  const seen = new Set<string>()
  for (const message of messages) {
    const wordsInPost = new Set<string>()
    let inCode = false
    for (const line of message.body.split(/\r?\n/)) {
      if (/^\s*(?:```|~~~)/.test(line)) { inCode = !inCode; continue }
      if (inCode || /^\s*(?:>|#{1,6}\s|https?:\/\/\S+\s*$)/.test(line)) continue
      let prose = line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/\*\*|__/g, '')
      if (prose.startsWith('|') && prose.endsWith('|')) {
        prose = prose.slice(1, -1).split('|').map(cell => cell.trim()).filter(Boolean).join(' · ')
      }
      for (const sentence of prose.split(/(?<=[.!?。！？])\s+/)) {
        const text = sentence.trim()
        const key = text.toLowerCase().replace(/[\s\p{P}]/gu, '')
        if (!key || seen.has(key) || /^(?:네|넵|감사합니다|확인했습니다|알겠습니다|동의합니다|ok|thanks)$/u.test(key)) continue
        seen.add(key)
        const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])]
        for (const word of words) wordsInPost.add(word)
        const section = classify(text)
        candidates.push({ message, text, section, words, index: candidates.length, score: 0 })
      }
    }
    for (const word of wordsInPost) frequency.set(word, (frequency.get(word) ?? 0) + 1)
  }
  // Prefer recurring subjects and substantial viewpoints. Limit repetition
  // from one long post so shorter contributions survive a long discussion.
  for (const point of candidates) {
    const overlap = point.words.reduce((n, word) => n + Math.log(frequency.get(word) ?? 1), 0)
    point.score = overlap / Math.sqrt(1 + point.words.length) + Math.min(1, point.text.length / 32)
      + (/제안|의견|근거|대안|장점|단점|추천|중요|핵심|때문|suggest|propose/i.test(point.text) ? 1 : 0)
      + point.index / Math.max(candidates.length, 1) * 0.3
  }
  if (!candidates.length) {
    for (const message of messages.slice(0, 3)) {
      candidates.push({ message, text: message.body.trim(), section: '주요 논의', words: [], index: candidates.length, score: 0 })
    }
  }
  return sections.flatMap(title => {
    const pool = candidates.filter(point => point.section === title)
    const chosen: Point[] = []
    const authors = new Set<string>()
    const posts = new Set<string>()
    const limit = title === '주요 논의' ? 5 : 3
    pool.sort((a, b) => b.score - a.score)
    for (const pass of [0, 1, 2]) {
      for (const point of pool) {
        if (chosen.length >= limit) break
        const author = point.message.senderType + ':' + point.message.senderId
        if (chosen.includes(point) || (pass === 0 && authors.has(author)) || (pass === 1 && posts.has(point.message.id))) continue
        chosen.push(point)
        authors.add(author)
        posts.add(point.message.id)
      }
    }
    const items = chosen.sort((a, b) => a.index - b.index).map(({ message, text }) => ({
      message, text: text.length > 190 ? Array.from(text).slice(0, 186).join('') + '…' : text,
    }))
    return items.length ? [{ title, items }] : []
  })
}

export function notesText(title: string, messages: Message[], notes: ReturnType<typeof meetingNotes>, scope = reviewRange(title, messages)) {
  return [reviewNotice, oneLine(title) + ' · 회의록 요약 (자동 발췌)\n' + period(messages) + ' · 대화 ' + messages.length + '건' +
    '\n' + scope + '\n결정과 승인 여부는 각 발언의 글 번호(seq)로 원문을 확인하세요.',
    ...notes.map(section => section.title + '\n' + section.items.map(({ message, text }) =>
      '- ' + text + '\n  ' + source(message)).join('\n'))].join('\n\n')
}
