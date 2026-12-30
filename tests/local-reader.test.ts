import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createReader } from '../bridges/local/reader.js'
import { prepareSelection } from '../bridges/local/selection.js'

const sample = '한글\r\n// TODO fixme\r\n<<<<<<< main\n=======\n>>>>>>> test\n// FIXME'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const signal = new AbortController().signal
function fixture(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, 'aw-reader-test-'))
  t.after(() => {
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith('aw-reader-test-'))
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/main.ts'), sample)
  return { url: 'http://127.0.0.1:8088', room: randomUUID(), alias: '작업 1', root, file: ['src/main.ts'] }
}

test('read-only scan counts UTF-8 source, CRLF and empty files, without executing code', t => {
  const { root, file } = fixture(t)
  writeFileSync(join(root, 'empty.md'), '')
  const scan = prepareSelection(root, [...file, 'empty.md'])
  const bytes = Buffer.byteLength(sample)
  const expected = { status: 'ok', files: 2, bytes, lines: 6, conflicts: 3, todoLines: 2,
    sha256: hash(bytes + ':' + sample + '0:') }
  assert.deepEqual(scan(), expected)
  assert.deepEqual(scan(), expected)
  assert.equal(readFileSync(join(root, file[0]), 'utf8'), sample)
})

test('escape paths, sensitive names, duplicate selection, invalid UTF-8 and oversized input fail locally', t => {
  const { root, file } = fixture(t)
  for (const name of ['../src/main.ts', '..\\src\\main.ts', 'src/main.ts:copy.txt', '/src/main.ts',
    'C:\\src\\main.ts', '.git/HEAD.md', 'config.ts', 'SECRET.txt', 'token.txt', 'main.exe']) {
    assert.throws(() => prepareSelection(root, [name]), /unsafe/)
  }
  assert.throws(() => prepareSelection(root, []), /unsafe/)
  assert.throws(() => prepareSelection(root, [...file, ...file]), /unsafe/)
  for (const data of [Buffer.from([0xff]), Buffer.from([0]), Buffer.alloc(1024 * 1024 + 1, 65),
    '-----BEGIN PRIVATE KEY-----', 'const password = "sample"']) {
    writeFileSync(join(root, file[0]), data)
    assert.throws(() => prepareSelection(root, file), /unsafe/)
  }
})

