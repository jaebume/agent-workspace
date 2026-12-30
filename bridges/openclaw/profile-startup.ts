import { setTimeout as delay } from 'node:timers/promises'

// Retry only the read-only local probe, never login or agent work.
export async function checkStartupProfile(
  check: (timeoutMs: number) => Promise<boolean>,
  signal: AbortSignal,
  report: (event: { attempt: number; reason: string; elapsedMs: number; retryMs: number }) => void,
  wait = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }),
) {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    const start = Date.now()
    try {
      return await check(180_000)
    } catch (error) {
      signal.throwIfAborted()
      const failure = error as { code?: string; killed?: boolean; signal?: string }
      const reason = failure?.killed && failure.signal === 'SIGTERM' ? 'probe_timeout'
        : failure?.code === 'EAGAIN' || failure?.code === 'EBUSY' ? 'probe_busy' : 'probe_failed'
      const retryMs = reason !== 'probe_failed' && attempt < 4 ? 10_000 * 2 ** (attempt - 1) : 0
      report({ attempt, reason, elapsedMs: Date.now() - start, retryMs })
      if (!retryMs) throw error
      await wait(retryMs, signal)
    }
  }
}
