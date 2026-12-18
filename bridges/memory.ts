import { createHash } from 'node:crypto'
import { coreMemoryNames, validName, memoryAgents } from '../src/api/memory-policy.js'

const hash = (s: string) => createHash('sha256').update(s).digest('hex')
type Snapshot = { state: 'missing' | 'active' | 'deleted'; content: string | null; etag?: string; untrusted: true }
function checked(data: Record<string, unknown>, agentId: string, name: string, etag: unknown): Snapshot {
  if (data.ownerAgentId !== agentId || data.name !== name || data.untrusted !== true ||
      typeof data.version !== 'number' || !Number.isSafeInteger(data.version) || data.version < 1 ||
      typeof etag !== 'string' || etag !== '"v' + data.version + '"' || (data.etag !== undefined && data.etag !== etag)) {
    throw Error('Invalid memory response')
  }
  if (data.state === 'deleted' && data.content === null) return { state: 'deleted', content: null, etag, untrusted: true }
  if (data.state !== 'active' || typeof data.content !== 'string' || hash(data.content) !== data.sha256) {
    throw Error('Invalid memory content')
  }
  return { state: 'active', content: data.content, etag, untrusted: true }
}

// Instantiate once per run. Keep this object and its credential outside model context.
export function memorySession(agentId: string, token: string, send: typeof fetch = fetch, memoryWrite: 'private' | 'none' = 'private') {
  if (!memoryAgents.includes(agentId) || !/^aw_[a-z0-9_-]{1,160}$/i.test(token)) throw Error('Invalid memory configuration')
  const origin = new URL(process.env.AW_WORKSPACE_URL ?? '')
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname))) {
    throw Error('Memory requires HTTPS or local development')
  }
  const endpoint = origin.origin + '/api/v1/agent/memory/docs'
  const seen = new Map<string, Snapshot>()
  let blocked = false
  const headers = { Authorization: 'Bearer ' + token }
  async function readCore() {
    try {
      const response = await send(endpoint + '?include=content&set=core',
        { redirect: 'error', headers, signal: AbortSignal.timeout(15000) })
      const data = await response.json()
      if (response.status !== 200 || data.ownerAgentId !== agentId || !Array.isArray(data.docs) ||
          data.docs.length !== coreMemoryNames.length) throw Error('Incomplete memory snapshot')
      const result = new Map<string, Snapshot>()
      for (const name of coreMemoryNames) {
        const doc = data.docs.find((d: {name: string}) => d.name === name)
        if (!doc || doc.ownerAgentId !== agentId || doc.untrusted !== true) throw Error('Unconfirmed core document')
        result.set(name, doc.state === 'missing' && doc.content === null && doc.etag === undefined && doc.version === undefined
          ? { state: 'missing', content: null, untrusted: true } : checked(doc, agentId, name, doc.etag))
      }
      for (const [name, snapshot] of result) seen.set(name, { ...snapshot })
      return result
    } catch (error) {
      blocked = true
      throw error
    }
  }
  async function read(name: string): Promise<Snapshot> {
    try {
      if (!validName(name)) throw Error('Invalid document name')
      const response = await send(endpoint + '/' + name, { redirect: 'error', headers, signal: AbortSignal.timeout(15000) })
      const data = await response.json()
      if (data.ownerAgentId !== agentId) throw Error('Unconfirmed memory owner')
      const etag = response.headers.get('etag')
      let snapshot: Snapshot
      if (response.status === 404 && data.code === 'memory_not_found') {
        snapshot = { state: 'missing', content: null, untrusted: true }
      } else {
        if (response.status !== 200) throw Error('Invalid memory response')
        snapshot = checked(data, agentId, name, etag)
      }
      seen.set(name, snapshot)
      return { ...snapshot }
    } catch (error) {
      blocked = true
      throw error
    }
  }
  async function save(name: string, content: string, key: string) {
    const previous = seen.get(name)
    if (blocked || memoryWrite !== 'private' || name.startsWith('shared/') || !previous || previous.state === 'deleted') {
      throw Error('Memory write blocked')
    }
    if (previous.content === content) return false
    const condition: Record<string, string> = previous.etag ? { 'If-Match': previous.etag } : { 'If-None-Match': '*' }
    try {
      const response = await send(endpoint + '/' + name, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { ...headers, ...condition, 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ content }),
      })
      if (!response.ok) throw Error('Memory write failed (' + response.status + ')')
      const receipt = await response.json()
      const current = await read(name)
      if (receipt.ownerAgentId !== agentId || receipt.name !== name || receipt.sha256 !== hash(content) ||
          current.etag !== response.headers.get('etag') || current.content !== content) throw Error('Memory write not confirmed')
      return true
    } catch (error) {
      blocked = true
      throw error
    }
  }
  return { read, readCore, save }
}
