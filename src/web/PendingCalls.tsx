import { AtSign, ArrowUpRight } from 'lucide-react'
import type { Job, Message } from './api.js'

type Pending = Job & { messageId: string }

export function PendingCalls({ calls, messages, open }: {
  calls: Pending[]; messages: ReadonlyMap<string, Message>; open: (id: string) => void
}) {
  if (!calls.length) return null
  const row = (job: Pending) => {
    const message = messages.get(job.messageId)
    const title = !message ? '이전 메시지 보기' : message.deletedAt ? '삭제된 메시지' : message.body || '첨부 파일 보기'
    const label = job.status === 'running' ? '실행 중' : job.messageRead ? '확인함 (답변 전)' : '대기'
    return <button key={job.id} className="pending-call" type="button" onClick={() => open(job.messageId)}>
      <span className="grow">
        <span className="pending-agent">@{job.agentId} · {label}</span>
        <span className="pending-source">{title.slice(0, 120)}</span>
      </span><ArrowUpRight size={15} aria-hidden="true"/>
    </button>
  }
  return <section className="inspector-section" aria-label="응답 대기 현황">
    <div className="section-title"><h2><AtSign size={16}/> 답변 대기 {calls.length}건</h2></div>
    <p className="secondary">최근 작업 100건 중 메시지 호출</p>
    {calls.slice(0, 3).map(row)}
    {calls.length > 3 && <details className="pending-more">
      <summary>남은 {calls.length - 3}건 보기</summary>
      {calls.slice(3).map(row)}
    </details>}
  </section>
}
