import type { Message } from './api.js'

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

const date = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
export const timestamp = (message: Message) => date.format(new Date(message.createdAt))
const oneLine = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()
export const speaker = (message: Message) => oneLine(message.senderName)
  + (message.senderType === 'agent' ? ' @' + message.senderId : '')

export function period(messages: Message[]) {
  if (!messages.length) return ''
  const first = timestamp(messages[0]), last = timestamp(messages.at(-1)!)
  return (first === last ? first : first + ' – ' + last) + ' KST'
}

export function transcript(title: string, messages: Message[], bodyOnly: boolean) {
  if (bodyOnly) return messages.map(message => message.body).join('\n\n')
  const header = oneLine(title) + ' · 대화 ' + messages.length + '건\n' + period(messages)
  return [header, ...messages.map(message =>
    '[' + timestamp(message) + '] ' + speaker(message) + '\n' + message.body)].join('\n\n')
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

const sections = ['주요 논의', '결정 관련 발언', '후속 작업', '질문과 쟁점'] as const
type Point = { message: Message; text: string; section: number; words: string[]; index: number; score: number }
function classify(text: string) {
  if (/[?？]|미정|미확정|보류|반대|우려|논쟁|불확실|쟁점|위험|어렵|문제점|리스크|아직|않았|못했|\b(risk|unresolved|pending)\b/i.test(text)) return 3
  if (/결정|확정|채택|합의|최종안|승인했|하기로|정했습니다|\b(decided|agreed|approved|decision)\b/i.test(text)) return 1
  if (/다음 단계|후속|담당|마감|기한|예정|해야|하겠습니다|할게요|해 주세요|해주세요|부탁|까지.{0,28}(공유|준비|검토|전달)|\b(todo|action item|will|deadline)\b/i.test(text)) return 2
  return 0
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
      const prose = line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').replace(/\*\*|__/g, '')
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
      candidates.push({ message, text: message.body.trim(), section: 0, words: [], index: candidates.length, score: 0 })
    }
  }
  return sections.flatMap((title, section) => {
    const pool = candidates.filter(point => point.section === section)
    const chosen: Point[] = []
    const authors = new Set<string>()
    const posts = new Set<string>()
    const limit = section === 0 ? 5 : 3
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

export function notesText(title: string, messages: Message[], notes: ReturnType<typeof meetingNotes>) {
  return [oneLine(title) + ' · 회의록 요약 (자동 발췌)\n' + period(messages) + ' · 대화 ' + messages.length + '건',
    ...notes.map(section => section.title + '\n' + section.items.map(({ message, text }) =>
      '- ' + text + '  [' + timestamp(message) + ' · ' + speaker(message) + ']').join('\n'))].join('\n\n')
}
