// Private directory per intended post. Node 22+. Never store credentials in the journal.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
const [action, dir, roomId, jsonFile] = process.argv.slice(2)
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const read = async name => JSON.parse(await readFile(join(dir, name), 'utf8'))
async function save(name, data) {
  const tmp = join(dir, randomUUID() + '.tmp')
  const file = await open(tmp, 'wx', 0o600)
  try { await file.writeFile(JSON.stringify(data)); await file.sync() } finally { await file.close() }
  await rename(tmp, join(dir, name))
}
async function main() {
  const url = new URL(process.env.AW_WORKSPACE_URL)
  if (url.origin + '/' !== url.href || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw Error('invalid_origin')
  const agentId = process.env.AW_EXPECTED_AGENT_ID
  if (!agentId) throw Error('agent_required')
  if (action === 'prepare') {
    if (!uuid.test(roomId)) throw Error('room_required')
    const payload = JSON.parse(await readFile(jsonFile, 'utf8'))
    const entry = { origin: url.origin, agentId, roomId, key: randomUUID(), preparedAt: Date.now(), payload }
    await mkdir(dir, { mode: 0o700 })
    await save('request.json', { entry, checksum: digest(entry) })
    return 'prepared'
  }
  if (action !== 'send' || roomId) throw Error('invalid_arguments')
  const { entry, checksum } = await read('request.json')
  if (entry.origin !== url.origin || entry.agentId !== agentId || !uuid.test(entry.roomId) ||
      !uuid.test(entry.key) || digest(entry) !== checksum) throw Error('journal_mismatch')
  const valid = r => r.agentId === agentId && uuid.test(r.id) && typeof r.roomSeq === 'string' && /^[1-9]\d*$/.test(r.roomSeq)
  const done = await read('receipt.json').catch(e => { if (e.code !== 'ENOENT') throw e })
  if (done !== undefined) {
    if (!valid(done) || done.checksum !== checksum) throw Error('invalid_receipt')
    return done
  }
  const token = (await readFile(process.env.AW_AGENT_TOKEN_FILE, 'utf8')).trim()
  const request = (path, extra) => fetch(url.origin + '/api/v1/agent' + path, {
    redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + token, ...(extra && { 'Idempotency-Key': entry.key }),
      ...(extra?.body && { 'Content-Type': 'application/json' }) }, ...extra })
  const profile = await request('/profile')
  if (!profile.ok || (await profile.json()).agentId !== agentId) throw Error('wrong_agent')
  const base = '/rooms/' + entry.roomId
  const age = Date.now() - entry.preparedAt
  const lookup = () => request(base + '/post-receipt', { method: 'GET' })
  const stale = !Number.isSafeInteger(age) || age < 0 || age >= 47 * 3600000
  let res = stale ? await lookup() : await request(base + '/messages', {
    method: 'POST', body: JSON.stringify(entry.payload) })
  if (res.status === 409 && (await res.json()).code === 'post_already_recorded') res = await lookup()
  if (res.status !== 201 && res.status !== 200) throw Error('hold_' + res.status)
  const r = await res.json()
  if (!valid(r) || (res.status === 200 ? r.roomId !== entry.roomId || typeof r.deleted !== 'boolean' : r.proactive !== true))
    throw Error('invalid_receipt')
  const receipt = { checksum, agentId, id: r.id, roomSeq: r.roomSeq, deleted: r.deleted === true }
  await save('receipt.json', receipt)
  return receipt
}
try { console.log(JSON.stringify(await main())) }
catch (e) {
  console.error(/^hold_\d+$/.test(e.message) ? e.message : 'hold_for_review')
  process.exitCode = 1
}
