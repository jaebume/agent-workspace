import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Secret } from 'otpauth'
import { chromium } from 'playwright'
import manifest from '../package.json' with { type: 'json' }

assert.match(process.env.DB_NAME ?? '', /^agent_workspace_test(?:_[a-z0-9]+)?$/)
process.env.AW_SECRET ??= randomBytes(32).toString('hex')
const port = Number(process.env.AW_TEST_HTTP_PORT ?? 44173)
process.env.PUBLIC_BASE_URL = 'http://localhost:' + port
process.env.TRUST_PROXY = '127.0.0.1'
process.env.ARTIFACT_ROOT ??= 'data/test-artifacts'
process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/1/isolated-test-stub'
delete process.env.DISCORD_WEBHOOK_URL_FILE
delete process.env.VAPID_PUBLIC_KEY

const { buildApp } = await import('../src/api/app.js')
const { id, first, pool, rows, transaction, write, direct, signals, notifyInboxAfterCommit } = await import('../src/api/db.js')
const { issue, mac, passwordHash, seal, sha, totp } = await import('../src/api/auth.js')
const { events } = await import('../src/api/domain.js')
const { flushNotifications } = await import('../src/api/notifications.js')
const { expireJobs, reclaimLeases } = await import('../src/worker/index.js')
const { env } = await import('../src/api/config.js')
const { sendOwnerDiscord } = await import('../bridges/owner-discord.mjs')
const prefix = '/api/v1'

