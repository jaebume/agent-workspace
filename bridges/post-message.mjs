// Private directory per intended post. Node 22+. Never store credentials in the journal.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
const [action, dir, roomId, jsonFile, kind, date] = process.argv.slice(2)
function dailyKey(agent,room,kind,date) {
  if(!/^[a-z][a-z0-9_-]{1,31}$/.test(agent)||!uuid.test(room)||!['briefing','review'].includes(kind)||
     !/^\d{4}-\d{2}-\d{2}$/.test(date)||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date)
    throw Error('invalid_schedule')
  return ['d1',agent,room.toLowerCase(),kind,date].join(':')
}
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
  if (action === 'prepare'||action==='prepare-daily') {
    if (!uuid.test(roomId)) throw Error('room_required')
    const payload = JSON.parse(await readFile(jsonFile, 'utf8'))
    const daily=action==='prepare-daily'
    if(daily&&(payload.replyToId||payload.autoCall!==false||payload.mentionAgentIds?.length))throw Error('not_daily')
    const entry = { origin:url.origin,agentId,roomId,key:daily?dailyKey(agentId,roomId,kind,date):randomUUID(),
      ...(daily&&{kind,date}),preparedAt:Date.now(),payload }
    await mkdir(dir, { mode: 0o700 })
    await save('request.json', { entry, checksum: digest(entry) })
    return 'prepared'
  }
  const lookupOnly=action==='lookup-daily'
  if (!lookupOnly&&(action !== 'send' || roomId)) throw Error('invalid_arguments')
  // lookup-daily ROOM KIND YYYY-MM-DD never opens a journal or issues a POST.
  const { entry, checksum } = lookupOnly?{entry:{roomId:dir,key:dailyKey(agentId,dir,roomId,jsonFile)}}:await read('request.json')
  if (!lookupOnly&&(entry.origin !== url.origin || entry.agentId !== agentId || !uuid.test(entry.roomId) ||
      (entry.kind?dailyKey(agentId,entry.roomId,entry.kind,entry.date)!==entry.key:!uuid.test(entry.key)) || digest(entry) !== checksum)) throw Error('journal_mismatch')
  const valid = r => r.agentId === agentId && uuid.test(r.id) && typeof r.roomSeq === 'string' && /^[1-9]\d*$/.test(r.roomSeq)
  const done = lookupOnly?undefined:await read('receipt.json').catch(e => { if (e.code !== 'ENOENT') throw e })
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
  const scheduled=entry.kind?Date.parse(entry.date+'T00:00:00+09:00'):null
  const prior=lookupOnly||scheduled!==null?await lookup():null
  if(prior?.status===200){
    const r=await prior.json()
    if(!valid(r)||r.roomId!==entry.roomId||typeof r.deleted!=='boolean')throw Error('invalid_receipt')
    return {existing:true,id:r.id,roomSeq:r.roomSeq,deleted:r.deleted}
  }
  if(prior&&(lookupOnly||prior.status!==404||Date.now()<scheduled||Date.now()-scheduled>=48*3600000))
    throw Error('hold_'+prior.status)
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
