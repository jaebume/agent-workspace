import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'

test('event stream revalidates the session before each batch and stops on logout', async t => {
  const modules = {
    './auth.js': 'export const user=()=>({id:"user",session:"sample"}),sha=()=>"digest"',
    './problem.js': 'export const parse=(s,v)=>s.parse(v),strict=()=>({parse:v=>v})',
    './db.js': `
      export const pool={}, queries=[], batches=[]
      export function first(_, sql, args) {
        queries.push({sql,args})
        if (queries.length === 1) return {seq:1n,oldest:1n}
      }
      export function rows() {
        batches.push(1)
        return [{seq:1n,allowed:1,type:'update'}]
      }
      export const waitForCommit=()=>{}
    `,
  }
  const url = source => 'data:text/javascript,' + encodeURIComponent(source)
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL?.endsWith('/stream.ts') && name.startsWith('.')) {
        assert.ok(Object.hasOwn(modules, name), 'unexpected stream dependency')
        return {url:url(modules[name]), shortCircuit:true}
      }
      return next(name, context)
    },
  })
  t.after(() => hooks.deregister())
  const { streamRoutes } = await import('../src/api/stream.ts')
  const { queries, batches } = await import(url(modules['./db.js']))
  let route
  streamRoutes({addHook(){},get(_,handler){route=handler}})
  const lines = []
  const raw = Object.assign(new EventEmitter(), {
    writeHead(){}, write(line){ lines.push(line); return true }, end(){ this.emit('close') },
  })
  const reply = {raw, header(){}, hijack(){}, getHeaders(){return {}}}
  await route({query:{after:'0'},headers:{},log:{warn(){assert.fail('interrupted')}}},reply)
  assert.equal(queries.length,2)
  assert.deepEqual(queries[1].args,['digest','user'])
  assert.match(queries[1].sql,/s\.expires_at>UTC_TIMESTAMP\(6\) AND u\.disabled_at IS NULL/)
  assert.equal(batches.length,1)
  assert.equal(lines.filter(line=>line.includes('update')).length,1)
})
