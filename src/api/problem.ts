import type { FastifyRequest } from 'fastify'
import { z } from 'zod'

export class Problem extends Error {
  constructor(public status: number, public code: string, message = code, public extra = {}) {
    super(message)
  }
}
export const missing = () => new Problem(404, 'not_found')
export const uuid = z.uuid()
export const agentId = z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/)
export const text = (max: number) => z.string().trim().min(1).max(max)
export const ids = z.array(uuid).max(20).default([])
export const strict = z.strictObject
export function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value)
  if (!result.success) throw new Problem(400, 'invalid_request', result.error.issues.map(issue => issue.path.join('.') || issue.code).join(', '))
  return result.data
}
export function param(request: FastifyRequest, key: string, schema = uuid) {
  return parse(schema, (request.params as Record<string, string>)[key])
}
export function unique<T>(items: T[]) { return [...new Set(items)] }