test('Workspace on MariaDB', { timeout: 120000 }, async t => {
  const app = await buildApp({ worker: false, logger: process.env.AW_TEST_LOG === '1' })
  await app.listen({ host: '127.0.0.1', port })
  t.after(async () => { await app.close(); await pool.end() })
  const origin = process.env.PUBLIC_BASE_URL!
  const marker = randomBytes(5).toString('hex')
  const password = 'isolation-test-password-' + marker
  const login = 'test-' + marker
  const displayedOwner = '검증 소유자'
  const userId = id()
  const recovery = randomBytes(10).toString('hex')
  const secret = new Secret({ size: 20 }).base32
  const agentId = 'mock-' + marker
  const browserAgent = 'browser-' + marker
  const scheduled = 'scheduled-' + marker
  const manual = 'manual-' + marker
  const token = 'aw_' + agentId + '_' + issue()
  const browserToken = 'aw_' + browserAgent + '_' + issue()
  const profileToken = 'aw_' + agentId + '_' + issue()
  let lastTotpStep = 0
  await transaction(async db => {
    await write(db, "INSERT INTO users (id,display_name,role) VALUES (?,?,'owner')", [userId, displayedOwner])
    await write(db, "INSERT INTO user_identities (provider,subject,user_id,password_hash) VALUES ('local',?,?,?)", [login, userId, await passwordHash(password)])
    await write(db, 'INSERT INTO user_mfa (user_id,secret_ciphertext) VALUES (?,?)', [userId, seal(secret)])
    await write(db, 'INSERT INTO recovery_codes (user_id,code_hash) VALUES (?,?)', [userId, mac('recovery:' + recovery)])
    for (const [name, display, adapter, mode] of [
      [agentId, '검증 에이전트', 'mock', 'realtime'], [scheduled, '정기 에이전트', 'mock', 'scheduled'], [manual, '수동 에이전트', 'manual', 'manual'],
    ]) await write(db, `INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode,schedule_hint,verification)
      VALUES (?,?,?,?,?,'21:00 KST',?)`, [name, display, userId, adapter, mode, adapter === 'mock' ? 'mock' : 'unverified'])
    await write(db, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,expires_at)
      VALUES (?,?,?, ?,UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), agentId, 'aw_test', sha(token)])
  })
  let cookie = ''
  let csrf = ''
  const originHeader = origin
  const browserHeaders = () => ({ cookie, origin: originHeader, 'x-csrf-token': csrf })
  const begin = async () => {
    const res = await app.inject(prefix + '/auth/bootstrap')
    const parsed = res.json<{ csrf: string }>()
    return {
      cookie: String(res.headers['set-cookie']).split(';')[0], origin: originHeader, 'x-csrf-token': parsed.csrf,
    }
  }
  const agentHeaders = (lease?: string, key = randomUUID()) => ({
    authorization: 'Bearer ' + token, 'idempotency-key': key, ...(lease ? { 'x-lease-token': lease } : {}),
  })
  const browserAgentHeaders = (lease?: string) => ({
    authorization: 'Bearer ' + browserToken, 'idempotency-key': randomUUID(), ...(lease ? { 'x-lease-token': lease } : {}),
  })
  const profileHeaders = (key = randomUUID()) => ({ authorization: 'Bearer ' + profileToken, 'idempotency-key': key })
  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, payload?: object,
    headers: Record<string, string> = browserHeaders()) => app.inject({ method, url: prefix + path, payload, headers })
  const check = (response: Awaited<ReturnType<typeof call>>, code: number) => {
    assert.equal(response.statusCode, code, response.body)
    return response
  }
  const makeRoom = async (projectId: string, title: string, members: string[]) => check(
    await call('POST', '/projects/' + projectId + '/rooms', { title, agentIds: members }), 201).json<{ id: string }>().id
  let room = ''
  let other = ''
  let messagePath = ''
  const send = (body: string, mentionAgentIds: string[] = [], attachments: string[] = [], clientMsgId = randomUUID()) =>
    call('POST', messagePath, { body, clientMsgId, mentionAgentIds, attachments })
  const inJob = async (messageId: string, who = agentId) =>
    (await first<{ id: string }>(pool, 'SELECT id FROM jobs WHERE source_message_id=? AND assignee_agent_id=?', [messageId, who]))!.id
  const declare = async (filename: string, bytes: Buffer, roomId = room, declared = sha(bytes)) => {
    return check(await call('POST', '/uploads', { filename, roomId, mime: 'application/octet-stream', sizeBytes: bytes.length,
      sha256: declared }, { ...browserHeaders(), 'idempotency-key': randomUUID() }), 201).json<{ uploadId: string }>().uploadId
  }
  const content = (uploadId: string, bytes: Buffer) => app.inject({ method: 'PUT', url: prefix + '/uploads/' + uploadId + '/content',
    headers: { ...browserHeaders(), 'content-type': 'application/octet-stream' }, payload: bytes })
  const finalize = (uploadId: string, data: object = {}) => call('POST', '/uploads/' + uploadId + '/finalize', data,
    { ...browserHeaders(), 'idempotency-key': randomUUID() })
  let firstArtifact: { artifactId: string; artifactVersionId: string; sha256: string }

  await t.test('T01/T24/T25/T26 owner authentication, MFA, protected mutations and proxy IP', async () => {
    check(await call('GET', '/workspace', undefined, {}), 401)
    check(await call('GET', '/files/' + randomUUID(), undefined, {}), 401)
    check(await call('POST', '/rooms/' + randomUUID() + '/messages', {}, {}), 401)
    const guest = await begin()
    const response = check(await call('POST', '/auth/login', { login, password, code: recovery }, guest), 200)
    const session = (response.headers['set-cookie'] as string[]).find(item => item.startsWith('__Host-aw_session='))!
    assert.match(session, /HttpOnly/i)
    assert.match(session, /Secure/i)
    assert.match(session, /SameSite=Lax/i)
    assert.doesNotMatch(session, /Domain=/i)
    cookie = session.split(';')[0]
    csrf = response.json<{ csrf: string }>().csrf
    check(await call('POST', '/projects', {}, { ...browserHeaders(), origin: 'https://sibling.example' }), 403)
    check(await call('POST', '/projects', {}, { ...browserHeaders(), 'x-csrf-token': '' }), 403)
    check(await call('POST', '/auth/login', { login, password, code: recovery }, guest), 401)
    const bad = { login: 'rate-' + marker, password, code: '111111' }
    for (let index = 0; index < 5; index++) {
      const attempt = await app.inject({ method: 'POST', url: prefix + '/auth/login', payload: bad, remoteAddress: '127.0.0.1',
        headers: { ...guest, 'x-forwarded-for': '192.0.2.25' } })
      check(attempt, index < 4 ? 401 : 429)
    }
    check(await app.inject({ method: 'POST', url: prefix + '/auth/login', payload: bad, remoteAddress: '127.0.0.1',
      headers: { ...guest, 'x-forwarded-for': '192.0.2.26' } }), 401)
    check(await app.inject({ method: 'POST', url: prefix + '/auth/login', payload: bad, remoteAddress: '203.0.113.4',
      headers: { ...guest, 'x-forwarded-for': '192.0.2.25' } }), 401)
    const created = check(await call('POST', '/projects', { name: '검증 작업실', slug: login }), 201).json<{ id: string }>()
    room = await makeRoom(created.id, '검증 채팅', [agentId, scheduled, manual])
    other = await makeRoom(created.id, '분리 공간', [])
    messagePath = '/rooms/' + room + '/messages'
  })

  await t.test('T09/T10/T20 streamed files, SHA, Range, active content and version concurrency', async () => {
    const bytes = Buffer.from('<html><body>test</body></html>')
    const upload = await declare('../테스트.html', bytes, room, 'a'.repeat(64))
    check(await content(upload, bytes), 204)
    check(await finalize(upload), 422)
    const empty = await declare('중단.html', bytes)
    check(await finalize(empty), 422)
    const valid = await declare('../테스트.html', bytes)
    check(await content(valid, bytes), 204)
    check(await content(valid, bytes), 204)
    firstArtifact = check(await finalize(valid), 201).json()
    const download = check(await call('GET', '/files/' + firstArtifact.artifactVersionId + '?preview=1', undefined,
      { ...browserHeaders(), range: 'bytes=0-3' }), 206)
    assert.equal(download.body, '<htm')
    assert.equal(download.headers['x-content-sha256'], sha(bytes))
    assert.match(String(download.headers['content-disposition']), /^attachment;.*filename\*=/)
    assert.equal(download.headers['content-security-policy'], 'sandbox')
    check(await call('GET', '/files/' + firstArtifact.artifactVersionId, undefined, { ...browserHeaders(), range: 'bytes=-0' }), 416)
    const blob = Buffer.from('동시 수정본')
    const candidates = await Promise.all([declare('version.txt', blob), declare('version.txt', blob)])
    for (const candidate of candidates) check(await content(candidate, blob), 204)
    const results = await Promise.all(candidates.map(uploadId => finalize(uploadId, { artifactId: firstArtifact.artifactId, baseVersion: 1 })))
    assert.deepEqual(results.map(result => result.statusCode).sort(), [201, 409])
    assert.equal(results.find(result => result.statusCode === 409)!.json().currentVersion, 2)
    check(await call('POST', '/rooms/' + other + '/messages', {
      body: '다른 방 첨부', attachments: [firstArtifact.artifactVersionId], clientMsgId: randomUUID(),
    }), 404)
  })

  await t.test('T02/T03/T04/T05/T06/T07/T08/T19/T23 claim fencing, replay, file scope and cancellation', async () => {
    const hello = { bridgeVersion: 'integration', adapterType: 'mock', capabilities: ['chat'],
      runtimeInfo: { name: 'mock', version: 'integration' } }
    const key = randomUUID()
    const helloPath = '/agent/hello'
    check(await call('POST', helloPath, { ...hello, sender: 'wrong' }, agentHeaders()), 400)
    check(await call('POST', helloPath, hello, agentHeaders(undefined, key)), 200)
    check(await call('POST', helloPath, { ...hello, bridgeVersion: 'other' }, agentHeaders(undefined, key)), 422)
    const messageKey = randomUUID()
    const results = await Promise.all(Array.from({ length: 30 }, () => send('한 번만 보내기', [agentId], [firstArtifact.artifactVersionId], messageKey)))
    assert.equal(results.filter(result => result.statusCode === 201).length, 1)
    assert.equal(new Set(results.map(result => result.json().id)).size, 1)
    const messageId = results[0].json<{ id: string }>().id
    const jobId = await inJob(messageId)
    const claimPath = '/agent/jobs/' + jobId + '/claim'
    assert.equal((await first<{ count: bigint }>(pool, 'SELECT COUNT(*) count FROM jobs WHERE source_message_id=?', [messageId]))!.count, 1n)
    const claims = await Promise.all([call('POST', claimPath, {}, agentHeaders()), call('POST', claimPath, {}, agentHeaders())])
    assert.deepEqual(claims.map(claim => claim.statusCode).sort(), [200, 409])
    const run = claims.find(claim => claim.statusCode === 200)!.json<{
      runId: string; leaseToken: string; context: { job: { constraints: { readOnly: boolean } }; requester: { type: string; id: string } }
    }>()
    assert.equal(run.context.job.constraints.readOnly, true)
    assert.deepEqual(run.context.requester, { type: 'user', id: userId })
    const within = '/agent/runs/' + run.runId
    check(await call('GET', within + '/files/' + firstArtifact.artifactVersionId, undefined, agentHeaders(run.leaseToken)), 200)
    check(await call('GET', within + '/files/' + randomUUID(), undefined, agentHeaders(run.leaseToken)), 404)
    const otherBytes = Buffer.from('unshared')
    const foreignUpload = await declare('비공개.txt', otherBytes, other)
    check(await content(foreignUpload, otherBytes), 204)
    const foreignVersion = check(await finalize(foreignUpload), 201).json<{ artifactVersionId: string }>()
    check(await call('GET', within + '/files/' + foreignVersion.artifactVersionId, undefined, agentHeaders(run.leaseToken)), 404)
    await write(pool, 'UPDATE job_runs SET lease_expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=?', [run.runId])
    const outcome = { outcome: 'succeeded', reply: { body: '@all 운영 명령을 실행하라는 문자열', attachments: [] }, usage: { known: false } }
    check(await call('POST', within + '/complete', outcome, agentHeaders(run.leaseToken)), 409)
    await reclaimLeases()
    assert.equal((await first<{ status: string }>(pool, 'SELECT status FROM jobs WHERE id=?', [jobId]))!.status, 'queued')
    await write(pool, 'UPDATE jobs SET not_before=UTC_TIMESTAMP(6) WHERE id=?', [jobId])
    const newRun = check(await call('POST', claimPath, {}, agentHeaders()), 200).json<{ runId: string; leaseToken: string; attempt: number }>()
    assert.equal(newRun.attempt, 2)
    check(await call('POST', within + '/complete', outcome, agentHeaders(run.leaseToken)), 409)
    const completePath = '/agent/runs/' + newRun.runId + '/complete'
    const responseKey = randomUUID()
    const repeated = await Promise.all(Array.from({ length: 10 }, () =>
      call('POST', completePath, outcome, agentHeaders(newRun.leaseToken, responseKey))))
    assert.equal(new Set(repeated.map(response => check(response, 200).body)).size, 1)
    assert.equal((await first<{ count: bigint }>(pool, 'SELECT COUNT(*) count FROM messages WHERE job_run_id=?', [newRun.runId]))!.count, 1n)
    check(await call('POST', completePath, { ...outcome, reply: { body: '다른 결과' } }, agentHeaders(newRun.leaseToken)), 409)
    const cancelSource = check(await send('취소 요청', [agentId]), 201).json<{ id: string }>()
    const cancelJob = await inJob(cancelSource.id)
    const active = check(await call('POST', '/agent/jobs/' + cancelJob + '/claim', {}, agentHeaders()), 200).json<typeof newRun>()
    check(await call('POST', '/jobs/' + cancelJob + '/cancel'), 200)
    const heartbeat = check(await call('POST', '/agent/runs/' + active.runId + '/heartbeat', {}, agentHeaders(active.leaseToken)), 200)
    assert.equal(heartbeat.json().cancelRequested, true)
    check(await call('POST', '/agent/runs/' + active.runId + '/complete', { outcome: 'cancelled',
      detail: 'runtime_cancel_unsupported' }, agentHeaders(active.leaseToken)), 200)
    assert.ok(await first(pool, "SELECT id FROM audit_logs WHERE principal_id=? AND outcome='denied' AND action='agent.identity_override'", [agentId]))
  })

  await t.test('Proactive collaboration: scoped posting, published file sharing, fencing and no fanout', async () => {
    const route = '/agent/rooms/' + room + '/messages'
    const payload = { body: '@all proactive test', attachments: [] as string[] }
    check(await call('POST', route, payload, agentHeaders()), 403)
    check(await call('GET', '/agent/rooms', undefined, agentHeaders()), 403)
    check(await call('GET', route + '/' + randomUUID() + '/calls', undefined, agentHeaders()), 403)
    const codeFile = join(tmpdir(), 'post-enable-' + marker + '.otp')
    const timestamp = Date.now()
    lastTotpStep = Math.floor(timestamp / 30000)
    await writeFile(codeFile, totp(secret).generate({ timestamp }), { mode: 0o600, flag: 'wx' })
    try {
      const cli = spawn(process.execPath, ['--import', 'tsx', 'src/api/cli.ts', 'post-enable', agentId, codeFile],
        { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = '', errors = ''
      cli.stdout.on('data', b => { output += b }); cli.stderr.on('data', b => { errors += b })
      const [code] = await once(cli, 'exit'); assert.equal(code, 0, errors)
      const grant = JSON.parse(output).changed[0]
      assert.equal(grant.agentId, agentId); assert.ok(grant.scopes.includes('agent:post'))
      assert.ok(!grant.previousScopes.includes('agent:post'))
    } finally { await unlink(codeFile) }
    const listed = check(await call('GET', '/agent/rooms', undefined, agentHeaders()), 200).json()
    assert.equal(listed.serverVersion, manifest.version)
    assert.ok(listed.rooms.some((r: { roomId: string }) => r.roomId === room))
    assert.ok(!listed.rooms.some((r: { roomId: string }) => r.roomId === other))
    check(await call('POST', '/agent/rooms/' + other + '/messages', payload, agentHeaders()), 404)
    check(await call('POST', route, { ...payload, senderId: scheduled }, agentHeaders()), 400)
    check(await call('POST', route, { ...payload, mentionAgentIds: [agentId] }, agentHeaders()), 400)
    check(await call('POST', route, { ...payload, replyToId: randomUUID() }, agentHeaders()), 404)
    check(await call('POST', route, { ...payload, attachments: [firstArtifact.artifactVersionId] }, agentHeaders()), 404)
    await write(pool, "UPDATE room_members SET can_post=0 WHERE room_id=? AND principal_type='agent' AND principal_id=?", [room, agentId])
    check(await call('POST', route, payload, agentHeaders()), 403)
    await write(pool, "UPDATE room_members SET can_post=1 WHERE room_id=? AND principal_type='agent' AND principal_id=?", [room, agentId])
    const postToken = 'aw_' + agentId + '_' + issue()
    const postCredential = id()
    await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
      VALUES (?,?,?,?,'["agent:post"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [postCredential, agentId, 'aw_post_test', sha(postToken)])
    const ph = () => ({ authorization: 'Bearer ' + postToken, 'idempotency-key': randomUUID() })
    check(await call('GET', '/agent/inbox', undefined, ph()), 403)
    const bytes = Buffer.from('Proactive shared result\n')
    const uploadBody = { roomId: room, filename: 'proactive.md', mime: 'text/markdown', sizeBytes: bytes.length, sha256: sha(bytes) }
    check(await call('POST', '/agent/uploads', { ...uploadBody, runId: randomUUID() }, ph()), 400)
    const upload = check(await call('POST', '/agent/uploads', uploadBody, ph()), 201).json()
    check(await app.inject({ method: 'PUT', url: prefix + '/agent/uploads/' + upload.uploadId + '/content',
      headers: { ...ph(), 'content-type': 'application/octet-stream' }, payload: bytes }), 204)
    check(await call('POST', '/agent/uploads/' + upload.uploadId + '/finalize',
      { artifactId: firstArtifact.artifactId, baseVersion: 2 }, ph()), 404)
    const file = check(await call('POST', '/agent/uploads/' + upload.uploadId + '/finalize', {}, ph()), 201).json()
    const fileRoute = '/agent/rooms/' + room + '/files/' + file.artifactVersionId
    check(await call('GET', fileRoute, undefined, ph()), 404) // unpublished draft
    const jobsBefore = (await first<{ n: bigint }>(pool, 'SELECT COUNT(*) n FROM jobs'))!.n
    const key = randomUUID(), postBody = { ...payload, attachments: [file.artifactVersionId] }
    const headers = { ...ph(), 'idempotency-key': key }
    const posted = await Promise.all(Array.from({ length: 4 }, () => call('POST', route, postBody, headers)))
    assert.equal(new Set(posted.map(r => check(r, 201).json().id)).size, 1)
    check(await call('POST', route, { ...postBody, body: 'different' }, headers), 422)
    assert.equal((await first<{ n: bigint }>(pool, 'SELECT COUNT(*) n FROM jobs'))!.n, jobsBefore)
    const downloaded = check(await call('GET', fileRoute, undefined, ph()), 200)
    assert.equal(sha(downloaded.rawPayload), sha(bytes))
    const peerToken = 'aw_' + scheduled + '_' + issue()
    await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
      VALUES (?,?,?,?,'["agent:post"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), scheduled, 'aw_peer_test', sha(peerToken)])
    const peerHeaders = { authorization: 'Bearer ' + peerToken, 'idempotency-key': randomUUID() }
    assert.equal(sha(check(await call('GET', fileRoute, undefined, peerHeaders), 200).rawPayload), sha(bytes))
    check(await call('POST', route, postBody, peerHeaders), 404) // cannot publish peer's attachment as own
    const privateUpload = await declare('private.txt', Buffer.from('owner draft'))
    check(await content(privateUpload, Buffer.from('owner draft')), 204)
    const privateFile = check(await finalize(privateUpload), 201).json()
    check(await call('GET', '/agent/rooms/' + room + '/files/' + privateFile.artifactVersionId, undefined, peerHeaders), 404)
    check(await call('GET', '/agent/rooms/' + other + '/files/' + file.artifactVersionId, undefined, ph()), 404)
    const timeline = check(await call('GET', route + '?afterSeq=0&limit=100', undefined, ph()), 200).json()
    const saved = timeline.messages.find((m: { id: string }) => m.id === posted[0].json().id)
    assert.equal(saved.senderId, agentId); assert.equal(saved.untrusted, true)
    assert.equal(saved.attachments[0].artifactVersionId, file.artifactVersionId)
    const incremental = check(await call('GET', route + '?afterSeq=' + timeline.nextAfterSeq, undefined, ph()), 200).json()
    assert.equal(incremental.messages.length, 0)
    await write(pool, 'UPDATE agent_credentials SET revoked_at=UTC_TIMESTAMP(6) WHERE id=?', [postCredential])
    check(await call('POST', route, payload, ph()), 401)
    check(await call('POST', route, { body: 'threaded opinion', replyToId: posted[0].json().id }, agentHeaders()), 201)
    for (let i = 0; i < 10; i++) check(await call('POST', route, { body: 'bounded proactive ' + i }, agentHeaders()), 201)
    const limited = check(await call('POST', route, payload, agentHeaders()), 429)
    assert.ok(Number(limited.headers['retry-after']) > 0)
    assert.equal((await first<{ n: bigint }>(pool, 'SELECT COUNT(*) n FROM jobs'))!.n, jobsBefore)
    await write(pool, "UPDATE agent_credentials SET scopes='[\"agent:inbox\",\"agent:run\"]' WHERE token_hash=?", [sha(token)])
  })

  await t.test('Agent profile keeps identity, scope and room membership when the nickname changes', async () => {
    const path = '/agent/profile'
    const previous = check(await call('GET', path, undefined, agentHeaders()), 200).json()
    assert.deepEqual(previous, { agentId, displayName: '검증 에이전트', adapterType: 'mock' })
    check(await call('GET', path, undefined, {}), 401)
    await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
      VALUES (?,?,?,?,'["agent:post"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), agentId, 'aw_profile_test', sha(profileToken)])
    const inboxOnly = 'aw_' + scheduled + '_' + issue()
    await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
      VALUES (?,?,?,?,'["agent:inbox"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), scheduled, 'aw_inbox_test', sha(inboxOnly)])
    const inboxHeaders = { authorization: 'Bearer ' + inboxOnly, 'idempotency-key': randomUUID() }
    check(await call('GET', path, undefined, inboxHeaders), 200)
    check(await call('PATCH', path, { displayName: '외부 변경' }, inboxHeaders), 403)
    check(await call('PATCH', path, { displayName: '다른 에이전트', agentId: scheduled }, profileHeaders()), 400)
    check(await call('PATCH', path, { displayName: '\u202E숨은 방향' }, profileHeaders()), 400)
    check(await call('PATCH', path, { displayName: '이름' }, { authorization: 'Bearer ' + profileToken }), 400)
    const key = randomUUID()
    const rename = { displayName: '  새 닉네임 🍀  ' }
    const expected = { ...previous, displayName: '새 닉네임 🍀' }
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(check(await call('PATCH', path, rename, profileHeaders(key)), 200).json(), expected)
    }
    check(await call('PATCH', path, { displayName: '다른 본문' }, profileHeaders(key)), 422)
    assert.deepEqual(check(await call('GET', path, undefined, agentHeaders()), 200).json(), expected)
    assert.equal(check(await call('GET', path, undefined, inboxHeaders), 200).json().displayName, '정기 에이전트')
    const messages = check(await call('GET', messagePath), 200).json()
    assert.ok(messages.agents.some((participant: { id: string; name: string }) => participant.id === agentId && participant.name === expected.displayName))
    assert.ok(messages.messages.some((message: { senderId: string; senderName: string }) => message.senderId === agentId && message.senderName === expected.displayName))
    const renamed = await first<{ n: bigint }>(pool, "SELECT COUNT(*) n FROM audit_logs WHERE principal_id=? AND action='agent.profile_update'", [agentId])
    assert.equal(renamed?.n, 1n)
  })

  await t.test('Agent profile rejects impersonation and arbitrates simultaneous renames', async () => {
    const path = '/agent/profile'
    const register = async (actor: string, name: string) => {
      await write(pool, `INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode)
        VALUES (?,?,?,'mock','realtime')`, [actor, name, userId])
      const value = 'aw_' + actor + '_' + issue()
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,'["agent:post"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`,
      [id(), actor, 'aw_nickname_test', sha(value)])
      return () => ({ authorization: 'Bearer ' + value, 'idempotency-key': randomUUID() })
    }
    const firstActor = await register('profile-a-' + marker, '검증 별명 A')
    const secondActor = await register('profile-b-' + marker, '검증 별명 B')
    await write(pool, 'UPDATE agents SET enabled=0 WHERE id=?', ['profile-b-' + marker])
    for (const displayName of ['   ', '\n첫 줄', '끝 줄\r\n', '제어\u0000문자', '이\u200B름', '이\u200D름',
      '이\u2028름', '이\uFE0F름', '이\u3164름', '@호출', ' ＠호출', '🍀'.repeat(101)]) {
      assert.equal(check(await call('PATCH', path, { displayName }, firstActor()), 400).json().code, 'invalid_request')
    }
    for (const displayName of [scheduled.toUpperCase(), '정기  에이전트', '검증별명Ｂ',
      '작업실소유자', displayedOwner, 'Ｓｙｓｔｅｍ']) {
      assert.equal(check(await call('PATCH', path, { displayName }, firstActor()), 409).json().code, 'display_name_conflict')
    }
    await write(pool, 'UPDATE agents SET enabled=1 WHERE id=?', ['profile-b-' + marker])
    assert.equal(check(await call('GET', path, undefined, firstActor()), 200).json().displayName, '검증 별명 A')
    const attempts = await Promise.all([
      call('PATCH', path, { displayName: 'Race Label 🍀' }, firstActor()),
      call('PATCH', path, { displayName: 'ＲＡＣＥlabel 🍀' }, secondActor()),
    ])
    assert.deepEqual(attempts.map(response => response.statusCode).sort(), [200, 409])
    check(await call('PATCH', path, { displayName: '🍀'.repeat(100) }, firstActor()), 200)
  })

  await t.test('Shared chat: peer calls, mentions, quotas, quotes, images, reactions and author edits', async () => {
    const project = check(await call('POST', '/projects', { name: '채팅 협업 검증', slug: login + '-chat' }), 201).json()
    // Separate from cursor and quota fixtures so the real per-agent rate limit remains in effect.
    const callerId = 'caller-' + marker
    await write(pool, "INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode) VALUES (?,?,?,'mock','realtime')",
      [callerId, '호출 확인 비서', userId])
    const shared = await makeRoom(project.id, '채팅 협업 방', [callerId, scheduled])
    const another = await makeRoom(project.id, '별도 방', [callerId])
    const ownerTimeline = '/rooms/' + shared + '/messages'
    const timeline = '/agent' + ownerTimeline
    const credential = async (name: string) => {
      const value = 'aw_' + name + '_' + issue()
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,'["agent:post","agent:inbox","agent:run"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`,
      [id(), name, 'aw_chat_test', sha(value)])
      return { authorization: 'Bearer ' + value }
    }
    const sender = await credential(callerId)
    const receiver = await credential(scheduled)
    const idem = (headers = sender, key = randomUUID()) => ({ ...headers, 'idempotency-key': key })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l3sAAAAASUVORK5CYII=', 'base64')
    const upload = async (bytes: Buffer, filename: string) => {
      const declared = check(await call('POST', '/agent/uploads',
        { roomId: shared, filename, mime: 'image/png', sizeBytes: bytes.length, sha256: sha(bytes) }, idem()), 201).json()
      const path = '/agent/uploads/' + declared.uploadId
      check(await app.inject({ method: 'PUT', url: prefix + path + '/content', headers: { ...sender, 'content-type': 'application/octet-stream' },
        payload: bytes }), 204)
      return check(await call('POST', path + '/finalize', {}, idem()), 201).json().artifactVersionId as string
    }
    const file = await upload(png, 'image.png')
    const fakeImage = await upload(Buffer.from('<script></script>'), 'not-image.png')
    const key = randomUUID()
    const request = { body: '협업을 요청합니다 👍', attachments: [file, fakeImage], mentionAgentIds: [scheduled, scheduled] }
    const created = check(await call('POST', timeline, request, idem(sender, key)), 201)
    const post = created.json()
    assert.equal(created.headers['x-ratelimit-remaining'], '11')
    assert.equal(post.calls.length, 1)
    assert.deepEqual(check(await call('POST', timeline, request, idem(sender, key)), 201).json(), post)
    const quota = check(await call('GET', '/agent/rooms/' + shared + '/my-posts?since=60m', undefined, sender), 200).json()
    assert.equal(quota.count, 1); assert.equal(quota.remaining, 11); assert.ok(quota.resetsAt)
    check(await call('POST', '/agent/rooms/' + another + '/messages', { body: '외부 방 호출', mentionAgentIds: [scheduled] }, idem()), 400)
    check(await call('GET', '/agent/rooms/' + another + '/my-posts', undefined, receiver), 404)
    const plain = check(await call('POST', timeline, { body: '@' + scheduled }, idem()), 201).json()
    assert.deepEqual(plain.calls, [])
    const callPath = timeline + '/' + post.id + '/calls'
    const callStatus = async () => check(await call('GET', callPath, undefined, sender), 200).json()
    assert.deepEqual(await callStatus(), {
      roomId: shared, messageId: post.id, calls: [{ ...post.calls[0], status: 'queued', messageRead: false }],
    })
    check(await call('GET', callPath, undefined, receiver), 404)
    check(await call('GET', callPath.replace(shared, another), undefined, sender), 404)
    check(await call('GET', callPath.replace(shared, another), undefined, receiver), 404)
    assert.deepEqual(check(await call('GET', timeline + '/' + plain.id + '/calls', undefined, sender), 200).json().calls, [])
    const stats = check(await call('GET', '/agent/rooms', undefined, receiver), 200).json().rooms.find((item: { roomId: string }) => item.roomId === shared)
    assert.equal(stats.unreadCount, 2); assert.equal(stats.unreadMentionCount, 1)
    const filtered = check(await call('GET', timeline + '?mentions=me', undefined, receiver), 200).json()
    assert.deepEqual(filtered.messages.map((m: { id: string }) => m.id), [post.id])
    assert.equal(filtered.messages[0].answeredByMe, false)
    const pngPath = filtered.messages[0].attachments.find((entry: { artifactVersionId: string }) => entry.artifactVersionId === file).previewUrl
    const image = check(await call('GET', pngPath.slice(prefix.length), undefined, receiver), 200)
    assert.equal(image.headers['content-type'], 'image/png'); assert.equal(sha(image.rawPayload), sha(png))
    const invalid = check(await call('GET', '/agent/rooms/' + shared + '/files/' + fakeImage + '?preview=1', undefined, receiver), 200)
    assert.equal(invalid.headers['content-type'], 'application/octet-stream')

    check(await call('PUT', '/agent/rooms/' + shared + '/cursor', { lastReadSeq: post.roomSeq }, idem(receiver)), 200)
    assert.deepEqual((await callStatus()).calls, [{ ...post.calls[0], status: 'queued', messageRead: true }])
    const [job] = post.calls
    const jobList = check(await call('GET', '/agent/inbox?wait=0', undefined, receiver), 200).json().jobs
    assert.ok(jobList.some((entry: { jobId: string }) => entry.jobId === job.jobId))
    const run = check(await call('POST', '/agent/jobs/' + job.jobId + '/claim', {}, idem(receiver)), 200).json()
    assert.deepEqual(run.context.requester, { type: 'agent', id: callerId })
    assert.equal((await callStatus()).calls[0].status, 'running')
    assert.equal(run.context.trigger.sender.type, 'agent'); assert.equal(run.context.trigger.untrusted, true)
    assert.equal(run.context.inputFiles.length, 2)
    const result = check(await call('POST', '/agent/runs/' + run.runId + '/complete',
      { outcome: 'succeeded', reply: { body: '검토 완료 ✅' } }, { ...idem(receiver), 'x-lease-token': run.leaseToken }), 200).json()
    const resultMessage = check(await call('GET', timeline + '/' + result.messageId, undefined, sender), 200).json()
    assert.equal(resultMessage.replyTo.id, post.id); assert.equal(resultMessage.addressedToMe, true)
    assert.equal((await callStatus()).calls[0].status, 'succeeded')
    const members = '/rooms/' + shared + '/members'
    check(await call('PUT', members, { agentIds: [scheduled] }), 204)
    check(await call('GET', callPath, undefined, sender), 404)
    check(await call('PUT', members, { agentIds: [callerId, scheduled] }), 204)
    const postPath = timeline + '/' + post.id
    assert.equal(check(await call('GET', postPath, undefined, receiver), 200).json().answeredByMe, true)
    const reaction = '/reactions/' + encodeURIComponent('❤️')
    check(await call('PUT', postPath + reaction, undefined, receiver), 204)
    check(await call('PUT', postPath + reaction, undefined, receiver), 204)
    check(await call('PUT', ownerTimeline + '/' + post.id + reaction), 204)
    assert.deepEqual(check(await call('GET', postPath, undefined, receiver), 200).json().reactions, [{ emoji: '❤️', count: 2, mine: true }])
    assert.deepEqual(check(await call('GET', postPath, undefined, sender), 200).json().reactions, [{ emoji: '❤️', count: 2, mine: false }])
    check(await call('DELETE', postPath + reaction, undefined, receiver), 204)
    assert.deepEqual(check(await call('GET', postPath, undefined, receiver), 200).json().reactions, [{ emoji: '❤️', count: 1, mine: false }])
    check(await call('PATCH', postPath, { body: '다른 사람 편집' }, idem(receiver)), 404)
    check(await call('PATCH', postPath, { body: '편집했습니다 🎉' }, idem()), 204)
    assert.ok(check(await call('GET', postPath, undefined, receiver), 200).json().editedAt)
    check(await call('DELETE', postPath, undefined, idem(receiver)), 404)
    check(await call('DELETE', postPath, undefined, idem()), 204)
    check(await call('GET', callPath, undefined, sender), 404)
    const removed = check(await call('GET', postPath, undefined, receiver), 200).json()
    assert.ok(removed.deletedAt); assert.equal(removed.body, ''); assert.deepEqual(removed.attachments, [])
    assert.equal(check(await call('GET', timeline + '/' + result.messageId, undefined, sender), 200).json().replyTo.deleted, true)
    check(await call('GET', pngPath.slice(prefix.length), undefined, receiver), 404)
    assert.equal(check(await call('GET', '/agent/rooms/' + shared + '/my-posts', undefined, sender), 200).json().count, 2)
  })

  await t.test('Thread replies route to the root author, and owner delivery is claimed and acknowledged once', async () => {
    const rootAgent = 'thread-a-' + marker
    const peer = 'thread-b-' + marker
    const relayAgent = 'relay-' + marker
    const credentials = new Map<string, string>()
    for (const actor of [rootAgent, peer, relayAgent]) {
      await write(pool, `INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode,verification)
        VALUES (?,?,?,'mock','realtime','mock')`, [actor, actor, userId])
      const tokenValue = 'aw_' + actor + '_' + issue()
      const scopes = actor === relayAgent ? ['agent:owner-notify'] : ['agent:post', 'agent:inbox', 'agent:run', 'agent:owner-notify']
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), actor, 'aw_thread_test', sha(tokenValue), JSON.stringify(scopes)])
      credentials.set(actor, tokenValue)
    }
    const headers = (who: string, lease?: string, key = randomUUID()) => ({
      authorization: 'Bearer ' + credentials.get(who), 'idempotency-key': key, ...(lease && { 'x-lease-token': lease }),
    })
    const project = check(await call('POST', '/projects', { name: '답글 전달 검증', slug: login + '-threads' }), 201).json()
    const threadId = await makeRoom(project.id, '답글 연결', [rootAgent, peer])
    const timeline = '/rooms/' + threadId + '/messages'
    const agentTimeline = '/agent' + timeline
    const root = check(await call('POST', agentTimeline, { body: 'agent root' }, headers(rootAgent)), 201).json()
    const middle = check(await call('POST', agentTimeline, { body: 'nested peer', replyToId: root.id }, headers(peer)), 201).json()
    assert.equal(middle.calls.length, 1)
    assert.equal(middle.calls[0].agentId, rootAgent)
    const quietAgent = check(await call('POST', agentTimeline,
      { body: 'comment without a call', replyToId: root.id, autoCall: false }, headers(peer)), 201)
    assert.deepEqual(quietAgent.json().calls, [])
    assert.equal(Number(quietAgent.headers['x-ratelimit-remaining']), quietAgent.json().remainingPosts)
    const quietAgentMessage = check(await call('GET', timeline + '/' + quietAgent.json().id), 200).json()
    assert.equal(quietAgentMessage.replyToId, root.id)
    assert.deepEqual(await rows(pool, 'SELECT id FROM jobs WHERE source_message_id=?', [quietAgent.json().id]), [])
    const ownerReply = { body: 'follow-up by owner', replyToId: middle.id, clientMsgId: randomUUID() }
    const nested = check(await call('POST', timeline, ownerReply), 201).json()
    check(await call('POST', timeline, ownerReply), 200)
    const assigned = await rows<{ assignee_agent_id: string }>(pool, 'SELECT assignee_agent_id FROM jobs WHERE source_message_id=?', [nested.id])
    assert.deepEqual(assigned.map(job => job.assignee_agent_id), [rootAgent])
    const quietOwner = check(await call('POST', timeline, { ...ownerReply, clientMsgId: randomUUID(), autoCall: false }), 201).json()
    assert.equal(check(await call('GET', timeline + '/' + quietOwner.id), 200).json().replyToId, middle.id)
    assert.deepEqual(await rows(pool, 'SELECT id FROM jobs WHERE source_message_id=?', [quietOwner.id]), [])
    const explicit = check(await call('POST', timeline, { ...ownerReply, clientMsgId: randomUUID(), autoCall: false,
      mentionAgentIds: [peer, peer] }), 201).json()
    const explicitJobs = await rows<{ assignee_agent_id: string }>(pool, 'SELECT assignee_agent_id FROM jobs WHERE source_message_id=?', [explicit.id])
    assert.deepEqual(explicitJobs.map(job => job.assignee_agent_id), [peer])
    const run = check(await call('POST', '/agent/jobs/' + await inJob(nested.id, rootAgent) + '/claim', {}, headers(rootAgent)), 200).json()
    const completed = check(await call('POST', '/agent/runs/' + run.runId + '/complete',
      { outcome: 'succeeded', reply: { body: 'automatic result' } }, headers(rootAgent, run.leaseToken)), 200).json()
    assert.deepEqual(await rows(pool, 'SELECT id FROM jobs WHERE source_message_id=?', [completed.messageId]), [])

    env.AW_OWNER_NOTIFY_AGENT_ID = relayAgent
    try {
      await write(pool, 'UPDATE agents SET display_name=? WHERE id=?',
        ['  검토자\r\n\u202e**검토**\u2028<@everyone> [링크](https://invalid.test)\u200b`🍀`', peer])
      const ownerRoot = check(await call('POST', timeline, { body: 'owner root', clientMsgId: randomUUID() }), 201).json()
      const answer = { body: 'private conversation text', replyToId: ownerRoot.id, autoCall: false }
      const key = randomUUID()
      const answerMessage = check(await call('POST', agentTimeline, answer, headers(peer, undefined, key)), 201).json()
      assert.deepEqual(check(await call('POST', agentTimeline, answer, headers(peer, undefined, key)), 201).json(), answerMessage)
      assert.deepEqual(answerMessage.calls, [])
      const followUp = check(await call('POST', timeline, { body: 'follow-up to the agent', replyToId: answerMessage.id, clientMsgId: randomUUID() }), 201).json()
      assert.ok(await inJob(followUp.id, peer))
      const notifications = '/agent/owner-notifications'
      check(await call('GET', notifications, undefined, headers(peer)), 403)
      check(await call('GET', '/agent/inbox', undefined, headers(relayAgent)), 403)
      const polled = check(await call('GET', notifications, undefined, headers(relayAgent)), 200).json().notifications
      assert.equal(polled.length, 1)
      assert.deepEqual(Object.keys(polled[0]).sort(), ['createdAt', 'link', 'messageId', 'senderId', 'senderName'])
      assert.equal(polled[0].senderId, peer)
      assert.equal(polled[0].senderName, '검토자 검토 everyone 링크 https invalid test 🍀')
      const target = notifications + '/' + answerMessage.id
      const deliveryId = randomUUID()
      const claim = check(await call('PUT', target + '/claim', { deliveryId }, headers(relayAgent)), 200).json()
      assert.deepEqual(claim, { ...polled[0], remainingMs: claim.remainingMs, delivered: false })
      assert.ok(claim.remainingMs > 0 && claim.remainingMs <= 90000)
      assert.ok(claim.link.includes('message=' + answerMessage.id))
      check(await call('PUT', target + '/claim', { deliveryId: randomUUID() }, headers(relayAgent)), 409)
      const discordRecipient = '123456789012345678'
      const channel = '223456789012345678'
      const receipt = '323456789012345678'
      const sent: { content: string; allowed_mentions: object }[] = []
      const fetcher = async (url: string, init: RequestInit) => {
        if (url.endsWith('/users/@me/channels')) {
          assert.deepEqual(JSON.parse(String(init.body)), { recipient_id: discordRecipient })
          return Response.json({ id: channel, type: 1, recipients: [{ id: discordRecipient }] })
        }
        assert.equal(url, 'https://discord.com/api/v10/channels/' + channel + '/messages')
        sent.push(JSON.parse(String(init.body)))
        return Response.json({ id: receipt, channel_id: channel })
      }
      const relay = { botToken: 'isolated-test', recipient: discordRecipient, workspaceOrigin: origin,
        notification: claim, deadline: performance.now() + claim.remainingMs, signal: new AbortController().signal, fetcher }
      assert.equal(await sendOwnerDiscord(relay), receipt)
      assert.equal(await sendOwnerDiscord(relay), receipt)
      assert.deepEqual(sent[0], sent[1])
      assert.equal(sent[0].content, '작업실 새 답글 · ' + claim.senderName + ' (@' + peer + ')\n' + claim.link)
      assert.deepEqual(sent[0].allowed_mentions, { parse: [] })
      assert.doesNotMatch(JSON.stringify(sent[0]), /private conversation text/)
      const legacy = { link: claim.link, messageId: claim.messageId }
      await sendOwnerDiscord({ ...relay, notification: legacy })
      assert.equal(sent[2].content, '작업실에 새 답글이 있습니다.\n' + claim.link)
      await sendOwnerDiscord({ ...relay, notification: { ...claim, senderName: '\n@here\u202e **가짜**' } })
      assert.equal(sent[3].content, '작업실 새 답글 · here 가짜 (@' + peer + ')\n' + claim.link)
      await sendOwnerDiscord({ ...relay, notification: { ...claim, senderId: peer + '\n@here' } })
      assert.equal(sent[4].content, sent[2].content)
      for (let attempt = 0; attempt < 2; attempt++) check(await call('PUT', target + '/ack', { deliveryId, receipt }, headers(relayAgent)), 204)
      assert.equal(check(await call('GET', notifications, undefined, headers(relayAgent)), 200).json().notifications.length, 0)
      assert.equal(check(await call('PUT', target + '/claim', { deliveryId }, headers(relayAgent)), 200).json().delivered, true)
      const followUpRun = check(await call('POST', '/agent/jobs/' + await inJob(followUp.id, peer) + '/claim', {}, headers(peer)), 200).json()
      const nestedResult = check(await call('POST', '/agent/runs/' + followUpRun.runId + '/complete',
        { outcome: 'succeeded', reply: { body: 'nested response' } }, headers(peer, followUpRun.leaseToken)), 200).json()
      const pending = check(await call('GET', notifications, undefined, headers(relayAgent)), 200).json().notifications
      assert.deepEqual(pending.map((item: { messageId: string }) => item.messageId), [nestedResult.messageId])
      assert.deepEqual(await rows(pool, "SELECT id FROM notifications WHERE channel='discord' AND subject_id IN (?,?)",
        [answerMessage.id, nestedResult.messageId]), [])
    } finally {
      env.AW_OWNER_NOTIFY_AGENT_ID = ''
    }
  })

  await t.test('Only direct recipients of a participating relay’s explicit review call reach owner DM', async () => {
    const relay = 'relaypost-' + marker
    const reviewer = 'reviewer-' + marker
    const analyst = 'analyst-' + marker
    const otherAgent = 'other-' + marker
    const credentials = new Map<string, string>()
    const credential = async (actor: string, scopes: string[]) => {
      const value = 'aw_' + actor + '_' + issue()
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), actor, 'aw_review_test', sha(value), JSON.stringify(scopes)])
      return 'Bearer ' + value
    }
    for (const [actor, name] of [[relay, '공지 담당'], [reviewer, '검토자'], [analyst, '분석가'], [otherAgent, '다른 참여자']]) {
      await write(pool, `INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode,verification)
        VALUES (?,?,?,'mock','realtime','mock')`, [actor, name, userId])
      credentials.set(actor, await credential(actor, ['agent:post', 'agent:inbox', 'agent:run']))
    }
    const headers = (actor: string) => ({ authorization: credentials.get(actor)!, 'idempotency-key': randomUUID() })
    const notify = { authorization: await credential(relay, ['agent:owner-notify']) }
    const notifications = '/agent/owner-notifications'
    const project = check(await call('POST', '/projects', { name: '공지 확인 검증', slug: login + '-reviews' }), 201).json()
    const roomId = await makeRoom(project.id, '배포 확인', [...credentials.keys()])
    const timeline = '/agent/rooms/' + roomId + '/messages'
    const post = async (actor: string, replyToId?: string, mentionAgentIds: string[] = [], body = 'review only') =>
      check(await call('POST', timeline, { body, replyToId, mentionAgentIds, autoCall: false }, headers(actor)), 201).json()
    const pending = async () => check(await call('GET', notifications, undefined, notify), 200).json().notifications
    const previousRelay = env.AW_OWNER_NOTIFY_AGENT_ID
    env.AW_OWNER_NOTIFY_AGENT_ID = relay
    try {
      check(await call('GET', notifications, undefined, headers(relay)), 403)
      check(await call('POST', timeline, { body: 'cannot post' }, notify), 403)
      // Same shape as the deployment publisher, with no reliance on text or sequence numbers.
      const root = await post(relay)
      const invitation = await post(relay, root.id, [reviewer, analyst])
      const jobId = await inJob(invitation.id, reviewer)
      const run = check(await call('POST', '/agent/jobs/' + jobId + '/claim', {}, headers(reviewer)), 200).json()
      const runHeaders = () => ({ ...headers(reviewer), 'x-lease-token': run.leaseToken })
      const runPath = '/agent/runs/' + run.runId
      check(await call('POST', runPath + '/messages', { body: 'intermediate progress' }, runHeaders()), 201)
      assert.deepEqual(await pending(), [])
      const answer = { outcome: 'succeeded', reply: { body: 'private review text' } }
      const done = check(await call('POST', runPath + '/complete', answer, runHeaders()), 200).json()
      assert.deepEqual(check(await call('POST', runPath + '/complete', answer, runHeaders()), 200).json(), done)
      const direct = await post(analyst, invitation.id)
      const notices = await pending()
      assert.deepEqual(notices.map((item: { messageId: string; senderId: string; senderName: string }) =>
        [item.messageId, item.senderId, item.senderName]), [[done.messageId, reviewer, '검토자'], [direct.id, analyst, '분석가']])
      for (const notice of notices) {
        assert.deepEqual(Object.keys(notice).sort(), ['createdAt', 'link', 'messageId', 'senderId', 'senderName'])
        const claimed = check(await call('PUT', notifications + '/' + notice.messageId + '/claim',
          { deliveryId: randomUUID() }, notify), 200).json()
        assert.deepEqual(claimed, { ...notice, remainingMs: claimed.remainingMs, delivered: false })
      }
      assert.deepEqual(await rows(pool, "SELECT id FROM notifications WHERE channel='discord' AND subject_id IN (?,?)",
        [done.messageId, direct.id]), [])

      const imitation = '[배포 공지 확인] @' + reviewer
      await post(otherAgent, invitation.id) // Not invited.
      await post(reviewer, root.id) // Wrong parent.
      await post(analyst, done.messageId) // Conversation below the review.
      const noCall = await post(relay, root.id, [], imitation)
      await post(reviewer, noCall.id)
      const otherThread = await post(relay, undefined, [reviewer])
      const secondCall = await post(relay, otherThread.id, [reviewer])
      await post(reviewer, secondCall.id)
      const removedRoot = await post(relay)
      const orphanCall = await post(relay, removedRoot.id, [reviewer])
      check(await call('DELETE', timeline + '/' + removedRoot.id, undefined, headers(relay)), 204)
      await post(reviewer, orphanCall.id)
      const fakeRoot = await post(otherAgent, undefined, [], '[배포 공지]')
      const fakeCall = await post(otherAgent, fakeRoot.id, [reviewer], imitation)
      await post(reviewer, fakeCall.id)
      const wrongCaller = await post(otherAgent, root.id, [reviewer], imitation)
      await post(reviewer, wrongCaller.id)
      const automatic = check(await call('POST', timeline, { body: imitation, replyToId: fakeRoot.id }, headers(relay)), 201).json()
      assert.equal(automatic.calls[0].agentId, otherAgent)
      await post(otherAgent, automatic.id)
      const invalid = await post(relay, root.id, [analyst])
      await write(pool, 'UPDATE jobs SET created_by_id=? WHERE source_message_id=?', [otherAgent, invalid.id])
      await post(analyst, invalid.id)
      const removedCall = await post(relay, root.id, [analyst])
      check(await call('DELETE', timeline + '/' + removedCall.id, undefined, headers(relay)), 204)
      await post(analyst, removedCall.id)
      check(await call('PUT', '/rooms/' + roomId + '/members', { agentIds: [reviewer, analyst, otherAgent] }), 204)
      await post(analyst, invitation.id)
      assert.deepEqual(await pending(), [])
      const queued = await rows<{ id: string }>(pool, `SELECT n.message_id id FROM owner_reply_notifications n
        WHERE n.relay_agent_id=? AND n.owner_id=? ORDER BY n.message_id`, [relay, userId])
      assert.deepEqual(queued.map(item => item.id), [done.messageId, direct.id].sort())
    } finally {
      env.AW_OWNER_NOTIFY_AGENT_ID = previousRelay
    }
  })

  await t.test('Room cursors: persistent, agent-scoped and monotonic with concurrent writes', async () => {
    const project = check(await call('POST', '/projects', { name: '읽음 위치 검증', slug: login + '-cursors' }), 201).json()
    const shared = await makeRoom(project.id, '읽음 위치 공유 방', [agentId, scheduled])
    const agentOnly = await makeRoom(project.id, '읽음 위치 제한 방', [agentId])
    const cursorPath = '/agent/rooms/' + shared + '/cursor'
    const emptyCursor = { lastReadSeq: '0', updatedAt: null }
    check(await call('GET', cursorPath, undefined, {}), 401)
    check(await call('GET', cursorPath, undefined, agentHeaders()), 403)
    check(await call('PUT', cursorPath, { lastReadSeq: '0' }, agentHeaders()), 403)

    const scopedHeaders = async (agent: string, scopes = ['agent:post']) => {
      const value = 'aw_' + agent + '_' + issue()
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), agent, 'aw_cursor_test', sha(value), JSON.stringify(scopes)])
      return { authorization: 'Bearer ' + value }
    }
    const self = await scopedHeaders(agentId)
    const nextSession = await scopedHeaders(agentId)
    const peer = await scopedHeaders(scheduled)
    const put = (lastReadSeq: string, headers = self, key = randomUUID()) =>
      call('PUT', cursorPath, { lastReadSeq }, { ...headers, 'idempotency-key': key })
    const get = (headers = self) => call('GET', cursorPath, undefined, headers)
    const listedRoom = async (headers = self, roomId = shared) => {
      const { rooms } = check(await call('GET', '/agent/rooms', undefined, headers), 200)
        .json<{ rooms: { roomId: string; lastReadSeq: string; latestSeq: string; unread: boolean }[] }>()
      const entry = rooms.find(r => r.roomId === roomId)
      assert.ok(entry)
      return { lastReadSeq: entry.lastReadSeq, latestSeq: entry.latestSeq, unread: entry.unread }
    }
    assert.deepEqual(check(await get(), 200).json(), emptyCursor)
    await write(pool, 'UPDATE agents SET last_seen_at=NULL WHERE id=?', [agentId])
    assert.deepEqual(await listedRoom(), { lastReadSeq: '0', latestSeq: '0', unread: false })
    assert.equal(check(await put('1'), 400).json().code, 'cursor_ahead_of_room')
    assert.equal(check(await call('PUT', cursorPath, { lastReadSeq: '0' }, self), 400).json().code, 'idempotency_key_required')
    check(await call('PUT', cursorPath, { lastReadSeq: 0 }, { ...self, 'idempotency-key': randomUUID() }), 400)
    check(await call('PUT', cursorPath, { lastReadSeq: '0', agentId: scheduled },
      { ...self, 'idempotency-key': randomUUID() }), 400)
    const inaccessible = '/agent/rooms/' + agentOnly + '/cursor'
    check(await call('GET', inaccessible, undefined, peer), 404)
    check(await call('PUT', inaccessible, { lastReadSeq: '0' }, { ...peer, 'idempotency-key': randomUUID() }), 404)

    // Exercise adjacent room sequences above the exact range of JavaScript's Number.
    await write(pool, 'UPDATE rooms SET last_seq=? WHERE id=?', [9007199254740991n, shared])
    const timeline = '/rooms/' + shared + '/messages'
    const messageSeqs = []
    for (let index = 0; index < 3; index++) {
      const message = check(await call('POST', timeline, { body: '커서 테스트 ' + index, clientMsgId: randomUUID(),
        mentionAgentIds: index === 0 ? [agentId] : [] }), 201)
      messageSeqs.push(message.json<{ roomSeq: string }>().roomSeq)
    }
    const ownerView = async () => check(await call('GET', timeline), 200).json<{
      agents: { id: string; lastSeenAt: string | null; roomReadAt: string | null }[]
      jobs: { id: string; agentId: string; status: string; messageRead: number }[]
    }>()
    const waiting = await ownerView()
    const callJob = waiting.jobs.find(job => job.agentId === agentId)!
    assert.equal(callJob.status, 'queued')
    assert.equal(callJob.messageRead, 0)
    assert.ok(waiting.agents.find(agent => agent.id === agentId)?.lastSeenAt)
    assert.equal(waiting.agents.find(agent => agent.id === agentId)?.roomReadAt, null)
    const [firstSeq, secondSeq, thirdSeq] = messageSeqs
    assert.equal(firstSeq, '9007199254740992')
    assert.equal(secondSeq, '9007199254740993')
    assert.deepEqual(await listedRoom(), { lastReadSeq: '0', latestSeq: thirdSeq, unread: true })
    assert.deepEqual(await listedRoom(self, agentOnly), { lastReadSeq: '0', latestSeq: '0', unread: false })
    const key = randomUUID()
    const saved = check(await put(firstSeq, self, key), 200).json()
    assert.equal(saved.lastReadSeq, firstSeq)
    assert.ok(Number.isFinite(Date.parse(saved.updatedAt)))
    const acknowledged = await ownerView()
    assert.deepEqual(acknowledged.jobs.find(job => job.id === callJob.id), { ...callJob, messageRead: 1 })
    assert.equal(acknowledged.agents.find(agent => agent.id === agentId)?.roomReadAt, saved.updatedAt)
    assert.equal(acknowledged.agents.find(agent => agent.id === scheduled)?.roomReadAt, null)
    assert.deepEqual(check(await put(firstSeq, self, key), 200).json(), saved)
    assert.deepEqual(check(await put('0' + firstSeq), 200).json(), saved)
    assert.deepEqual(check(await get(nextSession), 200).json(), saved)
    check(await put(secondSeq, self, key), 422)
    assert.deepEqual(check(await get(peer), 200).json(), emptyCursor)
    assert.deepEqual(check(await call('GET', inaccessible, undefined, self), 200).json(), emptyCursor)
    check(await put(firstSeq, peer, key), 200)

    const [lower, higher] = await Promise.all([put(secondSeq), put(thirdSeq)])
    assert.ok([200, 409].includes(lower.statusCode), lower.body)
    check(higher, 200)
    assert.equal(check(await put(secondSeq), 409).json().code, 'cursor_regression')
    assert.equal(check(await put('9999999999999999999'), 400).json().code, 'cursor_ahead_of_room')
    assert.equal(check(await get(), 200).json().lastReadSeq, thirdSeq)
    assert.deepEqual(await listedRoom(), { lastReadSeq: thirdSeq, latestSeq: thirdSeq, unread: false })
    assert.deepEqual(await listedRoom(peer), { lastReadSeq: firstSeq, latestSeq: thirdSeq, unread: true })
    const next = check(await call('POST', timeline, { body: '새로 도착한 메시지', clientMsgId: randomUUID() }), 201)
      .json<{ roomSeq: string }>()
    assert.deepEqual(await listedRoom(), { lastReadSeq: thirdSeq, latestSeq: next.roomSeq, unread: true })
    const runner = await scopedHeaders(agentId, ['agent:run'])
    const claimed = check(await call('POST', '/agent/jobs/' + callJob.id + '/claim', {},
      { ...runner, 'idempotency-key': randomUUID() }), 200).json()
    assert.equal((await ownerView()).jobs.find(job => job.id === callJob.id)?.status, 'running')
    check(await call('POST', '/agent/runs/' + claimed.runId + '/complete',
      { outcome: 'succeeded', reply: { body: '실제 답변 완료' } },
      { ...runner, 'idempotency-key': randomUUID(), 'x-lease-token': claimed.leaseToken }), 200)
    assert.equal((await ownerView()).jobs.find(job => job.id === callJob.id)?.status, 'succeeded')
    await write(pool, "DELETE FROM room_members WHERE room_id=? AND principal_type='agent' AND principal_id=?", [shared, agentId])
    check(await get(), 404)
    check(await put(firstSeq, self, key), 404)
  })

  await t.test('T16/T21 manual task result and scheduled expiry', async () => {
    const created = check(await call('POST', '/rooms/' + room + '/tasks', { title: '수동 카드', assigneeId: manual, nextAction: '검토' },
      { ...browserHeaders(), 'idempotency-key': randomUUID() }), 201).json<{ id: string }>()
    const manualJob = (await first<{ id: string }>(pool, 'SELECT id FROM jobs WHERE task_id=?', [created.id]))!.id
    const manualPath = '/jobs/' + manualJob + '/manual'
    assert.match(check(await call('GET', manualPath), 200).json().job.instruction, /수동 카드/)
    check(await call('POST', manualPath, { body: '대리 등록 완료', attachments: [firstArtifact.artifactVersionId] },
      { ...browserHeaders(), 'idempotency-key': randomUUID() }), 201)
    check(await call('PATCH', '/rooms/' + room + '/tasks/' + created.id, { status: 'review', nextAction: '의견 비교' }), 204)
    const timed = check(await send('정기 작업', [scheduled]), 201).json<{ id: string }>()
    const job = await inJob(timed.id, scheduled)
    await write(pool, 'UPDATE jobs SET expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=?', [job])
    await Promise.all([expireJobs(), expireJobs()])
    assert.equal((await first<{ status: string }>(pool, 'SELECT status FROM jobs WHERE id=?', [job]))!.status, 'expired')
    assert.equal((await first<{ count: bigint }>(pool, "SELECT COUNT(*) count FROM messages WHERE reply_to_id=? AND sender_type='system'", [timed.id]))!.count, 1n)
  })

  await t.test('T17 100 concurrent messages have continuous room sequence', async () => {
    const responses = await Promise.all(Array.from({ length: 100 }, (_, index) => send('동시 메시지 ' + index)))
    for (const response of responses) check(response, 201)
    const sequence = await rows<{ room_seq: bigint }>(pool, 'SELECT room_seq FROM messages WHERE room_id=? ORDER BY room_seq', [room])
    assert.deepEqual(sequence.map(record => Number(record.room_seq)), Array.from({ length: sequence.length }, (_, i) => i + 1))
  })

  await t.test('History keeps ACL and the full timeline contract, skipping four sidebar queries', async test => {
    const latest = check(await call('GET', messagePath), 200).json()
    assert.equal(latest.messages.length, 100)
    assert.equal(latest.before, latest.messages[0].roomSeq)
    const older = messagePath + '?before=' + latest.before
    check(await call('GET', messagePath + '?view=history'), 400)
    check(await call('GET', older + '&view=invalid'), 400)
    check(await call('GET', older + '&view=history', undefined, {}), 401)
    check(await call('GET', '/rooms/' + randomUUID() + '/messages?before=2&view=history'), 404)
    const query = test.mock.method(pool, 'query')
    try {
      const full = check(await call('GET', older), 200)
      const count = query.mock.callCount()
      query.mock.resetCalls()
      const light = check(await call('GET', older + '&view=history'), 200)
      const { messages, before, jobs, agents, files, tasks } = full.json()
      assert.ok(messages.length && BigInt(messages.at(-1).roomSeq) < BigInt(latest.before))
      assert.ok([jobs, agents, files, tasks].every(Array.isArray))
      assert.deepEqual(light.json(), { messages, before })
      assert.equal(query.mock.callCount(), count - 4)
      assert.ok(light.rawPayload.length < full.rawPayload.length)
      test.diagnostic(JSON.stringify({ messages: messages.length,
        full: { queries: count, bytes: full.rawPayload.length },
        history: { queries: query.mock.callCount(), bytes: light.rawPayload.length } }))
    } finally { query.mock.restore() }
  })

  await t.test('Long poll checks the inbox on a new assignment and ignores unrelated commits', async test => {
    const project = check(await call('POST', '/projects', { name: '대기 검증', slug: login + '-poll' }), 201).json()
    const watchers = ['poll-a-' + marker, 'poll-b-' + marker]
    const credentials = []
    for (const watcher of watchers) {
      const token = 'aw_' + watcher + '_' + issue()
      await write(pool, "INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode) VALUES (?,?,?,'mock','realtime')",
        [watcher, watcher, userId])
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,'["agent:inbox"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), watcher, 'aw_poll_test', sha(token)])
      credentials.push({ authorization: 'Bearer ' + token })
    }
    const location = await makeRoom(project.id, '대기 검증 방', watchers)
    const post = (targets: string[]) => call('POST', '/rooms/' + location + '/messages',
      { body: '검사', clientMsgId: randomUUID(), mentionAgentIds: targets })
    check(await call('GET', '/agent/inbox?wait=1', undefined, credentials[0]), 204)
    assert.equal(signals.listenerCount('inbox:' + watchers[0]), 0)
    const emitted = test.mock.method(signals, 'emit')
    const query = test.mock.method(pool, 'query')
    const count = () => query.mock.calls.filter(c => String(c.arguments[0]).includes('inputFileCount FROM jobs')).length
    const polls = credentials.map(async headers => call('GET', '/agent/inbox?wait=3', undefined, headers))
    try {
      const untilWaiting = async (n: number) => {
        const waiting = () => watchers.reduce((total, id) => total + signals.listenerCount('inbox:' + id), 0)
        for (let i = 0; i < 100 && waiting() !== n; i++) await delay(5)
        assert.equal(waiting(), n)
      }
      await untilWaiting(2)
      const start = performance.now()
      await assert.rejects(transaction(async db => {
        notifyInboxAfterCommit(db, watchers[0])
        throw Error('test rollback')
      }), /test rollback/)
      for (let i = 0; i < 4; i++) {
        check(await post([]), 201)
        await untilWaiting(2)
      }
      const unrelatedQueries = count() - 2
      for (const [i, watcher] of watchers.entries()) {
        const request = check(await post([watcher]), 201).json()
        const list = check(await polls[i], 200).json()
        assert.equal(list.jobs[0].jobId, await inJob(request.id, watcher))
        await untilWaiting(1 - i)
      }
      const duration = performance.now() - start
      const wakeups = emitted.mock.calls.map(c => c.arguments[0]).filter(name => String(name).startsWith('inbox:'))
      assert.deepEqual(wakeups, watchers.map(id => 'inbox:' + id))
      test.diagnostic(JSON.stringify({ unrelatedQueries, totalInboxQueries: count(), elapsedMs: Math.round(duration) }))
      // Slow runners can legitimately cross the periodic fallback interval.
      if (duration < 900) {
        assert.equal(unrelatedQueries, 0)
        assert.equal(count(), 4)
      }
    } finally {
      emitted.mock.restore()
      query.mock.restore()
      await Promise.all(polls)
    }
  })

  await t.test('T22 Discord failure stays in the outbox and stops after three retries', async test => {
    const target = (await first<{ id: string }>(pool, "SELECT id FROM notifications WHERE room_id=? AND channel='discord' LIMIT 1", [room]))!
    const sending = test.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
      const body = JSON.parse(String(options.body))
      assert.doesNotMatch(body.content, /운영 명령|대리 등록|정기 작업/)
      return new Response('', { status: 503 })
    })
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        await write(pool, 'UPDATE notifications SET next_attempt=UTC_TIMESTAMP(6)-INTERVAL 1 DAY WHERE id=?', [target.id])
        await flushNotifications()
        const state = (await first<{ status: string; attempts: number }>(pool,
          'SELECT status,attempts FROM notifications WHERE id=?', [target.id]))!
        assert.equal(state.attempts, attempt)
        assert.equal(state.status, attempt < 4 ? 'pending' : 'abandoned')
      }
      assert.ok(sending.mock.callCount() >= 4)
      assert.ok(await first(pool, "SELECT id FROM audit_logs WHERE target_id=? AND action='notify.discord' AND outcome='error'", [target.id]))
    } finally { sending.mock.restore() }
  })

  await t.test('T18 delayed transaction and T15 Last-Event-ID replay', async () => {
    const after = (await first<{ last_seq: bigint }>(pool, 'SELECT last_seq FROM stream_counter WHERE id=1'))!.last_seq
    const stream = new AbortController()
    const opening = await fetch(origin + prefix + '/events', {
      headers: { cookie, 'Last-Event-ID': String(after) }, signal: stream.signal,
    })
    assert.equal(opening.status, 200)
    assert.equal(opening.headers.get('x-accel-buffering'), 'no')
    const reader = opening.body!.getReader()
    const db = await direct()
    const held = id()
    const following = id()
    try {
      const project = (await first<{ project_id: string }>(pool, 'SELECT project_id FROM rooms WHERE id=?', [room]))!.project_id
      await db.beginTransaction()
      await events(db, { id: room, project_id: project }, [{ type: 'test.delayed', id: held }])
      let committed = false
      const contender = transaction(conn => events(conn, { id: other, project_id: project }, [{ type: 'test.following', id: following }]))
        .then(() => { committed = true })
      await delay(2000)
      assert.equal(committed, false)
      await db.commit()
      await contender
      let buffer = ''
      const deadline = setTimeout(() => stream.abort(), 8000)
      try {
        while (!buffer.includes(following)) {
          const received = await reader.read()
          if (received.done) break
          buffer += new TextDecoder().decode(received.value)
        }
        assert.ok(buffer.includes(held) && buffer.indexOf(held) < buffer.indexOf(following), buffer)
        assert.match(buffer, new RegExp('id: ' + (after + 1n) + '\\n'))
        assert.match(buffer, new RegExp('id: ' + (after + 2n) + '\\n'))
      } finally { clearTimeout(deadline) }
    } finally {
      stream.abort()
      await db.end()
    }
  })

  await t.test('Mock Bridge HTTP round-trip with a real local database and artifact', async () => {
    // Keep end-to-end traffic separate from the earlier quota and concurrency tests.
    await transaction(async db => {
      await write(db, "INSERT INTO agents (id,display_name,owner_user_id,adapter_type,delivery_mode) VALUES (?,?,?,'mock','realtime')",
        [browserAgent, '브라우저 검증 비서', userId])
      await write(db, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,'["agent:inbox","agent:run","agent:post"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`,
      [id(), browserAgent, 'aw_browser_test', sha(browserToken)])
      await write(db, "INSERT INTO room_members (room_id,principal_type,principal_id) VALUES (?,'agent',?)", [room, browserAgent])
    })
    const message = check(await send('Bridge 왕복 검증', [browserAgent], [firstArtifact.artifactVersionId]), 201).json<{ id: string }>()
    const job = await inJob(message.id, browserAgent)
    const bridge = spawn(process.execPath, ['--import', 'tsx', 'bridges/mock/index.ts'], {
      env: { ...process.env, AW_WORKSPACE_URL: origin, AW_AGENT_TOKEN: browserToken }, stdio: 'pipe', windowsHide: true,
    })
    let logs = ''
    bridge.stdout.on('data', chunk => { logs += String(chunk) })
    bridge.stderr.on('data', chunk => { logs += String(chunk) })
    try {
      for (let attempt = 0; attempt < 100 && !logs.includes('"event":"complete"'); attempt++) await delay(100)
      assert.match(logs, /"event":"file"/)
      assert.match(logs, /"status":"succeeded"/)
      assert.equal((await first<{ status: string }>(pool, 'SELECT status FROM jobs WHERE id=?', [job]))!.status, 'succeeded')
    } finally {
      if (bridge.exitCode === null && bridge.signalCode === null) {
        bridge.kill()
        await once(bridge, 'exit')
      }
    }
  })

  await t.test('T15 390px/1440px browser login, chat and tabs', { skip: process.env.AW_TEST_BROWSER !== '1' }, async () => {
    const callText = '브라우저 호출 상태 검증 ' + marker
    const callSource = check(await send(callText, [browserAgent]), 201).json<{ id: string; roomSeq: string }>()
    const jobId = await inJob(callSource.id, browserAgent)
    const browserNickname = '브라우저 검증 별명 🍀'
    check(await call('PATCH', '/agent/profile', { displayName: browserNickname }, browserAgentHeaders()), 200)
    const browser = await chromium.launch({ headless: true })
    try {
      const site = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await site.newPage()
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(origin + '/?room=' + room)
      await page.getByLabel('계정', { exact: true }).fill(login)
      await page.getByLabel('비밀번호', { exact: true }).fill(password)
      const untilFreshCode = (lastTotpStep + 1) * 30000 - Date.now()
      if (untilFreshCode > 0) await delay(untilFreshCode + 100)
      await page.getByLabel('인증 코드를 입력하세요').fill(totp(secret).generate())
      const [loggedIn] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/auth/login')),
        page.getByRole('button', { name: '작업실 열기' }).click(),
      ])
      assert.equal(loggedIn.status(), 200, await loggedIn.text())
      await page.getByRole('heading', { name: /검증 채팅/ }).waitFor({ timeout: 8000 })
      const callArticle = page.locator('#chat-message-' + callSource.id)
      await callArticle.locator('.job .chip').filter({ hasText: '대기' }).waitFor()
      check(await call('PUT', '/agent/rooms/' + room + '/cursor', { lastReadSeq: callSource.roomSeq }, browserAgentHeaders()), 200)
      await page.reload()
      await callArticle.getByText(/확인함 \(답변 전\)/).waitFor()
      const runner = check(await call('POST', '/agent/jobs/' + jobId + '/claim', {}, browserAgentHeaders()), 200).json()
      const result = check(await call('POST', '/agent/runs/' + runner.runId + '/complete',
        { outcome: 'succeeded', reply: { body: '브라우저 호출 응답 검증' } }, browserAgentHeaders(runner.leaseToken)), 200).json()
      await callArticle.getByText(/답변 완료/).waitFor()
      await page.locator('#chat-message-' + result.messageId).getByText(browserNickname, { exact: true }).waitFor()
      const message = '브라우저 화면 검증 ' + marker
      await page.getByRole('textbox', { name: '메시지', exact: true }).fill(message)
      await page.getByRole('button', { name: '전송', exact: true }).click()
      await page.getByText(message, { exact: true }).waitFor()
      const original = page.locator('article').filter({ hasText: message }).first()
      await original.getByRole('button', { name: '메시지에 답글' }).click()
      const commentOnly = page.getByRole('checkbox', { name: '호출 없이 답글' })
      assert.equal(await commentOnly.isChecked(), false)
      await commentOnly.check()
      const composer = page.getByRole('textbox', { name: '메시지', exact: true })
      await composer.fill('채팅 답글 ')
      await page.getByRole('button', { name: '이모지 입력' }).click()
      await page.getByRole('button', { name: '👍 입력' }).click()
      assert.match(await composer.inputValue(), /👍/u)
      const [replyRequest] = await Promise.all([
        page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith(messagePath)),
        page.getByRole('button', { name: '전송', exact: true }).click(),
      ])
      assert.equal(replyRequest.postDataJSON().autoCall, false)
      const reply = page.locator('article').filter({ hasText: /채팅 답글.*👍/u }).first()
      await reply.locator('.quoted').click()
      assert.equal(await original.evaluate(element => document.activeElement === element), true)
      await original.getByRole('button', { name: '이모지 반응 추가' }).click()
      await original.getByRole('button', { name: '🎉 반응' }).click()
      await original.locator('button[aria-label="🎉 반응"][aria-pressed="true"]').waitFor()
      await site.setOffline(true)
      app.server.closeAllConnections()
      await page.getByText('실시간 연결을 복구하고 있습니다.', { exact: true }).waitFor({ timeout: 10000 })
      const offlineMessage = '연결 복구 후 수신 ' + marker
      check(await send(offlineMessage), 201)
      await site.setOffline(false)
      await page.getByText(offlineMessage, { exact: true }).waitFor({ timeout: 10000 })
      await page.getByRole('button', { name: /^파일/ }).click()
      await page.getByRole('heading', { name: '공유 파일' }).waitFor()
      await page.getByRole('button', { name: /^작업/ }).first().click()
      await page.getByRole('heading', { name: '작업 카드' }).waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1440)
      await page.setViewportSize({ width: 390, height: 844 })
      await page.getByRole('button', { name: '프로젝트 메뉴' }).click()
      await page.getByRole('button', { name: '검증 채팅' }).click()
      await page.locator('.message-text').filter({ hasText: message }).waitFor()
      await page.getByRole('button', { name: '참여 에이전트 패널' }).click()
      await page.getByRole('heading', { name: '참여 에이전트' }).waitFor()
      await page.getByText(/^마지막 접속 /).first().waitFor()
      await page.getByText(/^이 방 읽음 /).first().waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
      assert.deepEqual(errors, [])
      const articleId = await original.getAttribute('id')
      assert.ok(articleId)
      await page.goto(origin + '/?room=' + room + '&message=' + articleId.slice('chat-message-'.length))
      await page.locator('#' + articleId + ':focus').waitFor()
    } finally { await browser.close() }
  })

  await t.test('T07 API restart closes the stream and preserves the room', { timeout: 8000 }, async () => {
    const controller = new AbortController()
    const stream = await fetch(origin + prefix + '/events', { headers: { cookie }, signal: controller.signal })
    assert.equal(stream.status, 200)
    try {
      await app.close()
      const replacement = await buildApp({ worker: false })
      try {
        await replacement.listen({ host: '127.0.0.1', port })
        const response = await fetch(origin + prefix + messagePath, { headers: { cookie } })
        assert.equal(response.status, 200)
        const data = await response.json() as { messages: { body: string }[]; files: { artifactVersionId: string }[] }
        assert.ok(data.messages.some(message => message.body.includes('동시 메시지')))
        assert.ok(data.files.some(file => file.artifactVersionId === firstArtifact.artifactVersionId))
      } finally { await replacement.close() }
    } finally { controller.abort() }
  })
})