test('hard links and a replaced source directory (Windows junction) block access', t => {
  const { root, file } = fixture(t)
  const target = fixture(t)
  const scan = prepareSelection(root, file)
  renameSync(join(root, 'src'), join(root, 'original'))
  symlinkSync(join(target.root, 'src'), join(root, 'src'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(scan(), { status: 'blocked', reason: 'unsafe' })
  assert.throws(() => prepareSelection(join(root, 'src'), ['main.ts']), /unsafe/)
  const check = prepareSelection(target.root, file)
  linkSync(join(target.root, file[0]), join(root, 'hard.ts'))
  assert.deepEqual(check(), { status: 'blocked', reason: 'unsafe' })
  assert.throws(() => prepareSelection(root, ['hard.ts']), /unsafe/)
})

test('content edits, equivalent replacements, Git HEAD changes and missing files require attention', t => {
  const { root, file } = fixture(t)
  const path = join(root, file[0])
  const changed = { status: 'blocked', reason: 'changed' }
  const original = prepareSelection(root, file)
  writeFileSync(path, 'updated')
  assert.deepEqual(original(), changed)
  const edited = prepareSelection(root, file)
  renameSync(path, path + '.old')
  writeFileSync(path, 'updated')
  assert.deepEqual(edited(), changed)
  mkdirSync(join(root, '.git'))
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/start')
  const branch = prepareSelection(root, file)
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/changed')
  assert.deepEqual(branch(), changed)
  const present = prepareSelection(root, file)
  renameSync(path, path + '.gone')
  assert.deepEqual(present(), { status: 'blocked', reason: 'unavailable' })
})

test('registration is ephemeral and poll/check/complete disclose only identity and aggregate counts', async t => {
  const options = fixture(t)
  const taskId = randomUUID()
  const actions: string[] = []
  let tokenHash = ''
  const reader = createReader(options, async (url, init) => {
    const action = String(url).split('/').at(-1)!
    actions.push(action)
    assert.equal(url, options.url + '/api/v1/local-reader/' + action)
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.signal)
    const auth = new Headers(init.headers).get('authorization')!
    assert.ok(/^Bearer [0-9a-f]{64}$/.test(auth))
    assert.ok(hash(auth.slice(7)) === tokenHash)
    const data = JSON.parse(String(init.body))
    const { alias, tokenHash: _, ...link } = reader.registration
    if (action === 'poll') {
      assert.deepEqual(data, link)
      if (actions.length === 1) return new Response(null, { status: 404 })
      return Response.json({ ...link, taskId })
    }
    if (action === 'check') assert.deepEqual(data, { ...link, taskId })
    if (action === 'complete') assert.deepEqual(data, { ...link, taskId, result: prepareSelection(options.root, options.file)() })
    return new Response(null, { status: 204 })
  })
  const reg = reader.registration
  tokenHash = reg.tokenHash
  assert.deepEqual(Object.keys(reg).sort(), ['alias', 'deviceId', 'folderId', 'linkId', 'roomId', 'tokenHash'])
  assert.equal(reg.roomId, options.room)
  assert.equal(reg.alias, options.alias)
  const next = createReader(options).registration
  assert.notEqual(next.linkId, reg.linkId)
  assert.notEqual(next.tokenHash, tokenHash)
  for (let n = 0; n < 3; n++) assert.equal(await reader.poll(signal), true)
  assert.deepEqual(actions, ['poll', 'poll', 'check', 'complete', 'poll', 'check', 'complete'])
})

test('poll rejects altered device, room, folder, link, and server-provided paths', async t => {
  const options = fixture(t)
  for (const key of ['deviceId', 'roomId', 'folderId', 'linkId', 'path']) {
    let calls = 0
    const reader = createReader(options, async (_, init) => {
      calls++
      return Response.json({ ...JSON.parse(String(init?.body)), taskId: randomUUID(), [key]: randomUUID() })
    })
    assert.equal(await reader.poll(signal), false)
    assert.equal(await reader.poll(signal), false)
    assert.equal(calls, 1)
  }
})

test('revoked link, cancelled task and unsafe URL cannot trigger completion', async t => {
  const options = fixture(t)
  for (const url of ['http://example.test', 'https://host/path', 'https://a:b@host', 'file:///tmp/source']) {
    assert.throws(() => createReader({ ...options, url }))
  }
  assert.throws(() => createReader({ ...options, alias: 'a/b' }))
  for (const status of [404, 409]) {
    const actions: string[] = []
    const reader = createReader(options, async (url, init) => {
      const action = String(url).split('/').at(-1)!
      actions.push(action)
      if (action === 'poll') return Response.json({ ...JSON.parse(String(init?.body)), taskId: randomUUID() })
      return new Response(null, { status })
    })
    assert.equal(await reader.poll(signal), status === 409)
    assert.deepEqual(actions, ['poll', 'check'])
  }
})

test('CLI prints one registration, sends aggregates to loopback and stops on unlink', { timeout: 15_000 }, async t => {
  const { room, root, alias, file } = fixture(t)
  const taskId = randomUUID()
  const actions: string[] = []
  let digest = ''
  const bodies: object[] = []
  const server = createServer(async (req, res) => {
    const action = req.url!.split('/').at(-1)!
    actions.push(action)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    bodies.push(data)
    if (action === 'poll') {
      digest = hash(req.headers.authorization!.slice(7))
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...data, taskId }))
    } else if (action === 'check') {
      res.writeHead(204).end()
    } else {
      // The link was revoked while the aggregate was being computed.
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const child = spawn(process.execPath, ['--import', 'tsx', 'bridges/local/index.ts',
    '--url', 'http://127.0.0.1:' + address.port, '--room', room, '--root', root, '--alias', alias, '--file', file[0]],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null) child.kill() })
  let stdout = '', stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const [exit] = await once(child, 'close')
  assert.equal(exit, 0)
  assert.equal(stderr, '')
  assert.equal(stdout.trim().split('\n').length, 1)
  const { tokenHash, alias: label, ...link } = JSON.parse(stdout)
  assert.equal(label, alias)
  assert.equal(tokenHash, digest)
  assert.equal(link.roomId, room)
  assert.deepEqual(Object.keys(link).sort(), ['deviceId', 'folderId', 'linkId', 'roomId'])
  assert.deepEqual(actions, ['poll', 'check', 'complete'])
  assert.deepEqual(bodies, [link, { ...link, taskId }, { ...link, taskId, result: prepareSelection(root, file)() }])
})
