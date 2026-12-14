import { useMemo, useState } from 'react'
import { ArrowUpRight, Download, NotebookText, X } from 'lucide-react'
import type { Message } from './api.js'
import { meetingNotes, notesText, period, saveText, speaker, timestamp, transcript } from './conversation.js'

type Selection = { title: string; messages: Message[]; missing: boolean }
const changed = '삭제되거나 화면에서 사라진 글이 있습니다. 범위를 다시 선택해 주세요.'

export function ExportBar({ title, messages, missing, clear, close, summarize }: Selection & {
  clear: () => void; close: () => void; summarize: () => void
}) {
  const [bodyOnly, setBodyOnly] = useState(false)
  const count = messages.length
  return <section className="export-bar" aria-label="대화 저장 도구">
    <div className="export-line">
      <strong role="status">{count}건 선택</strong>
      {(count > 0 || missing) && <button className="text-button" onClick={clear}>모두 해제</button>}
      <span className="grow"/>
      <button className="icon" aria-label="선택 종료" title="선택 종료" onClick={close}><X size={18}/></button>
    </div>
    {missing ? <p className="error" role="alert">{changed}</p>
      : <p className="secondary">{count ? period(messages) : '글을 체크하거나 시작할 글의 ‘여기부터 끝까지’를 누르세요.'}</p>}
    <div className="export-line export-buttons">
      <label title="대화 TXT에서 이름과 시간 제외">
        <input type="checkbox" checked={bodyOnly} onChange={event => setBodyOnly(event.target.checked)}/>본문만
      </label>
      <button className="outline" disabled={!count || missing} onClick={summarize}><NotebookText size={15}/>회의록 요약</button>
      <button className="primary" disabled={!count || missing} onClick={() =>
        saveText(title, '대화', messages[0], transcript(title, messages, bodyOnly))}><Download size={15}/>대화 TXT</button>
    </div>
  </section>
}

export function Minutes({ title, messages, missing, jump }: Selection & { jump: (id: string) => void }) {
  const notes = useMemo(() => meetingNotes(messages), [messages])
  if (missing) return <p role="alert" className="error">{changed}</p>
  return <div className="minutes">
    <div className="minutes-info">
      <strong>{title} · 선택한 글 {messages.length}건</strong>
      <div className="secondary">{period(messages)}</div>
      <p>이 기기에서 핵심 문장을 자동 발췌했습니다. 발언을 누르면 원문으로 이동합니다.</p>
    </div>
    <div className="minutes-list">
      {notes.map(section => <section key={section.title}>
        <h3>{section.title}</h3>
        {section.items.map(({ message, text }, index) =>
          <button key={index} onClick={() => jump(message.id)} title="원문으로 이동">
            <span>{text}</span>
            <small>{speaker(message)} · {timestamp(message)} <ArrowUpRight size={13}/></small>
          </button>)}
      </section>)}
    </div>
    <div className="minutes-footer">
      <button className="primary" disabled={!messages.length} onClick={() =>
        saveText(title, '회의록', messages[0], notesText(title, messages, notes))}><Download size={16}/>회의록 TXT 저장</button>
    </div>
  </div>
}
