import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, link, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { pipeline } from 'node:stream/promises'
import mariadb from 'mariadb'

const root = resolve(process.env.BACKUP_ROOT ?? 'data/backups')
const source = resolve(process.env.ARTIFACT_ROOT ?? 'data/artifacts')
const db = process.env.DB_NAME ?? 'agent_workspace'
const databaseName = /^[A-Za-z0-9_]+$/
const backupName = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/
const storageKey = /^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f-]{36}$/

async function checksum(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
async function sync(path, directory = false) {
  if (directory && process.platform === 'win32') return
  const fd = await open(path, directory ? 'r' : 'r+')
  try { await fd.sync() } finally { await fd.close() }
}
async function snapshot(dump) {
  let messages = 0
  let latestEvent = 0n
  let allocated = 0n
  const files = []
  const lines = createInterface({ input: createReadStream(dump), crlfDelay: Infinity })
  for await (const line of lines) {
    if (line.startsWith('INSERT INTO `messages` VALUES (')) messages++
    if (line.startsWith('INSERT INTO `events` VALUES (')) {
      const seq = BigInt(line.match(/^INSERT INTO `events` VALUES \((\d+),/)[1])
      if (seq > latestEvent) latestEvent = seq
    }
    if (line.startsWith('INSERT INTO `stream_counter` VALUES (')) {
      allocated = BigInt(line.match(/^INSERT INTO `stream_counter` VALUES \(1,(\d+)\)/)[1])
    }
    if (line.startsWith('INSERT INTO `artifact_versions` VALUES (')) {
      const item = line.match(/^INSERT INTO `artifact_versions` VALUES \('[0-9a-f-]{36}','[0-9a-f-]{36}',\d+,(?:NULL|\d+),'([0-9a-f\/-]+)','([0-9a-f]{64})',(\d+),/)
      if (!item || !storageKey.test(item[1])) throw Error('Unexpected artifact metadata in database dump')
      files.push({ key: item[1], sha256: item[2], sizeBytes: Number(item[3]) })
    }
  }
  if (allocated < latestEvent) throw Error('Invalid event counter in database dump')
  return { messages, latestEvent: String(latestEvent), lastAllocatedSeq: String(allocated), artifactVersions: files.length, files }
}
async function currentCredentials() {
  return {
    host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306),
    socketPath: process.env.DB_SOCKET,
    user: process.env.DB_USER ?? 'aw_backup',
    password: process.env.DB_PASSWORD_FILE ? (await readFile(process.env.DB_PASSWORD_FILE, 'utf8')).trim() : process.env.DB_PASSWORD,
  }
}
function commandArgs(config) {
  const link = config.socketPath ? ['--protocol=SOCKET', '--socket=' + config.socketPath]
    : ['--protocol=TCP', '--host=' + config.host, '--port=' + config.port]
  return [...link, '--user=' + config.user, '--default-character-set=utf8mb4']
}
function command(binary, args, config, attach) {
  // MYSQL_PWD is confined to the temporary client process. Docker supplies the password via a secret file.
  const child = spawn(binary, args, { env: { ...process.env, MYSQL_PWD: config.password }, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  const finished = once(child, 'close').then(([code]) => { if (code !== 0) throw Error(basename(binary) + ' exited ' + code) })
  return Promise.all([finished, attach(child)])
}
async function listBackups() {
  return (await readdir(root)).filter(name => backupName.test(name)).sort().reverse()
}
async function makeBackup() {
  if (!databaseName.test(db)) throw Error('Invalid database name')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z') + '-' + randomUUID().slice(0, 8)
  const staging = join(root, '.partial-' + stamp)
  const dump = join(staging, 'database.sql')
  const previous = (await listBackups())[0]
  await mkdir(staging, { mode: 0o700 })
  const config = await currentCredentials()
  const guard = await mariadb.createConnection({ ...config, database: db })
  try {
    const lock = await guard.query('SELECT GET_LOCK(?,10) acquired', ['agent-workspace:' + db])
    if (Number(lock[0]?.acquired) !== 1) throw Error('Migration or backup in progress')
    await command(process.env.MARIADB_DUMP ?? 'mariadb-dump', [
      ...commandArgs(config), '--single-transaction', '--routines', '--triggers', '--hex-blob',
      '--skip-lock-tables', '--skip-add-locks', '--skip-extended-insert', db,
    ], config, child => {
      child.stdin.end()
      return pipeline(child.stdout, createWriteStream(dump, { flags: 'wx', mode: 0o600 }))
    })
  } finally { await guard.end() }
  await sync(dump)
  const state = await snapshot(dump)
  await mkdir(join(staging, 'artifacts'), { mode: 0o700 })
  for (const file of state.files) {
    const dest = join(staging, 'artifacts', file.key)
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
    const prior = previous ? join(root, previous, 'artifacts', file.key) : null
    if (!(prior && await link(prior, dest).then(() => true, () => false))) {
      await copyFile(join(source, 'files', file.key), dest)
    }
    if (await checksum(dest) !== file.sha256 || (await stat(dest)).size !== file.sizeBytes) throw Error('Artifact verification failed')
    await sync(dest)
    await sync(dirname(dest), true)
    await sync(dirname(dirname(dest)), true)
  }
  await sync(join(staging, 'artifacts'), true)
  const manifest = join(staging, 'manifest.json')
  await writeFile(manifest, JSON.stringify({ database: db, createdAt: new Date().toISOString(),
    dumpSha256: await checksum(dump), ...state }, null, 2), { flag: 'wx', mode: 0o600 })
  await sync(manifest)
  await sync(staging, true)
  await rename(staging, join(root, stamp))
  await sync(root, true)
  console.log(JSON.stringify({ backup: stamp, messages: state.messages, artifacts: state.artifactVersions, latestEvent: state.latestEvent }))
}
async function verify(name) {
  const backup = name ?? (await listBackups())[0]
  if (!backupName.test(backup ?? '')) throw Error('No matching completed backup')
  const path = join(root, backup)
  const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
  const dump = join(path, 'database.sql')
  if (await checksum(dump) !== manifest.dumpSha256) throw Error('Dump checksum mismatch')
  const state = await snapshot(dump)
  for (const [key, value] of Object.entries(state)) {
    if (JSON.stringify(value) !== JSON.stringify(manifest[key])) throw Error('Manifest state mismatch: ' + key)
  }
  for (const file of state.files) {
    const artifact = join(path, 'artifacts', file.key)
    if ((await stat(artifact)).size !== file.sizeBytes || await checksum(artifact) !== file.sha256) throw Error('Artifact checksum mismatch')
  }
  return { backup, path, dump, manifest }
}
async function restore(name, target, directory) {
  if (!/^agent_workspace_restore_[a-z0-9_]+$/.test(target ?? '') || target === db || !directory) throw Error('Use a new isolated restore database and directory')
  const { path, dump, manifest } = await verify(name)
  const config = await currentCredentials()
  const connection = await mariadb.createConnection({ ...config, database: target })
  try {
    if ((await connection.query('SHOW TABLES')).length) throw Error('Restore database must be empty')
    const destination = resolve(directory)
    await mkdir(destination, { mode: 0o700 })
    for (const file of manifest.files) {
      const output = join(destination, 'files', file.key)
      await mkdir(dirname(output), { recursive: true, mode: 0o700 })
      await copyFile(join(path, 'artifacts', file.key), output)
      if (await checksum(output) !== file.sha256) throw Error('Restored artifact checksum mismatch')
    }
    await command(process.env.MARIADB_CLIENT ?? 'mariadb', [...commandArgs(config), target], config, child => {
      child.stdout.resume()
      return pipeline(createReadStream(dump), child.stdin)
    })
    const [result] = await connection.query(`SELECT (SELECT COUNT(*) FROM messages) messages,
      (SELECT COUNT(*) FROM artifact_versions) files,(SELECT COALESCE(MAX(seq),0) FROM events) seq,
      (SELECT last_seq FROM stream_counter WHERE id=1) allocated`)
    if (Number(result.messages) !== manifest.messages || Number(result.files) !== manifest.artifactVersions ||
      String(result.seq) !== manifest.latestEvent || String(result.allocated) !== manifest.lastAllocatedSeq) throw Error('Restored row counts differ')
    console.log(JSON.stringify({ restored: target, messages: manifest.messages, artifacts: manifest.artifactVersions, latestEvent: manifest.latestEvent }))
  } finally { await connection.end() }
}
try {
  const [, , mode = 'create', name, target, directory] = process.argv
  if (mode === 'create') await makeBackup()
  else if (mode === 'verify') console.log(JSON.stringify({ verified: (await verify(name)).backup }))
  else if (mode === 'restore') await restore(name, target, directory)
  else throw Error('Use create, verify [backup], or restore backup isolated-db new-directory')
} catch (error) {
  console.error(error.code ?? error.message)
  process.exitCode = 1
}
