import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'

assert.equal(process.env.DB_NAME, 'agent_workspace_test')
process.env.AW_SECRET ??= randomBytes(32).toString('hex')
process.env.PUBLIC_BASE_URL = 'http://localhost:44174'
process.env.ARTIFACT_ROOT ??= 'data/test-artifacts'
delete process.env.AW_OWNER_NOTIFY_AGENT_ID
delete process.env.DISCORD_WEBHOOK_URL
delete process.env.DISCORD_WEBHOOK_URL_FILE
delete process.env.VAPID_PUBLIC_KEY

const { buildApp } = await import('../src/api/app.js')
const { id, pool, rows, write } = await import('../src/api/db.js')
const { sha } = await import('../src/api/auth.js')

test('Proactive body addresses reach the chosen inbox with room ACL, quiet posts and loop fencing', async t => {
  const app = await buildApp({ worker: false })
  t.after(async () => { await app.close(); await pool.end() })
  const suffix = randomBytes(4).toString('hex')
  const owner = id(), project = id()
  const open = id(), alternate = id()
  const credentials: Record<string, { id: string; token: string }> = {}
  await write(pool, "INSERT INTO users (id,display_name,role) VALUES (?,?,'owner')", [owner, '검증 소유자'])
  await write(pool, 'INSERT INTO projects (id,owner_user_id,slug,name) VALUES (?,?,?,?)', [project, owner, 'qa-mention-' + suffix, '본문 호출 검증'])
  for (const room of [open, alternate])
    await write(pool, "INSERT INTO rooms (id,project_id,kind,title) VALUES (?,?,'project',?)", [room, project, '격리 검증방'])
  for (const [key, display, enabled, canPost, mode] of [
    ['writer', '작성 비서', 1, 1, 'scheduled'], ['receiver', '도우미', 1, 1, 'scheduled'],
    ['peer', '세 번째 비서', 1, 1, 'scheduled'], ['outside', '다른 방 비서', 1, 1, 'scheduled'],
    ['disabled', '중지 비서', 0, 1, 'scheduled'], ['viewer', '읽기 전용 비서', 1, 0, 'scheduled'],
    ['manual', '수동 비서', 1, 1, 'manual'],
  ] as const) {
    const agent = 'qa-' + key + '-' + suffix
    const token = 'aw_test_' + randomBytes(20).toString('hex')
    credentials[key] = { id: agent, token }
    await write(pool, "INSERT INTO agents (id,display_name,owner_user_id,enabled,adapter_type,delivery_mode) VALUES (?,?,?,?,'mock',?)",
      [agent, display, owner, enabled, mode])
    if (key !== 'outside') for (const room of [open, alternate]) {
      await write(pool, "INSERT INTO room_members (room_id,principal_type,principal_id,can_post) VALUES (?,'agent',?,?)",
        [room, agent, canPost])
    }
    await write(pool, `INSERT INTO agent_credentials (id,agent_id,token_prefix,token_hash,scopes,expires_at)
      VALUES (?,?,?,?,'["agent:post","agent:inbox","agent:run"]',UTC_TIMESTAMP(6)+INTERVAL 1 DAY)`,
    [id(), agent, 'aw_test', sha(token)])
  }
  const { writer, receiver, peer, outside } = credentials
  const endpoint = '/api/v1/agent'
  const headers = (who: keyof typeof credentials, key = randomUUID()) =>
    ({ authorization: 'Bearer ' + credentials[who].token, 'idempotency-key': key })
  const submit = async (payload: object, who = 'writer', room = open, expected = 201, key = randomUUID()) => {
    const response = await app.inject({ method: 'POST', url: endpoint + '/rooms/' + room + '/messages',
      headers: headers(who, key), payload })
    assert.equal(response.statusCode, expected, response.body)
    return response.json()
  }
  const jobRows = async (source: string) => [...await rows<{ id: string; target: string }>(pool,
    'SELECT id,assignee_agent_id target FROM jobs WHERE source_message_id=? ORDER BY assignee_agent_id', [source])]
  const inbox = (who: string) => app.inject({ method: 'GET', url: endpoint + '/inbox?wait=0', headers: headers(who) })

  const payload = { body: '정리했습니다. @도우미 질문이 있습니다. (@' + receiver.id + ')', mentionAgentIds: [] }
  const key = randomUUID()
  const published = await submit(payload, 'writer', open, 201, key)
  assert.equal(published.calls.length, 1)
  assert.equal(published.calls[0].agentId, receiver.id)
  assert.deepEqual(await submit(payload, 'writer', open, 201, key), published)
  assert.deepEqual(await jobRows(published.id), [{ id: published.calls[0].jobId, target: receiver.id }])
  const addressRows = await rows<{ agent_id: string }>(pool, 'SELECT agent_id FROM message_mentions WHERE message_id=?', [published.id])
  assert.deepEqual(addressRows.map(row => row.agent_id), [receiver.id])
  const waiting = await inbox('receiver')
  assert.equal(waiting.statusCode, 200)
  assert.deepEqual(waiting.json().jobs.map((job: { jobId: string }) => job.jobId), [published.calls[0].jobId])
  assert.equal((await inbox('peer')).statusCode, 204)

  for (const [body, who] of [
    ['다시 @도우미 호출합니다.', 'writer'], ['@' + writer.id + ' 역호출을 시도합니다.', 'receiver'],
    ['`@세 번째 비서`와 " @세 번째 비서 " 인용', 'writer'],
    ['    @세 번째 비서 코드', 'writer'],
    ['@도우미 @세 번째 비서 동시에 호출합니다.', 'writer'],
    ['@작성 비서 제 이름입니다.', 'writer'], ['@다른 방 비서 문의입니다.', 'writer'],
    ['@중지 비서 문의입니다.', 'writer'], ['@읽기 전용 비서 문의입니다.', 'writer'],
    ['@수동 비서 문의입니다.', 'writer'],
  ]) {
    const suppressed = await submit({ body }, who)
    assert.deepEqual(suppressed.calls, [], body)
    assert.deepEqual(await jobRows(suppressed.id), [])
  }
  assert.deepEqual((await submit({ body: '@세 번째 비서 회고입니다.', autoCall: false })).calls, [])
  await submit({ body: '@도우미 질문입니다.' }, 'viewer', open, 403)
  await submit({ body: '@도우미 질문입니다.' }, 'outside', open, 404)
  await submit({ body: '자기 호출', mentionAgentIds: [writer.id] }, 'writer', open, 400)
  await submit({ body: '외부 호출', mentionAgentIds: [outside.id] }, 'writer', open, 400)

  const joined = await submit({ body: '@도우미 대상으로 추가합니다.', mentionAgentIds: [peer.id, peer.id] }, 'writer', alternate)
  assert.deepEqual(joined.calls.map((call: { agentId: string }) => call.agentId).sort(), [peer.id, receiver.id].sort())
  const explicit = await submit({ body: '@도우미 중복 표시', mentionAgentIds: [receiver.id, receiver.id], autoCall: false }, 'writer', alternate)
  assert.equal(explicit.calls.length, 1)
  assert.equal(explicit.calls[0].agentId, receiver.id)
  assert.equal((await jobRows(explicit.id)).length, 1)
  const aliasOverlap = await submit({ body: '@도우미 중복 표시', mentionAgentIds: [receiver.id, receiver.id] }, 'writer', alternate)
  assert.equal(aliasOverlap.calls.length, 1)
  assert.equal((await jobRows(aliasOverlap.id)).length, 1)

  await write(pool, "UPDATE jobs SET status='succeeded',updated_at=UTC_TIMESTAMP(6) WHERE id=?", [published.calls[0].jobId])
  assert.deepEqual((await submit({ body: '@작성 비서 반대 방향입니다.' }, 'receiver')).calls, [])
  const reply = await submit({ body: '@세 번째 비서 단순 의견', replyToId: published.id, autoCall: false }, 'receiver')
  assert.deepEqual(reply.calls, [])
  console.log(JSON.stringify({ isolatedSourceMessageId: published.id, targetJobId: published.calls[0].jobId,
    recipient: receiver.id, matchingJobRows: 1, noClaim: true }))
})
