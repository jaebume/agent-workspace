import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkStartupProfile } from '../bridges/openclaw/profile-startup.js'

const timeout = Object.assign(Error('private stderr'), { killed: true, signal: 'SIGTERM' })

test('three slow checks recover in one process with bounded delays and no stderr', async () => {
  const delays: number[] = []
  let calls = 0
  const result = checkStartupProfile(async ms => {
    assert.equal(ms, 180_000)
    if (++calls < 4) throw timeout
    return true
  }, new AbortController().signal, event => {
    assert.equal(event.reason, 'probe_timeout')
    assert.ok(!JSON.stringify(event).includes('private'))
  }, async ms => { delays.push(ms); return undefined })
  assert.equal(await result, true)
  assert.deepEqual(delays, [10_000, 20_000, 40_000])
})

test('persistent CLI contention stops after four checks', async () => {
  const delays: number[] = []
  const result = assert.rejects(checkStartupProfile(async () => {
    throw Object.assign(Error('busy'), { code: 'EAGAIN' })
  }, new AbortController().signal, event => delays.push(event.retryMs), async () => undefined), /busy/)
  await result
  assert.deepEqual(delays, [10_000, 20_000, 40_000, 0])
})

test('missing profile waits for login, invalid owner fails immediately', async () => {
  const { signal } = new AbortController()
  assert.equal(await checkStartupProfile(async () => false, signal, () => assert.fail()), false)
  const events: number[] = []
  await assert.rejects(checkStartupProfile(async () => { throw Error('Unexpected OAuth state owner') },
    signal, e => events.push(e.retryMs)), /Unexpected OAuth state owner/)
  assert.deepEqual(events, [0])
})

test('shutdown cancels backoff without a second probe', async () => {
  const stop = new AbortController()
  let calls = 0
  const result = checkStartupProfile(async () => { calls++; throw timeout }, stop.signal,
    () => setImmediate(() => stop.abort()))
  await assert.rejects(result, { name: 'AbortError' })
  assert.equal(calls, 1)
})
