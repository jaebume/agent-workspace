import { desktopReadOnly, executors } from '../shared/work.js'
import type { Job, Room } from './domain.js'
import type { Agent } from './auth.js'
import { missing, Problem } from './problem.js'
import { reviewSource } from '../shared/review-source.js'
import type { Brief, ReviewSource } from '../shared/work.js'

type Target = { id: string; adapter?: string }
type Connection = { until: number; executors: Brief['executor'][]; source?: ReviewSource; capabilities?:Brief['requires'] }
const active = new Map<string, Connection>()
let current: ReviewSource | undefined
export function binding(agent: Agent) {
  const projectId = agent.scopes.find(s=>s.startsWith('project:'))?.slice(8)
  const roomId = agent.scopes.find(s=>s.startsWith('room:'))?.slice(5)
  if (!projectId || !roomId || agent.id !== 'reviewbot') throw new Problem(403,'forbidden_scope')
  return { projectId, roomId }
}
type Executor=Brief['executor']
type Caller=Agent & {credentialId:string}
// Presence is an advertisement, not a claim or a substitute for the run lease.
const presence=new Map<string,Map<string,number>>()
function routeKey(id:string,executor:Executor) {return id+'/'+executor}
function fresh(key:string) {
  const entries=presence.get(key)
  if(!entries) return
  for(const [id,until] of entries) if(until<=Date.now()) entries.delete(id)
  if(entries.size) return entries
  presence.delete(key)
}
export function inboxRoutes(agent:Caller,raw?:string):Executor[] {
  if(raw===undefined) return ['agent']
  if(agent.scopes.includes('agent:review')) throw new Problem(403,'forbidden_scope')
  const requested=raw.split(',')
  if(requested.some(name=>!executors.some(x=>x===name)) || new Set(requested).size!==requested.length)
    throw new Problem(400,'invalid_request')
  if(requested.some(name=>name!=='agent') &&
      (agent.adapter!=='http_bridge'||agent.id==='reviewbot'||!agent.scopes.includes('agent:run')))
    throw new Problem(403,'forbidden_scope')
  return requested as Executor[]
}
export function register(agent: Caller, digest?: string, requested:Executor[]=['agent'], isolated=false) {
  const until = Date.now()+90000
  if (agent.scopes.includes('agent:review')) {
    const link = binding(agent)
    current ??= reviewSource(process.cwd()).source
    if (!digest || digest !== current.sha256) throw new Problem(409, 'source_mismatch')
    active.set(link.projectId+'/'+link.roomId, { until, executors:['codex'], source:current,
      capabilities:isolated?['repo:workspace','exec:codex','test:isolated']:['repo:workspace','exec:codex'] })
    return link
  }
  if (digest || isolated) throw new Problem(403,'forbidden_scope')
  for(const executor of requested) {
    if(executor==='agent') continue
    const key=routeKey(agent.id,executor)
    const entries=fresh(key)??new Map<string,number>()
    entries.set(agent.credentialId,until)
    presence.set(key,entries)
  }
}
export function available(room: Room, agent: Target): Omit<Connection,'until'> {
  if(agent.id!=='reviewbot') return {executors:executors.filter(e=>e!=='agent' && fresh(routeKey(agent.id,e)))}
  const live=active.get(room.project_id+'/'+room.id)
  if (!live || live.until <= Date.now()) return { executors:[], source:undefined }
  return { executors:live.executors, source:live.source, capabilities:live.capabilities }
}
export function checkClaim(principal:Caller,job:Job,requested?:Executor) {
  checkRoute(principal,job)
  const work=job.constraints_json.work
  if(principal.scopes.includes('agent:review')) {
    if(requested && requested!=='codex') throw missing()
    return
  }
  const expected=work?.executor??'agent'
  if((requested??'agent')!==expected) throw missing()
  if(expected==='agent') return
  if(principal.adapter!=='http_bridge'||!fresh(routeKey(principal.id,expected))?.has(principal.credentialId)||
     (desktopReadOnly(principal.id,expected) && work?.permission!=='read_only')) throw missing()
}
export function checkRoute(principal: {scopes?: string[]; id:string}, job: Job) {
  const review = principal.scopes?.includes('agent:review')
  const work = job.constraints_json.work
  if (Boolean(review) !== Boolean(work?.source)) throw missing()
  if (review && (principal.id!=='reviewbot' || !principal.scopes?.includes('room:'+job.room_id) ||
    !principal.scopes.includes('project:'+job.project_id) || job.created_by_type !== 'user' ||
    work?.permission !== 'artifact_write' || work.executor !== 'codex')) throw missing()
}
