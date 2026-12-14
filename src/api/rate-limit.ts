// One fixed window for every key. With a monotonic clock, insertion order
// is expiry order, so cleanup can stop at the first active window.
export function createRateLimit(capacity = 5000, clock = () => performance.now()) {
  const limits = new Map<string, { count: number; until: number }>()
  return (key: string, max: number): number => {
    const now = clock()
    const record = limits.get(key)
    if (record && record.until > now) {
      if (record.count >= max) return Math.ceil((record.until - now) / 1000)
      record.count++
      return 0
    }
    for (const [entry, window] of limits) {
      if (window.until > now) {
        if (limits.size >= capacity) return Math.ceil((window.until - now) / 1000)
        break
      }
      limits.delete(entry)
    }
    limits.set(key, { count: 1, until: now + 60000 })
    return 0
  }
}
