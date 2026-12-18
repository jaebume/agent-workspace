import type { Job, Message, Thread } from './api.js'

export type HistoryPage = Pick<Thread, 'messages' | 'before'>
export type RoomPages = { thread?: Thread; earlier?: HistoryPage }

export function resetPages(): RoomPages {
  return {}
}

export function requestFence() {
  let generation = 0
  const requests = new Map<string, number>()
  return {
    reset() { generation++; requests.clear() },
    begin(key: string) {
      const epoch = generation
      const order = (requests.get(key) ?? 0) + 1
      requests.set(key, order)
      return () => epoch === generation && requests.get(key) === order
    },
  }
}

// The first page slides forward on each new message. Retain the displaced rows
// only while viewing history, including when refresh raced the first history request.
export function withLatest(older: HistoryPage | undefined, previous: Thread | undefined, thread: Thread): RoomPages {
  if (!older || !previous || !thread.before) return { thread }
  const boundary = BigInt(thread.before)
  const end = previous.messages.at(-1)
  // An entire page may have arrived while offline. Restore the real "before"
  // cursor instead of silently stitching disconnected ranges together.
  if (!end || BigInt(end.roomSeq) + 1n < boundary) return { thread }
  const displaced = previous.messages.filter(message => BigInt(message.roomSeq) < boundary)
  const earlier = displaced.length ? { ...older, messages: [...older.messages, ...displaced] } : older
  return { thread, earlier }
}

function byId<T>(items: T[], key: (item: T) => string | null) {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const id = key(item)
    if (!id) continue
    const group = groups.get(id)
    if (group) group.push(item)
    else groups.set(id, [item])
  }
  return groups
}

export function indexThread(thread?: Thread) {
  const jobs = thread?.jobs ?? []
  return {
    files: byId(thread?.files ?? [], file => file.artifactId),
    byMessage: byId(jobs, job => job.messageId),
    byTask: byId(jobs, job => job.taskId),
    pending: jobs.filter((job): job is Job & { messageId: string } =>
      !!job.messageId && (job.status === 'queued' || job.status === 'running')),
  }
}

export function dateFormatter(options: Intl.DateTimeFormatOptions) {
  const formatter = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', ...options })
  return (value: string) => formatter.format(new Date(value))
}
const time = dateFormatter({ hour: '2-digit', minute: '2-digit', hour12: false })
const day = dateFormatter({ year: 'numeric', month: 'long', day: 'numeric' })

export function timelineRows(earlier?: Message[], latest?: Message[]) {
  let previousDay = ''
  return [...(earlier ?? []), ...(latest ?? [])].map(message => {
    const currentDay = day(message.createdAt)
    const dayLabel = previousDay === currentDay ? null : currentDay
    previousDay = currentDay
    return { message, dayLabel, timeLabel: time(message.createdAt) }
  })
}
