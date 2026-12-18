import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { Transform } from 'node:stream'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { isChatImage } from '../shared/chat.js'
import { agent, user } from './auth.js'
import type { Principal } from './auth.js'
import { artifactRoot, maxUploadSize } from './config.js'
import { first, id, pool, rows, transaction, write } from './db.js'
import type { Db } from './db.js'
import { active, events, fileColumns, fileData, idempotent, roomFor, runFor } from './domain.js'
import type { Version } from './domain.js'
import { missing, param, parse, Problem, strict, text, uuid } from './problem.js'

const types: Record<string, string[]> = {
  '.pdf': ['application/pdf'], '.md': ['text/markdown', 'text/plain'], '.txt': ['text/plain'],
  '.csv': ['text/csv', 'application/vnd.ms-excel'], '.json': ['application/json'], '.sql': ['application/sql', 'text/plain'],
  '.html': ['text/html'], '.htm': ['text/html'], '.js': ['text/javascript', 'application/javascript'],
  '.svg': ['image/svg+xml'], '.png': ['image/png'], '.jpg': ['image/jpeg'], '.jpeg': ['image/jpeg'], '.webp': ['image/webp'],
  '.gif': ['image/gif'], '.zip': ['application/zip', 'application/x-zip-compressed'], '.mp4': ['video/mp4'],
  '.webm': ['video/webm'], '.wav': ['audio/wav'], '.mp3': ['audio/mpeg'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.pptx': ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
}
const uploadFields = {
  filename: text(255), mime: text(127), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  sizeBytes: z.number().int().positive(),
}
const finalizeFields = strict({ artifactId: uuid.nullish(), baseVersion: z.number().int().min(1).max(2147483646).nullish() })
type Upload = {
  id: string; room_id: string; project_id: string; job_run_id: string | null; filename: string; declared_mime: string;
  declared_size: bigint; received_bytes: bigint; declared_sha256: string | null; received_sha256: string | null;
  temp_key: string; status: string;
}
type StoredFile = Version & { storage_key: string }
export const tempRoot = join(artifactRoot, 'tmp')
export const blobRoot = join(artifactRoot, 'files')
export const orphanRoot = join(artifactRoot, 'orphans')
export async function ensureStorage() {
  await Promise.all([tempRoot, blobRoot, orphanRoot].map(path => mkdir(path, { recursive: true, mode: 0o700 })))
}
export function blobPath(key: string) {
  if (!/^[0-9a-f]{2}\/[0-9a-f]{2}\/[0-9a-f-]{36}$/.test(key)) throw Error('Invalid storage key')
  return join(blobRoot, key)
}
function tempPath(key: string) {
  if (!/^[0-9a-f-]{36}$/.test(key)) throw Error('Invalid temporary key')
  return join(tempRoot, key)
}
async function sync(path: string, directory = false) {
  // Windows does not expose directory fsync through Node. NAS Linux syncs directory entries too.
  if (directory && process.platform === 'win32') return
  const handle = await open(path, directory ? 'r' : 'r+')
  try { await handle.sync() } finally { await handle.close() }
}
function validateFile(filename: string, suppliedMime: string) {
  const name = filename.replace(/[\p{Cc}\p{Cf}]/gu, '').split(/[\\/]/).pop()!.trim()
  const allowed = types[extname(name).toLowerCase()]
  const mime = suppliedMime.trim().toLowerCase()
  if (!allowed || (!allowed.includes(mime) && mime !== 'application/octet-stream')) throw new Problem(415, 'unsupported_file_type')
  return { name, mime: allowed[0] }
}
async function selectUpload(db: Db | typeof pool, principal: Principal, uploadId: string, lock = false) {
  const upload = await first<Upload>(db, `SELECT * FROM uploads
    WHERE id=? AND created_by_type=? AND created_by_id=? AND expires_at>UTC_TIMESTAMP(6)` + (lock ? ' FOR UPDATE' : ''),
    [uploadId, principal.type, principal.id])
  if (!upload) throw missing()
  return upload
}
async function authorizeUpload(db: Db | typeof pool, principal: Principal, upload: Upload, token: unknown, lock = false) {
  if (principal.type === 'agent') {
    const scope = upload.job_run_id ? 'agent:run' : 'agent:post'
    if (!principal.scopes.includes(scope) && !(upload.job_run_id && principal.scopes.includes('agent:review'))) throw new Problem(403, 'forbidden_scope')
    if (upload.job_run_id) {
      const access = await runFor(db, principal, upload.job_run_id, token, lock)
      active(access.run)
      if (access.run.constraints_json.work?.permission === 'read_only') throw new Problem(403, 'upload_forbidden')
      if (access.run.status === 'cancel_requested' || access.run.timed_out) throw new Problem(409, 'cancel_requested')
      if (!access.room.can_upload) throw new Problem(403, 'upload_forbidden')
      return access
    }
  }
  const room = await roomFor(db, principal, upload.room_id, lock)
  if (!room.can_upload) throw new Problem(403, 'upload_forbidden')
  return { room, run: undefined }
}

function fileDisposition(filename: string, inline: boolean) {
  const fallback = filename.replace(/[^a-zA-Z0-9._ -]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16))
  return (inline ? 'inline' : 'attachment') + '; filename="' + fallback + '"; filename*=UTF-8\'\'' + encoded
}
async function matchesImage(file: StoredFile) {
  const expected = Buffer.from(file.mime === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff', 'hex')
  const actual = Buffer.alloc(expected.length)
  const handle = await open(blobPath(file.storage_key), 'r')
  try {
    const { bytesRead } = await handle.read(actual, 0, expected.length, 0)
    return bytesRead === expected.length && actual.equals(expected)
  } finally { await handle.close() }
}
export async function serveFile(request: FastifyRequest, reply: FastifyReply, file: StoredFile, preview: boolean) {
  const size = Number(file.sizeBytes)
  const inline = preview && (isChatImage(file.mime) ? await matchesImage(file)
    : ['application/pdf', 'image/gif', 'image/webp'].includes(file.mime))
  reply.type(inline ? file.mime : 'application/octet-stream').headers({
    'Accept-Ranges': 'bytes', 'X-Content-SHA256': file.sha256, 'Content-Disposition': fileDisposition(file.name, inline),
    'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff',
  })
  let start = 0
  let end = size - 1
  if (request.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range)
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
      end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end
    } else start = size
    if (start >= size || end < start) return reply.code(416).header('Content-Range', 'bytes */' + size).send()
    reply.code(206).header('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
  }
  return reply.header('Content-Length', end - start + 1).send(createReadStream(blobPath(file.storage_key), { start, end }))
}
export function fileRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/octet-stream', (_request, stream, done) => done(null, stream))
  for (const agentRoute of [false, true]) {
    const prefix = '/api/v1/' + (agentRoute ? 'agent/' : '') + 'uploads'
    const identity = (req: FastifyRequest, reply: FastifyReply) => agentRoute ? agent(req, reply, ['agent:run', 'agent:post','agent:review']) : user(req, reply)
    app.post(prefix, async (request, reply) => {
      const principal = await identity(request, reply)
      const submit = parse(strict({ ...uploadFields, roomId: uuid.optional(), runId: uuid.optional() }), request.body)
      if (submit.sizeBytes > maxUploadSize) throw new Problem(413, 'file_too_large')
      if (agentRoute ? !!submit.runId === !!submit.roomId : !submit.roomId || submit.runId) throw new Problem(400, 'invalid_request')
      if (principal.type === 'agent' && principal.scopes.includes('agent:review') &&
          (!submit.runId || submit.mime !== 'text/markdown' || !submit.filename.endsWith('.md') || submit.sizeBytes > 262144)) throw new Problem(403,'forbidden_scope')
      if (principal.type === 'agent' && !principal.scopes.includes(submit.runId ? 'agent:run' : 'agent:post') && !principal.scopes.includes('agent:review')) {
        throw new Problem(403, 'forbidden_scope')
      }
      const { name, mime } = validateFile(submit.filename, submit.mime)
      const result = await idempotent(request, principal, async db => {
        let roomId = submit.roomId
        if (submit.runId) {
          const access = await runFor(db, principal, submit.runId, request.headers['x-lease-token'], true)
          active(access.run)
          if (access.run.constraints_json.work?.permission === 'read_only') throw new Problem(403, 'upload_forbidden')
          if (access.run.status === 'cancel_requested' || access.run.timed_out) throw new Problem(409, 'cancel_requested')
          roomId = access.room.id
        }
        const room = await roomFor(db, principal, roomId!, true)
        if (!room.can_upload) throw new Problem(403, 'upload_forbidden')
        if (principal.type === 'agent' && !submit.runId) {
          // Serialize a per-agent daily budget across all rooms, including unfinished uploads.
          await first(db, 'SELECT id FROM agents WHERE id=? FOR UPDATE', [principal.id])
          const budget = await first<{ n: bigint; bytes: bigint | null }>(db, `SELECT COUNT(*) n,SUM(declared_size) bytes
            FROM uploads WHERE created_by_type='agent' AND created_by_id=? AND job_run_id IS NULL
            AND created_at>UTC_TIMESTAMP(6)-INTERVAL 1 DAY`, [principal.id])
          if (Number(budget!.n) >= 100 || Number(budget!.bytes ?? 0) + submit.sizeBytes > 1024 * 1024 * 1024) {
            throw new Problem(429, 'proactive_upload_budget')
          }
        }
        const uploadId = id()
        await write(db, `INSERT INTO uploads (id,project_id,room_id,created_by_type,created_by_id,job_run_id,
          filename,declared_size,declared_sha256,declared_mime,temp_key,expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 24 HOUR)`, [
          uploadId, room.project_id, room.id, principal.type, principal.id, submit.runId ?? null,
          name, submit.sizeBytes, submit.sha256 ?? null, mime, uploadId,
        ])
        const expiry = await first<{ expires_at: Date }>(db, 'SELECT expires_at FROM uploads WHERE id=?', [uploadId])
        return { status: 201, body: { uploadId, expiresAt: expiry!.expires_at } }
      })
      return reply.code(result.status).send(result.body)
    })
    app.put(prefix + '/:uploadId/content', { bodyLimit: maxUploadSize }, async (request, reply) => {
      const principal = await identity(request, reply)
      const uploadId = param(request, 'uploadId')
      const upload = await selectUpload(pool, principal, uploadId)
      await authorizeUpload(pool, principal, upload, request.headers['x-lease-token'])
      if (upload.status !== 'pending') throw new Problem(409, 'upload_closed')
      if (request.headers['content-type'] !== 'application/octet-stream') throw new Problem(415, 'unsupported_media_type')
      const stagingKey = id()
      const path = tempPath(stagingKey)
      const digest = createHash('sha256')
      let bytes = 0
      let committed = false
      try {
        await pipeline(request.body as Readable, new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length
            if (bytes > Number(upload.declared_size)) { callback(new Problem(413, 'file_too_large')); return }
            digest.update(chunk)
            callback(null, chunk)
          },
        }), createWriteStream(path, { flags: 'wx', mode: 0o600 }))
        if (bytes !== Number(upload.declared_size)) throw new Problem(422, 'size_mismatch')
        await sync(path)
        await sync(tempRoot, true)
        const checksum = digest.digest('hex')
        const previous = await transaction(async db => {
          await authorizeUpload(db, principal, upload, request.headers['x-lease-token'], true)
          const current = await selectUpload(db, principal, uploadId, true)
          if (current.status !== 'pending') throw new Problem(409, 'upload_closed')
          if (current.received_sha256) {
            if (current.received_sha256 !== checksum) throw new Problem(409, 'upload_already_received')
            return null
          }
          await write(db, `UPDATE uploads SET received_bytes=?,received_sha256=?,temp_key=?,updated_at=UTC_TIMESTAMP(6)
            WHERE id=?`, [bytes, checksum, stagingKey, uploadId])
          return current.temp_key
        })
        committed = !!previous
      } finally {
        if (!committed) {
          // A failed COMMIT response can mean the DB already owns this file.
          const linked = await first(pool, 'SELECT id FROM uploads WHERE temp_key=?', [stagingKey]).catch(() => true)
          if (!linked) await rm(path, { force: true }).catch(() => {})
        }
      }
      return reply.code(204).send()
    })
    app.post(prefix + '/:uploadId/finalize', async (request, reply) => {
      const principal = await identity(request, reply)
      const uploadId = param(request, 'uploadId')
      const input = parse(finalizeFields, request.body ?? {})
      if (!!input.artifactId !== !!input.baseVersion) throw new Problem(400, 'base_version_required')
      const result = await idempotent(request, principal, async db => {
        const initial = await selectUpload(db, principal, uploadId)
        const access = await authorizeUpload(db, principal, initial, request.headers['x-lease-token'], true)
        const upload = await selectUpload(db, principal, uploadId, true)
        if (upload.status !== 'pending') throw new Problem(409, 'upload_closed')
        if (!upload.received_sha256 || upload.received_bytes !== upload.declared_size) throw new Problem(422, 'upload_incomplete')
        if (upload.declared_sha256 && upload.declared_sha256 !== upload.received_sha256) throw new Problem(422, 'checksum_mismatch')
        const artifactId = input.artifactId ?? id()
        if (input.artifactId) {
          if (principal.type === 'agent' && principal.scopes.includes('agent:review')) throw new Problem(403,'forbidden_scope')
          const proactive = principal.type === 'agent' && !upload.job_run_id
          // A work card can revise only the selected base version or an output of this run.
          if (access.run?.constraints_json.work && !await first(db, `SELECT v.id FROM artifact_versions v
            WHERE v.artifact_id=? AND v.version=? AND (v.job_run_id=? OR EXISTS
              (SELECT 1 FROM job_inputs i WHERE i.job_id=? AND i.artifact_version_id=v.id))`,
          [artifactId, input.baseVersion, upload.job_run_id, access.run.id])) throw missing()
          const allowed = proactive
            ? `EXISTS(SELECT 1 FROM artifact_versions v WHERE v.artifact_id=a.id AND v.version=1
                AND v.created_by_type='agent' AND v.created_by_id=?)
               AND NOT EXISTS(SELECT 1 FROM artifact_versions v WHERE v.artifact_id=a.id
                AND (v.created_by_type<>'agent' OR v.created_by_id<>?))`
            : `EXISTS(SELECT 1 FROM artifact_versions v WHERE v.artifact_id=a.id
                AND ((EXISTS(SELECT 1 FROM job_inputs i WHERE i.job_id=? AND i.artifact_version_id=v.id) AND v.version=?)
                 OR (v.created_by_type='agent' AND v.created_by_id=?)))`
          const current = await first<{ current_version: number; allowed: number }>(db, `
            SELECT a.current_version,(${allowed}) allowed
            FROM artifacts a WHERE a.id=? AND a.room_id=? AND a.deleted_at IS NULL FOR UPDATE`,
          [...(proactive ? [principal.id, principal.id] : [access.run?.id ?? null, input.baseVersion, principal.id]),
            artifactId, access.room.id])
          if (!current || (agentRoute && !current.allowed)) throw missing()
          const updated = await write(db, 'UPDATE artifacts SET current_version=current_version+1 WHERE id=? AND current_version=?',
            [artifactId, input.baseVersion])
          if (!updated.affectedRows) throw new Problem(409, 'version_conflict', 'version_conflict', { currentVersion: current.current_version })
        } else {
          await write(db, 'INSERT INTO artifacts (id,project_id,room_id,name,current_version,created_by) VALUES (?,?,?,?,1,?)',
            [artifactId, upload.project_id, access.room.id, upload.filename, principal.id])
        }
        const shard1 = uploadId.slice(-4, -2)
        const shard2 = uploadId.slice(-2)
        const key = [shard1, shard2, uploadId].join('/')
        const destination = blobPath(key)
        await mkdir(join(blobRoot, shard1, shard2), { recursive: true, mode: 0o700 })
        try {
          await rename(tempPath(upload.temp_key), destination)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (await stat(destination)).size !== Number(upload.declared_size)) throw error
        }
        await sync(destination)
        await sync(tempRoot, true)
        await sync(join(blobRoot, shard1, shard2), true)
        await sync(join(blobRoot, shard1), true)
        await sync(blobRoot, true)
        const artifactVersionId = id()
        const version = (input.baseVersion ?? 0) + 1
        await write(db, `INSERT INTO artifact_versions (id,artifact_id,version,base_version,storage_key,sha256,size_bytes,
          mime,original_filename,created_by_type,created_by_id,job_run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [
          artifactVersionId, artifactId, version, input.baseVersion ?? null, key, upload.received_sha256, upload.declared_size,
          upload.declared_mime, upload.filename, principal.type, principal.id, upload.job_run_id,
        ])
        await write(db, "UPDATE uploads SET status='finalized',updated_at=UTC_TIMESTAMP(6) WHERE id=?", [uploadId])
        await events(db, access.room, [{ type: 'file.updated', id: artifactId }])
        return { status: 201, body: { artifactId, artifactVersionId, version, sha256: upload.received_sha256!,
          name: upload.filename, sizeBytes: Number(upload.declared_size), mime: upload.declared_mime, currentVersion: version } }
      })
      return reply.code(result.status).send(result.body)
    })
  }
  app.get('/api/v1/files/:versionId', async (req, reply) => {
    const principal = await user(req, reply)
    const file = await first<StoredFile & { room_id: string }>(pool, `SELECT ${fileColumns},v.storage_key,a.room_id FROM artifact_versions v
      JOIN artifacts a ON a.id=v.artifact_id WHERE v.id=? AND a.deleted_at IS NULL`, [param(req, 'versionId')])
    if (!file) throw missing()
    await roomFor(pool, principal, file.room_id)
    return serveFile(req, reply, file, (req.query as { preview?: string }).preview === '1')
  })
  app.get('/api/v1/agent/rooms/:roomId/files/:versionId', async (req, reply) => {
    const principal = await agent(req, reply, 'agent:post')
    const roomId = param(req, 'roomId')
    await roomFor(pool, principal, roomId)
    // Collaboration exposes published message attachments, never unpublished drafts.
    const file = await first<StoredFile>(pool, `SELECT ${fileColumns},v.storage_key
      FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id
      WHERE v.id=? AND a.room_id=? AND a.deleted_at IS NULL AND EXISTS(
        SELECT 1 FROM message_attachments ma JOIN messages m ON m.id=ma.message_id
        WHERE ma.artifact_version_id=v.id AND m.room_id=? AND m.deleted_at IS NULL)`, [param(req, 'versionId'), roomId, roomId])
    if (!file) throw missing()
    return serveFile(req, reply, file, isChatImage(file.mime) && (req.query as { preview?: string }).preview === '1')
  })
  app.get('/api/v1/agent/runs/:runId/files/:versionId', async (req, reply) => {
    const principal = await agent(req, reply, ['agent:run','agent:review'])
    const { run } = await runFor(pool, principal, param(req, 'runId'), req.headers['x-lease-token'])
    active(run)
    if (principal.scopes.includes('agent:review')) {
      const approved=run.constraints_json.work?.followUp, version=param(req,'versionId')
      if (!approved || (version!==approved.reportId && !approved.designs?.some(d=>d.id===version))) throw missing()
    }
    const file = await first<StoredFile>(pool, `SELECT ${fileColumns},v.storage_key FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id
      WHERE v.id=? AND a.room_id=? AND a.deleted_at IS NULL AND
      (EXISTS(SELECT 1 FROM job_inputs i WHERE i.job_id=? AND i.artifact_version_id=v.id) OR
      (? IS NULL AND v.created_by_type='agent' AND v.created_by_id=?))`, [param(req, 'versionId'), run.room_id, run.id, run.parent_job_id, principal.id])
    if (!file) throw missing()
    return serveFile(req, reply, file, false)
  })
}
export async function listFiles(roomId: string) {
  const versions = await rows<Version>(pool, `SELECT ${fileColumns} FROM artifact_versions v
    JOIN artifacts a ON a.id=v.artifact_id WHERE a.room_id=? AND a.deleted_at IS NULL
    ORDER BY a.created_at DESC, v.version DESC`, [roomId])
  return versions.map(fileData)
}

// The cursor is the first unseen version. Compare inside MariaDB to preserve microseconds.
export async function filePage(roomId: string, start?: string) {
  const anchor = start ? `JOIN artifact_versions pivot ON pivot.id=?
    JOIN artifacts origin ON origin.id=pivot.artifact_id AND origin.room_id=a.room_id AND origin.deleted_at IS NULL` : ''
  const range = start ? 'AND (v.created_at < pivot.created_at OR (v.created_at=pivot.created_at AND v.id<=pivot.id))' : ''
  const page = await rows<Version & { recent: number }>(pool, `SELECT ${fileColumns},
    (v.created_at > UTC_TIMESTAMP(6) - INTERVAL 24 HOUR) recent
    FROM artifact_versions v JOIN artifacts a ON a.id=v.artifact_id ${anchor}
    WHERE a.room_id=? AND a.deleted_at IS NULL ${range}
    ORDER BY v.created_at DESC,v.id DESC LIMIT 21`, start ? [start,roomId] : [roomId])
  const boundary = start ? -1 : page.findIndex(v => !v.recent)
  const count = boundary < 0 ? 20 : boundary
  return { files: page.slice(0,count).map(({recent,...file}) => fileData(file)),
    fileNext: page[count]?.artifactVersionId ?? null }
}
