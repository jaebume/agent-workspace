import { existsSync } from 'node:fs'
import { open, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import Fastify, { LogController } from 'fastify'
import cookies from '@fastify/cookie'
import helmet from '@fastify/helmet'
import staticFiles from '@fastify/static'
import { agentRoutes } from './agent.js'
import { memoryRoutes } from './memory.js'
import { memoryAdminRoutes } from './memory-admin.js'
import { chatRoutes } from './chat.js'
import { authRoutes, issue, mac } from './auth.js'
import { aliasHosts, proxyAddresses, publicUrl } from './config.js'
import { first, pool } from './db.js'
import { ensureStorage, fileRoutes, tempRoot } from './files.js'
import { notificationRoutes } from './notifications.js'
import { ownerNotificationRoutes } from './owner-notifications.js'
import { missing, Problem } from './problem.js'
import { streamRoutes } from './stream.js'
import { workspaceRoutes } from './workspace.js'
import { localRoomRoutes } from './local-room.js'
import { startWorker } from '../worker/index.js'

export async function buildApp(options: { worker?: boolean; logger?: boolean } = {}) {
  mac('startup')
  await ensureStorage()
  const app = Fastify({
    logger: options.logger ?? false, logController: new LogController({ disableRequestLogging: true }),
    trustProxy: proxyAddresses.length ? proxyAddresses : false,
    requestTimeout: 300000, connectionTimeout: 330000, bodyLimit: 256 * 1024, forceCloseConnections: 'idle',
  })
  await app.register(cookies)
  await app.register(helmet, {
    strictTransportSecurity: { maxAge: 31536000, includeSubDomains: false, preload: false },
    referrerPolicy: { policy: 'same-origin' },
    contentSecurityPolicy: {
      useDefaults: false, directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'"],
        frameAncestors: ["'none'"], baseUri: ["'none'"], objectSrc: ["'none'"], formAction: ["'self'"],
      },
    },
  })
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow')
    if (aliasHosts.includes(req.hostname)) {
      if (!['GET', 'HEAD'].includes(req.method) || req.url.startsWith('/api/')) throw missing()
      return reply.redirect(publicUrl.origin + '/' + req.url.replace(/^\/+/, ''), 308)
    }
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store')
    if (publicUrl.protocol === 'https:' && req.url.startsWith('/api/') && req.hostname !== publicUrl.hostname) throw missing()
  })
  app.setErrorHandler((error: Error & { code?: string; statusCode?: number; errno?: number }, req, reply) => {
    let result: Problem
    if (error instanceof Problem) result = error
    else if (error.errno === 1062) result = new Problem(409, 'conflict')
    else if (error.errno === 1452 || error.errno === 4025) result = new Problem(400, 'invalid_request')
    else if (error.statusCode && error.statusCode < 500) result = new Problem(error.statusCode, 'invalid_request')
    else {
      req.log.error({ code: error.code, errno: error.errno, route: req.routeOptions.url }, 'Request failed')
      result = new Problem(500, 'internal_error')
    }
    const path=req.routeOptions.url??''
    const fields=path.endsWith('/claim')?['executor','capability','reviewSha']:
      path.endsWith('/heartbeat')?['progress','externalRunId']:null
    return reply.code(result.status).type('application/problem+json').send({
      type: '/problems/' + result.code, title: result.code, status: result.status, code: result.code, detail: result.message, ...result.extra,
      ...(result.code==='idempotency_key_required'&&{requiredHeaders:['Idempotency-Key']}),
      ...(fields&&result.status===400&&{allowedFields:fields,bodyExample:{},
        requiredHeaders:path.endsWith('/heartbeat')?['Idempotency-Key','X-Lease-Token']:['Idempotency-Key']}),
    })
  })
  app.get('/health/live', async () => ({ ok: true }))
  app.get('/health/ready', async (_req, reply) => {
    const test = join(tempRoot, '.ready-' + issue(8))
    try {
      await first(pool, 'SELECT id FROM claim_gate WHERE id=1')
      const handle = await open(test, 'wx', 0o600)
      await handle.close()
      await rm(test)
      return { ok: true }
    } catch {
      return reply.code(503).send({ ok: false })
    }
  })
  authRoutes(app)
  workspaceRoutes(app)
  localRoomRoutes(app)
  agentRoutes(app)
  memoryRoutes(app)
  memoryAdminRoutes(app)
  chatRoutes(app)
  fileRoutes(app)
  streamRoutes(app)
  notificationRoutes(app)
  ownerNotificationRoutes(app)
  const assets = resolve('dist/web')
  if (existsSync(assets)) {
    // Never reuse a cached entry document after a deployment. Hashed assets stay cacheable.
    app.addHook('onSend',async (_req,reply,payload)=>{
      if (String(reply.getHeader('content-type')).startsWith('text/html')) reply.header('Cache-Control','no-store')
      return payload
    })
    await app.register(staticFiles, { root: assets, index: false, maxAge: '1h' })
    app.get('/', async (_req, reply) => reply.sendFile('index.html'))
    app.get('/memory', async (_req, reply) => reply.sendFile('index.html'))
  }
  app.setNotFoundHandler(() => { throw missing() })
  if (options.worker !== false) {
    const stop = startWorker(app.log)
    app.addHook('onClose', stop)
  }
  return app
}
