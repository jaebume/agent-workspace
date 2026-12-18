import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { memorySession } from '../bridges/memory.js'
import { memoryAgents, secretLines, validName } from '../src/api/memory-policy.js'

assert.match(process.env.DB_NAME ?? '', /^agent_workspace_test(?:_[a-z0-9]+)?$/)
process.env.AW_SECRET ??= randomBytes(32).toString('hex')
process.env.PUBLIC_BASE_URL = 'http://localhost:4173'
process.env.AW_WORKSPACE_URL = process.env.PUBLIC_BASE_URL
const outbox = await mkdtemp(join(tmpdir(), 'aw-memory-test-'))
process.env.MEMORY_ADMIN_OUTBOX = outbox
const { buildApp } = await import('../src/api/app.js')
const { first, id, pool, write } = await import('../src/api/db.js')
const { issue, sha } = await import('../src/api/auth.js')
const { jobPolicy } = await import('../src/api/domain.js')
const base = '/api/v1/agent/memory'
const admin = '/api/v1/agent/memory-admin/credentials'
const doc = base + '/docs/memory.md'
const create = { 'if-none-match': '*' }
const match = (version: number) => ({ 'if-match': '"v' + version + '"' })

test('only API participants get the private memory exception for review jobs', () => {
  for (const agent of memoryAgents) {
    const rules = jobPolicy(agent, 'scheduled')
    assert.equal(rules.constraints.readOnly, true)
    assert.equal(rules.constraints.memoryWrite, 'private')
    assert.match(rules.preamble, /공유.*삭제.*복원/)
    assert.equal(jobPolicy(agent, 'manual').constraints.memoryWrite, 'none')
  }
  assert.equal(jobPolicy('reviewbot', 'realtime').constraints.memoryWrite, 'none')
})

test('Memory input policy', () => {
  for (const name of ['../x.md', '/a.md', 'A.md', 'a.txt', 'x..y.md', 'a/b/c/d.md']) assert.equal(validName(name), false)
  for (const sample of ['aw_', 'sk-', 'ghp_', 'github_pat_', 'xoxb-', 'AKIA', '-----BEGIN PRIVATE KEY-----',
    'eyJtest.eyJtest.', 'password=', '"token": "', 'Bearer ']) {
    assert.deepEqual(secretLines('ok\n' + sample + 'Z'.repeat(32)), [2])
  }
  assert.deepEqual(secretLines('점검 192.0.2.1'), [])
})

test('failed read blocks even a previously loaded document for the entire run', async () => {
  let calls = 0
  const client = memorySession('desktop', 'aw_' + issue(), async () => {
    calls++
    return calls === 1 ? Response.json({ ownerAgentId: 'desktop', code: 'memory_not_found' }, { status: 404 }) :
      Response.json({ code: 'not_found' }, { status: 404 })
  })
  assert.equal((await client.read('memory.md')).state, 'missing')
  await assert.rejects(client.read('context.md'))
  await assert.rejects(client.save('memory.md', 'new', randomUUID()), /blocked/)
  assert.equal(calls, 2)
})

