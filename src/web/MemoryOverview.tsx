import { useEffect, useState } from 'react'
import { ArrowLeft, RefreshCw, FileText, Trash2, UsersRound } from 'lucide-react'
import { api, fileSize } from './api.js'
import './memory.css'

type Overview = {
  agents: { id: string; name: string; enabled: number; mode: string }[]
  credentials: { agentId: string; expiresAt: string; lastUsedAt: string | null }[]
  docs: { ownerAgentId: string; name: string; state: string; shared: boolean; version: number; sizeBytes: number; sizeWarning: boolean; updatedAt: string }[]
}
const fmt = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' })
const date = (s: string) => fmt.format(new Date(s))

export function MemoryOverview() {
  const [data, setData] = useState<Overview>()
  const [error, setError] = useState(false)
  const [selected, select] = useState('')
  useEffect(() => {
    void api<Overview>('/memory').then(setData, () => setError(true))
  }, [])
  const agent = data?.agents.find(a => a.id === selected) ?? data?.agents[0]
  const tokens = data?.credentials.filter(c => c.agentId === agent?.id) ?? []
  const docs = data?.docs.filter(d => d.ownerAgentId === agent?.id) ?? []
  const active = docs.filter(d => d.state === 'active')
  return <main className="memory-page">
    <header><a href="/"><ArrowLeft size={16}/>작업실</a>
      <button onClick={() => location.reload()}><RefreshCw size={15}/>새로고침</button></header>
    <h1>비서 기억 저장소</h1>
    <p>비서별 문서와 기억 전용 토큰의 상태를 확인합니다. 모든 시각은 한국 시간입니다.</p>
    {error ? <p className="error" role="alert">현황을 불러오지 못했습니다. 로그인 상태와 소유자 권한을 확인해 주세요.</p>
      : !data ? <p role="status">불러오는 중…</p> : !agent ? <p>등록된 대상 비서가 없습니다.</p> :
      <>
        <nav aria-label="비서 선택">{data.agents.map(a => <button key={a.id}
          aria-pressed={a.id === agent.id} onClick={() => select(a.id)}>
          <strong>{a.name}</strong><small>@{a.id}</small>
        </button>)}</nav>
        <section>
          <h2>{agent.name} · 기억 토큰</h2>
          {(!agent.enabled || agent.mode === 'manual') && <p className="error">이 비서는 API 접속이 중지되어 있습니다.</p>}
          {!tokens.length && <p>사용 가능한 기억 토큰이 없습니다.</p>}
          {tokens.map((c, i) => <div className="memory-token" key={i}>
            <strong className={Date.parse(c.expiresAt) - Date.now() < 14 * 86400000 ? 'near' : ''}>
              {date(c.expiresAt)} 만료</strong>
            <span>{c.lastUsedAt ? '최근 사용 ' + date(c.lastUsedAt) : '아직 사용하지 않음'}</span>
          </div>)}
        </section>
        <section>
          <h2>문서 {active.length} / 50 <small>공유 {active.filter(d => d.shared).length} · 휴지통 {docs.length - active.length}</small></h2>
          {!docs.length && <p>아직 저장한 문서가 없습니다.</p>}
          {docs.map(d => <div className="memory-row" key={d.name}>
            {d.state === 'deleted' ? <Trash2 size={18}/> : d.shared ? <UsersRound size={18}/> : <FileText size={18}/>}
            <div><strong>{d.name}</strong><small>{d.state === 'deleted' ? '휴지통' : d.shared ? '공유' : '개인'} · v{d.version} · {fileSize(d.sizeBytes)}</small>
              {d.sizeWarning && <small className="size-warning">정리 권장 · 16 KiB 이상 (최대 64 KiB)</small>}
            </div>
            <time dateTime={d.updatedAt}>{date(d.updatedAt)}</time>
          </div>)}
        </section>
      </>}
  </main>
}
