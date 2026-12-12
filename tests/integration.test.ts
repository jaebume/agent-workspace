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
const { id, first, pool, rows, transaction, write, direct } = await import('../src/api/db.js')
const { issue, mac, passwordHash, seal, sha, totp } = await import('../src/api/auth.js')
const { events } = await import('../src/api/domain.js')
const { flushNotifications } = await import('../src/api/notifications.js')
const { expireJobs, reclaimLeases } = await import('../src/worker/index.js')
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
  const scheduled = 'scheduled-' + marker
  const manual = 'manual-' + marker
  const token = 'aw_' + agentId + '_' + issue()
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

  await t.test('Shared chat: peer calls, mentions, quotas, quotes, images, reactions and author edits', async () => {
    const project = check(await call('POST', '/projects', { name: '채팅 협업 검증', slug: login + '-chat' }), 201).json()
    const shared = await makeRoom(project.id, '채팅 협업 방', [agentId, scheduled])
    const another = await makeRoom(project.id, '별도 방', [agentId])
    const ownerTimeline = '/rooms/' + shared + '/messages'
    const timeline = '/agent' + ownerTimeline
    const credential = async (name: string) => {
      const value = 'aw_' + name + '_' + issue()
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,'["agent:post","agent:inbox","agent:run"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`,
      [id(), name, 'aw_chat_test', sha(value)])
      return { authorization: 'Bearer ' + value }
    }
    const sender = await credential(agentId)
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

    const [job] = post.calls
    const jobList = check(await call('GET', '/agent/inbox?wait=0', undefined, receiver), 200).json().jobs
    assert.ok(jobList.some((entry: { jobId: string }) => entry.jobId === job.jobId))
    const run = check(await call('POST', '/agent/jobs/' + job.jobId + '/claim', {}, idem(receiver)), 200).json()
    assert.deepEqual(run.context.requester, { type: 'agent', id: agentId })
    assert.equal(run.context.trigger.sender.type, 'agent'); assert.equal(run.context.trigger.untrusted, true)
    assert.equal(run.context.inputFiles.length, 2)
    const result = check(await call('POST', '/agent/runs/' + run.runId + '/complete',
      { outcome: 'succeeded', reply: { body: '검토 완료 ✅' } }, { ...idem(receiver), 'x-lease-token': run.leaseToken }), 200).json()
    const resultMessage = check(await call('GET', timeline + '/' + result.messageId, undefined, sender), 200).json()
    assert.equal(resultMessage.replyTo.id, post.id); assert.equal(resultMessage.addressedToMe, true)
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
    const removed = check(await call('GET', postPath, undefined, receiver), 200).json()
    assert.ok(removed.deletedAt); assert.equal(removed.body, ''); assert.deepEqual(removed.attachments, [])
    assert.equal(check(await call('GET', timeline + '/' + result.messageId, undefined, sender), 200).json().replyTo.deleted, true)
    check(await call('GET', pngPath.slice(prefix.length), undefined, receiver), 404)
    assert.equal(check(await call('GET', '/agent/rooms/' + shared + '/my-posts', undefined, sender), 200).json().count, 2)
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

    const postHeaders = async (agent: string) => {
      const value = 'aw_' + agent + '_' + issue()
      await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
        VALUES (?,?,?,?,'["agent:post"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`, [id(), agent, 'aw_cursor_test', sha(value)])
      return { authorization: 'Bearer ' + value }
    }
    const self = await postHeaders(agentId)
    const nextSession = await postHeaders(agentId)
    const peer = await postHeaders(scheduled)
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
      const message = check(await call('POST', timeline, { body: '커서 테스트 ' + index, clientMsgId: randomUUID() }), 201)
      messageSeqs.push(message.json<{ roomSeq: string }>().roomSeq)
    }
    const [firstSeq, secondSeq, thirdSeq] = messageSeqs
    assert.equal(firstSeq, '9007199254740992')
    assert.equal(secondSeq, '9007199254740993')
    assert.deepEqual(await listedRoom(), { lastReadSeq: '0', latestSeq: thirdSeq, unread: true })
    assert.deepEqual(await listedRoom(self, agentOnly), { lastReadSeq: '0', latestSeq: '0', unread: false })
    const key = randomUUID()
    const saved = check(await put(firstSeq, self, key), 200).json()
    assert.equal(saved.lastReadSeq, firstSeq)
    assert.ok(Number.isFinite(Date.parse(saved.updatedAt)))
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

  await t.test('T22 Discord failure stays in the outbox and stops after three retries', async test => {
    const target = (await first<{ id: string }>(pool, "SELECT id FROM notifications WHERE room_id=? AND channel='discord' LIMIT 1", [room]))!
    const sending = test.mock.method(globalThis, 'fetch', async (_url: URL, options: RequestInit) => {
      const body = JSON.parse(String(options.body))
      assert.doesNotMatch(body.content, /운영 명령|대리 등록|정기 작업/)
      return new Response('', { status: 503 })
    })
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        await write(pool, 'UPDATE notifications SET next_attempt=UTC_TIMESTAMP(6) WHERE id=?', [target.id])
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
    const message = check(await send('Bridge 왕복 검증', [agentId], [firstArtifact.artifactVersionId]), 201).json<{ id: string }>()
    const job = await inJob(message.id)
    const bridge = spawn(process.execPath, ['--import', 'tsx', 'bridges/mock/index.ts'], {
      env: { ...process.env, AW_WORKSPACE_URL: origin, AW_AGENT_TOKEN: token }, stdio: 'pipe', windowsHide: true,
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
    const browser = await chromium.launch({ headless: true })
    try {
      const site = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await site.newPage()
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(origin + '/?room=' + room)
      await page.getByLabel('계정', { exact: true }).fill(login)
      await page.getByLabel('비밀번호', { exact: true }).fill(password)
      // The scope-grant CLI already consumed a code for this owner.
      const untilFreshCode = (lastTotpStep + 1) * 30000 - Date.now()
      if (untilFreshCode > 0) await delay(untilFreshCode + 100)
      await page.getByLabel('인증 코드를 입력하세요').fill(totp(secret).generate())
      const [loggedIn] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/auth/login')),
        page.getByRole('button', { name: '작업실 열기' }).click(),
      ])
      assert.equal(loggedIn.status(), 200, await loggedIn.text())
      await page.getByRole('heading', { name: /검증 채팅/ }).waitFor({ timeout: 8000 })
      const message = '브라우저 화면 검증 ' + marker
      await page.getByRole('textbox', { name: '메시지', exact: true }).fill(message)
      await page.getByRole('button', { name: '전송', exact: true }).click()
      await page.getByText(message, { exact: true }).waitFor()
      const original = page.locator('article').filter({ hasText: message }).first()
      await original.getByRole('button', { name: '메시지에 답글' }).click()
      const composer = page.getByRole('textbox', { name: '메시지', exact: true })
      await composer.fill('채팅 답글 ')
      await page.getByRole('button', { name: '이모지 입력' }).click()
      await page.getByRole('button', { name: '👍 입력' }).click()
      assert.match(await composer.inputValue(), /👍/u)
      await page.getByRole('button', { name: '전송', exact: true }).click()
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
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
      assert.deepEqual(errors, [])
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
