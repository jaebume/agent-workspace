import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRateLimit } from '../src/api/rate-limit.js'

test('per-key limit is exact and denial does not extend the window', () => {
  let now = 0
  const take = createRateLimit(2, () => now)
  assert.equal(take('a', 2), 0)
  assert.equal(take('a', 2), 0)
  assert.equal(take('a', 2), 60)
  now = 59999
  assert.equal(take('a', 2), 1)
  now++
  assert.equal(take('a', 2), 0)
})

test('a full map fails closed, preserves active keys and reuses expired slots in order', () => {
  let now = 0
  const take = createRateLimit(2, () => now)
  assert.equal(take('first', 1), 0)
  now = 10000
  assert.equal(take('second', 2), 0)
  assert.equal(take('third', 1), 50)
  assert.equal(take('second', 2), 0)
  now = 60000
  assert.equal(take('first', 1), 0)
  assert.equal(take('second', 2), 10)
  assert.equal(take('third', 1), 10)
  now = 70000
  assert.equal(take('third', 1), 0)
  assert.equal(take('first', 1), 50)
})
