import { readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { FastifyBaseLogger } from 'fastify'
import { first, pool, rows, transaction, write } from '../api/db.js'
import { appendMessage, events, getJob, hasRunOutput } from '../api/domain.js'
import { blobRoot, orphanRoot, tempRoot } from '../api/files.js'
import { enqueueNotification, flushNotifications } from '../api/notifications.js'
import { stopPanel } from '../api/panel.js'
import { returnToParent } from '../api/handoff.js'
import { expireLocalChecks } from '../api/local-room.js'

async function sweepJobs(expiry: boolean) {
  const jobs = await rows<{ id: string; room_id: string }>(pool, `
    SELECT DISTINCT j.id,j.room_id FROM jobs j LEFT JOIN job_runs r ON r.job_id=j.id AND r.status='active'
    WHERE ` + (expiry
    ? `j.expires_at<=UTC_TIMESTAMP(6) AND j.status IN ('queued','running','cancel_requested','awaiting_approval')
       AND COALESCE(JSON_VALUE(j.constraints_json,'$.handoff.state'),'') NOT IN ('waiting','approval')`
    : "r.lease_expires_at<=UTC_TIMESTAMP(6) AND j.status IN ('running','cancel_requested')") + ' LIMIT 100')
  for (const item of jobs) await transaction(async db => {
    await first(db, 'SELECT id FROM rooms WHERE id=? FOR UPDATE', [item.room_id])
    const job = await getJob(db, item.id, true)
    if (!['queued', 'running', 'cancel_requested','awaiting_approval'].includes(job.status)) return
    const run = await first<{ id: string; attempt: number; lost: number }>(db, `
      SELECT id,attempt,(lease_expires_at<=UTC_TIMESTAMP(6)) lost FROM job_runs WHERE job_id=? AND status='active' FOR UPDATE`, [job.id])
    if (expiry ? !job.expired : !run?.lost) return
    const room = { id: job.room_id, project_id: job.project_id }
    if (job.expired && job.constraints_json.round) {
      await stopPanel(db,room,job,'expired')
      return
    }
    let status: string
    const { work, externalRunId } = job.constraints_json
    if (run && (!job.read_only || externalRunId || (work && work.executor !== 'agent') ||
      await hasRunOutput(db, run.id))) status = 'unknown'
    else if (job.expired) status = 'expired'
    else if (job.status === 'cancel_requested') status = 'cancelled'
    else if (run && run.attempt < job.max_attempts) status = 'queued'
    else status = 'failed'
    if (run) {
      await write(db, `UPDATE job_runs SET status='lease_expired',ended_at=UTC_TIMESTAMP(6),
        finished_detail=? WHERE id=? AND status='active'`, [status === 'cancelled' ? 'runtime_cancel_unsupported' : null, run.id])
    }
    await write(db, 'UPDATE jobs SET status=?,not_before=UTC_TIMESTAMP(6)+INTERVAL ? SECOND,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
      [status, status === 'queued' ? 15 * 2 ** ((run?.attempt ?? 1) - 1) : 0, job.id])
    const changed = [{ type: 'job.updated', id: job.id }]
    if (job.parent_job_id) await returnToParent(db,room,job,status)
    if (work) await write(db, 'UPDATE tasks SET status=?,updated_at=UTC_TIMESTAMP(6) WHERE id=?',
      [status === 'cancelled' ? 'cancelled' : 'todo', job.task_id])
    if (status === 'expired' || status === 'unknown') {
      const body = status === 'expired' ? job.display_name + ' 요청의 응답 기한이 지났습니다. 필요하면 다시 요청해 주세요.'
        : job.display_name + ' 요청의 실행 상태를 확인할 수 없습니다.'
      const message = await appendMessage(db, { roomId: room.id, sender: { type: 'system', id: 'worker' },
        body, kind: 'system', replyTo: work?.sourceMessageId ?? job.source_message_id })
      changed.push({ type: 'message.created', id: message.id })
      await enqueueNotification(db, room.id, job.id, status)
    }
    await events(db, room, changed)
  })
}
export const reclaimLeases = () => sweepJobs(false)
export const expireJobs = () => sweepJobs(true)

async function trimHistory() {
  const deletes = [
    'DELETE FROM events WHERE created_at<UTC_TIMESTAMP(6)-INTERVAL 30 DAY ORDER BY seq LIMIT 1000',
    'DELETE FROM idempotency_records WHERE expires_at<=UTC_TIMESTAMP(6) LIMIT 1000',
    'DELETE FROM user_sessions WHERE expires_at<=UTC_TIMESTAMP(6) LIMIT 1000',
    'DELETE FROM login_attempts WHERE window_start<=UTC_TIMESTAMP(6)-INTERVAL 1 DAY LIMIT 1000',
    "DELETE FROM notifications WHERE status IN ('sent','abandoned') AND next_attempt<=UTC_TIMESTAMP(6)-INTERVAL 30 DAY LIMIT 1000",
  ]
  for (const sql of deletes) await write(pool, sql)
  const expired = await rows<{ id: string; temp_key: string }>(pool,
    'SELECT id,temp_key FROM uploads WHERE expires_at<=UTC_TIMESTAMP(6) LIMIT 200')
  for (const upload of expired) {
    const removed = await write(pool, 'DELETE FROM uploads WHERE id=? AND expires_at<=UTC_TIMESTAMP(6) AND temp_key=?',
      [upload.id, upload.temp_key])
    if (removed.affectedRows && /^[0-9a-f-]{36}$/.test(upload.temp_key)) await rm(join(tempRoot, upload.temp_key), { force: true })
  }
  for (const file of await readdir(tempRoot, { withFileTypes: true })) {
    if (!file.isFile() || !/^[0-9a-f-]{36}$/.test(file.name)) continue
    const path = join(tempRoot, file.name)
    const info = await stat(path).catch(() => null)
    if (info && Date.now() - info.mtimeMs >= 86400000 && !(await first(pool, 'SELECT id FROM uploads WHERE temp_key=?', [file.name]))) {
      await rm(path, { force: true })
    }
  }
}
async function quarantineOrphans() {
  const cutoff = Date.now() - 7 * 86400000
  const entries = await readdir(blobRoot, { recursive: true, withFileTypes: true })
  for (const file of entries) {
    const second = basename(file.parentPath)
    const firstShard = basename(join(file.parentPath, '..'))
    if (!file.isFile() || !/^[0-9a-f-]{36}$/.test(file.name) || !/^[0-9a-f]{4}$/.test(firstShard + second)) continue
    const key = [firstShard, second, file.name].join('/')
    const path = join(file.parentPath, file.name)
    const info = await stat(path).catch(() => null)
    if (info && info.mtimeMs < cutoff &&
      !(await first(pool, 'SELECT id FROM artifact_versions WHERE storage_key=?', [key])) &&
      !(await first(pool, 'SELECT id FROM uploads WHERE id=?', [file.name]))) {
      await rename(path, join(orphanRoot, String(Date.now()) + '-' + file.name))
    }
  }
  for (const entry of await readdir(orphanRoot, { withFileTypes: true })) {
    if (entry.isFile() && /^\d+-[a-f0-9-]{36}$/.test(entry.name) &&
      Number(entry.name.split('-')[0]) < Date.now() - 30 * 86400000) {
      await rm(join(orphanRoot, entry.name), { force: true })
    }
  }
}
export function startWorker(log: FastifyBaseLogger) {
  const timers: NodeJS.Timeout[] = []
  const active = new Set<Promise<void>>()
  let stopping = false
  let nextGc = 0
  function every(name: string, period: number, run: () => Promise<void>) {
    let busy = false
    const tick = () => {
      if (busy || stopping) return
      busy = true
      const task = run().catch(error => log.warn({ code: error.code, worker: name }, 'Worker tick failed'))
        .finally(() => { active.delete(task); busy = false })
      active.add(task)
    }
    timers.push(setInterval(tick, period).unref())
    tick()
  }
  every('lease', 10000, reclaimLeases)
  every('expiry', 60000, expireJobs)
  every('local-check-expiry', 30000, expireLocalChecks)
  every('notifications', 3000, flushNotifications)
  every('retention', 3600000, async () => {
    await trimHistory()
    if (Date.now() >= nextGc) {
      await quarantineOrphans()
      nextGc = Date.now() + 7 * 86400000
    }
  })
  return async () => {
    stopping = true
    for (const timer of timers) clearInterval(timer)
    await Promise.allSettled(active)
  }
}
