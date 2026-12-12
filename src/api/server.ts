import { buildApp } from './app.js'
import { env } from './config.js'
import { pool } from './db.js'

const app = await buildApp({ logger: true })
await app.listen({ port: env.APP_PORT, host: env.APP_HOST })
const stop = async () => {
  await app.close()
  await pool.end()
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