test('Memory storage on disposable MariaDB', async t => {
  const app = await buildApp({ worker: false })
  t.after(async () => {
    await app.close()
    await pool.end()
    await rm(outbox, { recursive: true, force: true })
  })
  // Reuse only the known Windows review and Desktop routing fixtures from the full suite.
  const fixture = await first<{owner:string}>(pool,"SELECT owner_user_id owner FROM agents WHERE id='reviewbot' AND display_name='PC 테스트'")
  const owner = fixture?.owner ?? id()
  if (!fixture) await write(pool, "INSERT INTO users (id,display_name,role) VALUES (?,'Memory Test','owner')", [owner])
  for (const name of [...memoryAgents, 'reviewbot', 'memory-admin']) {
    if (fixture && name==='reviewbot') continue
    if (fixture && name==='desktop' && await first(pool,
      "SELECT id FROM agents WHERE id='desktop' AND display_name='desktop' AND adapter_type='http_bridge' AND owner_user_id=?",[owner])) continue
    await write(pool, `INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode)
      VALUES (?,?,?,'mock','scheduled')`, [name, name, owner])
  }
  async function credential(name: string, scopes = ['agent:memory']) {
    const token = 'aw_' + issue()
    const key = id()
    await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
      VALUES (?,?,'aw_test',?,?,UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [key, name, sha(token), JSON.stringify(scopes)])
    return { key, token }
  }
  const desktop = await credential('desktop')
  const peer = await credential('writer')
  const reviewbot = await credential('memory-admin', ['agent:memory-admin'])
  const chat = await credential('desktop', ['agent:post'])
  const call = (token: string, url: string, method: 'GET'|'PUT'|'DELETE'|'POST' = 'GET', payload?: object,
    headers: Record<string, string> = {}, key: string = randomUUID()) => app.inject({
    method, url, payload, headers: { authorization: 'Bearer ' + token, 'idempotency-key': key, ...headers },
  })
  const put = (url: string, content: string, headers: Record<string, string>, key?: string) =>
    call(desktop.token, url, 'PUT', { content }, headers, key)

  await t.test('Notetaker memory authorization stays private and disjoint', async () => {
    const notetaker = await credential('notetaker')
    const notetakerChat = await credential('notetaker', ['agent:post'])
    const core = await call(notetaker.token, base + '/docs?include=content&set=core')
    assert.equal(core.statusCode, 200)
    for (const d of core.json().docs) assert.equal(d.ownerAgentId, 'notetaker')
    assert.equal((await call(notetaker.token, doc, 'PUT', { content: 'Notetaker isolated CI private evidence' }, create)).statusCode, 201)
    assert.equal((await call(desktop.token, doc)).statusCode, 404)
    assert.equal((await call(notetaker.token, base + '/shared/desktop/memory.md')).statusCode, 404)
    assert.equal((await call(notetaker.token, '/api/v1/agent/profile')).statusCode, 403)
    assert.equal((await call(notetaker.token, admin)).statusCode, 403)
    assert.equal((await call(notetakerChat.token, doc)).statusCode, 403)
  })

  await t.test('chat, personal, admin and mixed credentials are disjoint', async () => {
    for (const token of [desktop.token, reviewbot.token]) assert.equal((await call(token, '/api/v1/agent/profile')).statusCode, 403)
    for (const token of [chat.token, reviewbot.token, (await credential('reviewbot')).token,
      (await credential('reader', ['agent:memory','agent:post'])).token]) assert.equal((await call(token, doc)).statusCode, 403)
    assert.equal((await call(desktop.token, admin)).statusCode, 403)
    assert.equal((await call(desktop.token, doc, 'PUT', { content: 'bad', agentId: 'writer' }, create)).statusCode, 400)
    assert.equal((await call(desktop.token, doc)).json().code, 'memory_not_found')
    assert.equal((await put(doc, 'test', {})).statusCode, 428)
    assert.equal((await put(doc, 'test', create, '')).statusCode, 400)
    const secret = 'sk-' + issue()
    const refusal = await put(doc, 'safe\n' + secret, create)
    assert.equal(refusal.statusCode, 422)
    assert.deepEqual(refusal.json().lines, [2])
    assert.ok(!refusal.body.includes(secret))
    assert.ok(!await first(pool, 'SELECT id FROM audit_logs WHERE LOCATE(?,detail)>0', [secret]))
    assert.equal((await put(doc, '가'.repeat(21846), create)).statusCode, 413)
  })

  await t.test('discover core, trash, history and restore without reading an attachment', async () => {
    const listing = (await call(desktop.token, base + '/docs')).json()
    assert.equal(listing.links?.core, base + '/docs?include=content&set=core')
    assert.equal(listing.links.shared, base + '/shared')
    assert.equal(listing.limits.maxBytes, 65536)
    const core = (await call(desktop.token, listing.links.core)).json()
    assert.deepEqual(core.docs.map((d: {name: string}) => d.name), ['agents.md','context.md','memory.md'])
    for (const d of core.docs) {
      assert.equal(d.state, 'missing')
      assert.equal(d.ownerAgentId, 'desktop')
      assert.equal(d.content, null)
    }
    assert.equal((await call(chat.token, listing.links.core)).statusCode, 403)
    assert.equal((await call(desktop.token, base + '/docs?include=unknown')).statusCode, 400)
  })

  await t.test('conditional creation, replay, concurrent writes and undelete', async () => {
    const key = randomUUID()
    const content = '가'.repeat(21845) + '!'
    const initial = await put(doc, content, create, key)
    assert.equal(initial.statusCode, 201, initial.json().code)
    assert.equal(initial.json().sizeBytes, 65536)
    assert.equal(initial.headers.etag, '"v1"')
    assert.equal(initial.json().etag, initial.headers.etag)
    assert.equal(initial.json().sizeWarning, true)
    const docList = (await call(desktop.token, base + '/docs')).json()
    assert.ok(!('content' in docList.docs[0]))
    assert.equal(docList.docs[0].links.history, base + '/versions/memory.md')
    assert.equal(docList.docs[0].links.restore, base + '/restore/memory.md')
    const batch = (await call(desktop.token, base + '/docs?include=content')).json()
    assert.equal(batch.docs[0].content, content)
    assert.equal(batch.docs[0].etag, '"v1"')
    assert.equal(batch.docs[0].untrusted, true)
    assert.deepEqual((await call(peer.token, base + '/docs?include=content')).json().docs, [])
    assert.equal((await put(doc, content, match(1))).json().version, 1)
    assert.equal((await put(doc, content, match(1), key)).statusCode, 422)
    assert.equal((await call(peer.token, doc)).statusCode, 404)
    assert.equal((await call(peer.token, doc, 'PUT', { content: 'bad' }, match(1))).statusCode, 412)
    const race = await Promise.all(['one', 'two'].map(s => put(doc, s, match(1))))
    assert.deepEqual(race.map(r => r.statusCode).sort(), [200, 412])
    assert.deepEqual((await put(doc, content, create, key)).json(), initial.json())
    const read = (await call(desktop.token, doc)).json()
    assert.equal(read.version, 2)
    assert.equal(read.etag, '"v2"')
    assert.equal(read.sizeWarning, false)
    assert.equal(read.untrusted, true)
    assert.equal(read.sha256, sha(read.content))
    assert.equal((await call(desktop.token, doc, 'DELETE', undefined, match(2))).statusCode, 200)
    assert.equal((await call(desktop.token, doc)).json().state, 'deleted')
    assert.equal((await put(doc, 'reset', create)).statusCode, 412)
    assert.equal((await put(doc, 'reset', match(3))).statusCode, 409)
    assert.equal((await call(desktop.token, base + '/docs')).json().docs.length, 0)
    assert.equal((await call(desktop.token, base + '/docs?includeDeleted=1')).json().docs.length, 1)
    assert.equal((await call(desktop.token, docList.links.trash)).json().docs[0].state, 'deleted')
    assert.equal((await call(desktop.token, docList.links.core)).json().docs[2].state, 'deleted')
    const restore = base + '/restore/memory.md'
    assert.equal((await call(desktop.token, restore, 'POST', { version: 3 }, match(3))).statusCode, 409)
    assert.equal((await call(desktop.token, restore, 'POST', { version: 2 }, match(3))).json().version, 4)
    const versions = base + '/versions/memory.md'
    assert.equal((await call(desktop.token, versions)).json().versions.length, 4)
    assert.equal((await call(peer.token, versions + '?version=2')).statusCode, 404)
    assert.equal((await call(desktop.token, versions + '?version=4')).json().content, read.content)
  })

  await t.test('only live shared documents are visible to peers', async () => {
    const path = base + '/docs/shared/lessons.md'
    const shared = base + '/shared/desktop/lessons.md'
    assert.equal((await put(path, '공유 후보', create)).statusCode, 201)
    assert.equal((await call(peer.token, base + '/shared')).json().docs.length, 1)
    const candidate = (await call(peer.token, shared)).json()
    assert.equal(candidate.content, '공유 후보')
    assert.equal(candidate.untrusted, true)
    assert.equal(candidate.ownerAgentId, 'desktop')
    assert.ok(!candidate.links?.restore && !candidate.links?.history)
    assert.equal((await call(peer.token, base + '/shared')).json().docs[0].untrusted, true)
    assert.equal((await call(peer.token, base + '/shared/desktop/memory.md')).statusCode, 404)
    assert.equal((await call(peer.token, shared, 'PUT', { content: 'no' }, match(1))).statusCode, 404)
    assert.equal((await call(desktop.token, path, 'DELETE', undefined, match(1))).statusCode, 200)
    assert.equal((await call(peer.token, shared)).statusCode, 404)
  })

  await t.test('two independent sessions carry context through the API', async () => {
    let calls = 0
    const transport: typeof fetch = async (url, options) => {
      calls++
      const path = new URL(String(url))
      const result = await app.inject({ url: path.pathname + path.search, method: options?.method === 'PUT' ? 'PUT' : 'GET',
        headers: Object.fromEntries(new Headers(options?.headers)), payload: options?.body as string | undefined })
      return Response.json(result.json(), { status: result.statusCode, headers: { etag: String(result.headers.etag) } })
    }
    const firstRun = memorySession('writer', peer.token, transport)
    assert.equal((await firstRun.readCore()).get('context.md')?.state, 'missing')
    assert.equal(calls, 1)
    assert.ok(await firstRun.save('context.md', '두 번째 실행에서 대조', randomUUID()))
    const nextRun = memorySession('writer', peer.token, transport)
    assert.equal((await nextRun.readCore()).get('context.md')?.content, '두 번째 실행에서 대조')
    assert.ok(await nextRun.save('context.md', '적용 확인', randomUUID()))
    await nextRun.read('shared/lessons.md')
    await assert.rejects(nextRun.save('shared/lessons.md', 'blocked', randomUUID()), /blocked/)
    const restricted = memorySession('writer', peer.token, transport, 'none')
    await restricted.readCore()
    await assert.rejects(restricted.save('context.md', 'blocked', randomUUID()), /blocked/)
    const bad = memorySession('writer', peer.token, async (url, options) => {
      const response = await transport(url, options)
      if (!String(url).includes('set=core')) return response
      const data = await response.json()
      data.docs[1].content = 'tampered'
      return Response.json(data)
    })
    await bad.read('agents.md')
    await assert.rejects(bad.readCore(), /Invalid memory content/)
    await assert.rejects(bad.save('agents.md', 'blocked', randomUUID()), /blocked/)
  })

  await t.test('UTF-8 warning threshold and private monthly archives', async () => {
    const path = base + '/docs/archive/2026-12.md'
    const small = '한'.repeat(5461)
    assert.equal((await put(path, small, create)).json().sizeWarning, false)
    const changed = await put(path, small + '!', match(1))
    assert.equal(changed.json().sizeBytes, 16384)
    assert.equal(changed.json().sizeWarning, true)
    assert.equal((await call(peer.token, path)).statusCode, 404)
    assert.ok(!(await call(desktop.token, base + '/docs?include=content&set=core')).body.includes('2026-12.md'))
    assert.equal((await call(desktop.token, base + '/docs?set=trash')).json().docs.length, 1)
  })

  await t.test('rotation delivers a file only, replays safely and protects the last working token', async () => {
    const rotate = (name: string, key?: string) => call(reviewbot.token, admin + '/' + name + '/rotate', 'POST', {}, {}, key)
    const revoke = (key: string) => call(reviewbot.token, admin + '/' + key + '/revoke', 'POST')
    assert.equal((await rotate('reviewbot')).statusCode, 403)
    assert.equal((await revoke(chat.key)).statusCode, 404)
    const key = randomUUID()
    const rotation = await rotate('desktop', key)
    assert.equal(rotation.statusCode, 201, rotation.json().code)
    assert.deepEqual((await rotate('desktop', key)).json(), rotation.json())
    assert.deepEqual(await readdir(outbox), [rotation.json().deliveryFile])
    const replacement = (await readFile(join(outbox, rotation.json().deliveryFile), 'utf8')).trim()
    assert.ok(!rotation.body.includes(replacement))
    const inventory = await call(reviewbot.token, admin)
    assert.ok(!inventory.body.includes(replacement) && !inventory.body.includes(sha(replacement)))
    assert.ok(!await first(pool, 'SELECT id FROM audit_logs WHERE LOCATE(?,detail)>0', [replacement]))
    assert.equal((await rotate('desktop')).statusCode, 409)
    assert.equal((await revoke(desktop.key)).statusCode, 409)
    assert.equal((await call(replacement, '/api/v1/agent/profile')).statusCode, 403)
    assert.equal((await call(replacement, doc + '?bad=1')).statusCode, 400)
    assert.equal((await revoke(desktop.key)).statusCode, 409)
    assert.equal((await call(replacement, doc)).json().version, 4)
    assert.equal((await revoke(desktop.key)).statusCode, 200)
    assert.equal((await call(desktop.token, doc)).statusCode, 401)
    assert.equal((await rotate('desktop')).statusCode, 429)
    assert.equal((await call(chat.token, '/api/v1/agent/profile')).statusCode, 200)
  })

  await t.test('rate limit and per-agent capacity apply to concurrent creation and restoration', async () => {
    const a = await credential('analyst'), b = await credential('analyst')
    const add = (token: string, i: number) => call(token, base + '/docs/archive/n' + i + '.md', 'PUT', { content: 'test' }, create)
    for (let i = 0; i < 30; i++) assert.equal((await add(a.token, i)).statusCode, 201)
    assert.equal((await add(a.token, 30)).statusCode, 429)
    for (let i = 30; i < 49; i++) assert.equal((await add(b.token, i)).statusCode, 201)
    const race = await Promise.all([49, 50].map(i => add(b.token, i)))
    assert.deepEqual(race.map(r => r.statusCode).sort(), [201, 409])
    await call(b.token, base + '/docs/archive/n0.md', 'DELETE', undefined, match(1))
    assert.equal((await add(b.token, 51)).statusCode, 201)
    const restore = await call(b.token, base + '/restore/archive/n0.md', 'POST', { version: 1 }, match(2))
    assert.equal(restore.json().code, 'memory_doc_limit')
  })

  const session = issue()
  await write(pool, 'INSERT INTO user_sessions(token_hash,user_id,expires_at) VALUES (?,?,UTC_TIMESTAMP(6)+INTERVAL 1 HOUR)', [sha(session), owner])
  await t.test('owner overview only exposes metadata', async () => {
    assert.equal((await call(reviewbot.token, '/api/v1/memory')).statusCode, 401)
    const view = await app.inject({ url: '/api/v1/memory', cookies: { '__Host-aw_session': session } })
    assert.equal(view.statusCode, 200)
    assert.equal(view.json().agents.length, memoryAgents.length)
    assert.ok(!view.body.includes('"content"') && !view.body.includes('token_hash') && !view.body.includes(desktop.token))
  })
  await t.test('browser overview on mobile and desktop', { skip: process.env.AW_TEST_BROWSER !== '1' }, async () => {
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage()
      await page.context().addCookies([{ name: '__Host-aw_session', value: session, url: origin.replace('http:', 'https:') + '/' }])
      await page.goto(origin + '/memory')
      await page.getByRole('button', { name: /desktop/ }).click({ timeout: 5000 })
      await page.getByText('memory.md', { exact: true }).waitFor({ timeout: 5000 })
      await page.getByText(/정리 권장/).waitFor({ timeout: 5000 })
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 844 })
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      }
      await page.getByRole('button', { name: /analyst/ }).click()
      await page.getByText(/문서 50 \/ 50/).waitFor({ timeout: 5000 })
    } finally { await browser.close() }
  })
})
