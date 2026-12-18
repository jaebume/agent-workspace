import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import ipaddr from 'ipaddr.js'

const integer = (fallback: number, max: number) => z.coerce.number().int().min(1).max(max).default(fallback)
export const env = z.object({
  PUBLIC_BASE_URL: z.url().default('http://localhost:4173'),
  PUBLIC_ALIASES: z.string().default(''),
  APP_HOST: z.string().default('127.0.0.1'),
  APP_PORT: integer(4173, 65535),
  TRUST_PROXY: z.string().default(''),
  DB_HOST: z.string().default('127.0.0.1'),
  DB_PORT: integer(3306, 65535),
  DB_SOCKET: z.string().optional(),
  DB_NAME: z.string().regex(/^[a-zA-Z0-9_]+$/).default('agent_workspace'),
  DB_USER: z.string().default('aw_app'),
  DB_PASSWORD: z.string().optional(),
  DB_PASSWORD_FILE: z.string().optional(),
  MEMORY_ADMIN_OUTBOX: z.string().default(''),
  AW_SECRET: z.string().optional(),
  AW_SECRET_FILE: z.string().optional(),
  ARTIFACT_ROOT: z.string().default('data/artifacts'),
  MAX_UPLOAD_MB: integer(200, 500),
  APP_CONCURRENCY: integer(2, 10),
  DISCORD_WEBHOOK_URL: z.string().optional(),
  DISCORD_WEBHOOK_URL_FILE: z.string().optional(),
  AW_OWNER_NOTIFY_AGENT_ID: z.string().regex(/^(?:[a-z][a-z0-9_-]{1,31})?$/).default(''),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY_FILE: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
}).parse(process.env)

export function secret(name: string, value?: string, path?: string) {
  const result = path ? readFileSync(path, 'utf8').trim() : value
  if (!result) throw Error(name + ' is required')
  return result
}
export const publicUrl = new URL(env.PUBLIC_BASE_URL)
if (publicUrl.href !== publicUrl.origin + '/' || (!['localhost', '127.0.0.1'].includes(publicUrl.hostname) && publicUrl.protocol !== 'https:')) {
  throw Error('PUBLIC_BASE_URL must be an HTTPS origin (HTTP is for local development)')
}
export const maxUploadSize = env.MAX_UPLOAD_MB * 1024 * 1024
export const aliasHosts = env.PUBLIC_ALIASES.split(',').map(value => value.trim().toLowerCase()).filter(Boolean)
if (aliasHosts.some(alias => !/^[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?$/.test(alias) || alias === publicUrl.hostname)) {
  throw Error('PUBLIC_ALIASES requires alternate hostnames')
}
export const artifactRoot = resolve(env.ARTIFACT_ROOT)
export const proxyAddresses = env.TRUST_PROXY.split(',').map(value => value.trim()).filter(Boolean)
if (proxyAddresses.some(address => !ipaddr.isValid(address))) throw Error('TRUST_PROXY requires exact proxy IP addresses')
