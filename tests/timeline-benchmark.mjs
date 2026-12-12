// Local CPU microbenchmark only. Run with node --import tsx tests/timeline-benchmark.mjs
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { indexThread, timelineRows } from '../src/web/timeline.ts'

const count = 100
const messages = Array.from({ length: count }, (_, n) => ({
  id: String(n), roomSeq: String(9007199254740993n + BigInt(n)),
  createdAt: new Date(Date.UTC(2026, 11, 11, 14, n)).toISOString(),
}))
const jobs = messages.map(message => ({ messageId: message.id, taskId: null, status: 'queued' }))
const thread = { messages, jobs, files: [] }

// v0.3.10 WorkspaceView and dateTime, limited to sorting, job lookup and timestamps.
function previous() {
  const all = new Map()
  for (const message of messages) all.set(message.id, message)
  const ordered = Array.from(all.values()).sort((a,b) => BigInt(a.roomSeq) < BigInt(b.roomSeq) ? -1 : 1)
  const dateTime = (date, options) => new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', ...options }).format(new Date(date))
  const day = value => dateTime(value, { year: 'numeric', month: 'long', day: 'numeric' })
  return ordered.map((message, index) => [
    message.id,
    index === 0 || day(ordered[index - 1].createdAt) !== day(message.createdAt) ? day(message.createdAt) : null,
    dateTime(message.createdAt, { hour: '2-digit', minute: '2-digit', hour12: false }),
    jobs.filter(job => job.messageId === message.id),
  ])
}
function current() {
  const { byMessage } = indexThread(thread)
  return timelineRows(undefined, messages).map(({ message, dayLabel, timeLabel }) => [
    message.id, dayLabel, timeLabel, byMessage.get(message.id),
  ])
}
assert.deepEqual(current(), previous())
const warmup = 5
const repetitions = 31
const samples = { previous: [], current: [] }
for (let i = 0; i < warmup + repetitions; i++) {
  for (const run of i % 2 ? [previous, current] : [current, previous]) {
    const start = performance.now()
    const rows = run()
    const elapsed = performance.now() - start
    assert.equal(rows.length, count)
    if (i >= warmup) samples[run.name].push(elapsed)
  }
}
const median = values => Number(values.sort((a,b) => a-b)[Math.floor(values.length / 2)].toFixed(3))
console.log(JSON.stringify({ node: process.version, messages: count, jobs: jobs.length, warmup, repetitions,
  medianMs: { previous: median(samples.previous), current: median(samples.current) } }))
