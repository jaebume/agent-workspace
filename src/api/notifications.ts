import type { FastifyInstance } from 'fastify'
import { sendNotification } from 'web-push'
import { z } from 'zod'
import { audit, sha, user } from './auth.js'
import { env, publicUrl, secret } from './config.js'
import { first, id, pool, rows, write } from './db.js'
import type { Db } from './db.js'
import { parse, Problem, strict } from './problem.js'

const discord = env.DISCORD_WEBHOOK_URL || env.DISCORD_WEBHOOK_URL_FILE
  ? new URL(secret('DISCORD_WEBHOOK_URL', env.DISCORD_WEBHOOK_URL, env.DISCORD_WEBHOOK_URL_FILE)) : null
if (discord && (discord.origin !== 'https://discord.com' || !/^\/api\/webhooks\/\d+\/[\w-]+$/.test(discord.pathname))) {
  throw Error('Invalid Discord webhook URL')
}
const push = env.VAPID_PUBLIC_KEY && env.VAPID_SUBJECT ? {
  subject: env.VAPID_SUBJECT, publicKey: env.VAPID_PUBLIC_KEY,
  privateKey: secret('VAPID_PRIVATE_KEY', env.VAPID_PRIVATE_KEY, env.VAPID_PRIVATE_KEY_FILE),
} : undefined
const allowedPushOrigins = new Set(['https://fcm.googleapis.com', 'https://updates.push.services.mozilla.com',
  'https://push.services.mozilla.com', 'https://web.push.apple.com'])
function checkedEndpoint(value: string) {
  const endpoint = new URL(value)
  if (!allowedPushOrigins.has(endpoint.origin) || endpoint.username || endpoint.password || endpoint.hash || endpoint.pathname === '/') {
    throw new Problem(400, 'unsupported_push_provider')
  }
  return endpoint.href
}
const subscription = strict({ endpoint: z.url().max(2048), keys: strict({
  p256dh: z.string().regex(/^[\w-]{87}$/), auth: z.string().regex(/^[\w-]{22}$/),
}) })
export function notificationRoutes(app: FastifyInstance) {
  app.get('/api/v1/push', async (req, reply) => {
    await user(req, reply)
    return { publicKey: push?.publicKey ?? null, discord: !!discord }
  })
  app.post('/api/v1/push', async (req, reply) => {
    const principal = await user(req, reply)
    if (!push) throw new Problem(503, 'push_disabled')
    const data = parse(subscription, req.body)
    const endpoint = checkedEndpoint(data.endpoint)
    await write(pool, `INSERT INTO push_subscriptions (id,user_id,endpoint,endpoint_hash,p256dh,auth) VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE p256dh=IF(user_id=VALUES(user_id),VALUES(p256dh),p256dh),auth=IF(user_id=VALUES(user_id),VALUES(auth),auth)`,
    [id(), principal.id, endpoint, sha(endpoint), data.keys.p256dh, data.keys.auth])
    return reply.code(204).send()
  })
  app.delete('/api/v1/push', async (req, reply) => {
    const principal = await user(req, reply)
    const data = parse(strict({ endpoint: z.url().max(2048) }), req.body)
    await write(pool, 'DELETE FROM push_subscriptions WHERE user_id=? AND endpoint_hash=?', [principal.id, sha(checkedEndpoint(data.endpoint))])
    return reply.code(204).send()
  })
}
const titles = { reply: '에이전트가 답변했습니다', expired: '요청 기한이 지났습니다', unknown: '실행 상태를 확인해 주세요' }
export async function enqueueNotification(db: Db, roomId: string, subject: string, kind: keyof typeof titles, allowDiscord = true) {
  const subscriptions = push ? await rows<{ id: string }>(db, `SELECT s.id FROM push_subscriptions s JOIN room_members m
    ON m.principal_type='user' AND m.principal_id=s.user_id WHERE m.room_id=?`, [roomId]) : []
  const channels = subscriptions.map(sub => ({ channel: 'push', destination: sub.id }))
  if (discord && allowDiscord) channels.push({ channel: 'discord', destination: '00000000-0000-0000-0000-000000000000' })
  for (const { channel, destination } of channels) {
    await write(db, `INSERT INTO notifications (id,room_id,subject_id,kind,channel,destination_id) VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE id=id`, [id(), roomId, subject, kind, channel, destination])
  }
}
export async function flushNotifications() {
  const pending = await rows<{ id: string; channel: string; kind: keyof typeof titles; room_id: string; destination_id: string; attempts: number }>(
    pool, "SELECT * FROM notifications WHERE status='pending' AND next_attempt<=UTC_TIMESTAMP(6) ORDER BY next_attempt LIMIT 20")
  await Promise.all(pending.map(async notification => {
    const url = new URL('/?room=' + notification.room_id, publicUrl).href
    const title = titles[notification.kind]
    let status = 'sent'
    try {
      if (notification.channel === 'discord') {
        if (!discord) { status = 'abandoned' }
        else {
          const response = await fetch(discord, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: title + '\n' + url, allowed_mentions: { parse: [] } }),
          })
          if (!response.ok) throw Error('discord_delivery_failed')
        }
      } else {
        const target = await first<{ id: string; endpoint: string; p256dh: string; auth: string }>(pool, `
          SELECT s.id,s.endpoint,s.p256dh,s.auth FROM push_subscriptions s JOIN room_members m
          ON m.principal_type='user' AND m.principal_id=s.user_id WHERE s.id=? AND m.room_id=?`,
        [notification.destination_id, notification.room_id])
        if (!target || !push) status = 'abandoned'
        else {
          await sendNotification({
            endpoint: checkedEndpoint(target.endpoint), keys: { p256dh: target.p256dh, auth: target.auth },
          }, JSON.stringify({ title, url, tag: notification.id }), { TTL: 86400, timeout: 8000, vapidDetails: push })
          await write(pool, 'UPDATE push_subscriptions SET last_success_at=UTC_TIMESTAMP(6) WHERE id=?', [target.id])
        }
      }
    } catch (error) {
      const responseCode = (error as { statusCode?: number }).statusCode
      if (notification.channel === 'push' && (responseCode === 410 || responseCode === 404)) {
        await write(pool, 'DELETE FROM push_subscriptions WHERE id=?', [notification.destination_id])
        status = 'abandoned'
      } else status = notification.attempts >= 3 ? 'abandoned' : 'pending'
    }
    await write(pool, `UPDATE notifications SET attempts=attempts+1,status=?,next_attempt=UTC_TIMESTAMP(6)+INTERVAL ? SECOND WHERE id=?`,
      [status, 15 * 2 ** notification.attempts, notification.id])
    if (status === 'abandoned') await audit(pool, 'system', 'worker', 'notify.' + notification.channel, 'error', notification.id)
  }))
}
