import { useMemo, useState } from 'react'
import { ArrowUpRight, Download, NotebookText, X } from 'lucide-react'
import type { Message } from './api.js'
import { meetingNotes, notesText, period, saveText, selectionChanged, speaker, timestamp, transcript } from './conversation.js'

type Selection = { title: string; messages: Message[]; missing: boolean; scope: string;
  verify: (use: (fresh: Message[]) => void) => void; verifying: boolean }
const changed = selectionChanged

export function ExportBar({ title, messages, missing, scope, clear, close, summarize, assign, verify, verifying }: Selection & {
  assign?:()=>void; clear: () => void; close: () => void; summarize: (fresh: Message[]) => void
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
      <label title="대화 TXT에서 글 번호, 작성자와 시간 제외">
        <input type="checkbox" checked={bodyOnly} onChange={event => setBodyOnly(event.target.checked)}/>본문만
      </label>
      {assign&&<button className="outline" disabled={!count||count>20||missing||verifying} onClick={assign}>담당 지정{count>20?' (20건까지)':''}</button>}
      <button className="outline" disabled={!count || missing || verifying} onClick={() => verify(summarize)}><NotebookText size={15}/>회의록 요약</button>
      <button className="primary" disabled={!count || missing || verifying} onClick={() => verify(fresh =>
        saveText(title, '대화', fresh[0], transcript(title, fresh, bodyOnly, scope)))}><Download size={15}/>{verifying ? '확인 중…' : '대화 TXT'}</button>
    </div>
  </section>
}

export function Minutes({ title, messages, missing, scope, jump, assign, verify, verifying }: Selection & { assign?:(m:Message)=>void; jump: (id: string) => void }) {
  const notes = useMemo(() => meetingNotes(messages), [messages])
  if (missing) return <p role="alert" className="error">{changed}</p>
  return <div className="minutes">
    <div className="minutes-info">
      <strong>{scope}</strong>
      <div className="secondary">{period(messages)}</div>
      <p>이 기기에서 자동 발췌한 검토용 요약입니다. 발언을 눌러 원문과 이후 정정 내용을 확인하세요.</p>
    </div>
    <div className="minutes-list">
      {notes.map(section => <section key={section.title}>
        <h3>{section.title}</h3>
        {section.items.map(({ message, text }, index) =>
          <div className="minute-entry" key={index}><button onClick={() => jump(message.id)} title="원문으로 이동">
            <span>{text}</span>
            <small>seq {message.roomSeq} · {speaker(message)} · {timestamp(message)} <ArrowUpRight size={13}/></small>
          </button>
          {assign&&<button className="assign-note" disabled={verifying} onClick={()=>assign(message)}>담당 지정</button>}</div>)}
      </section>)}
    </div>
    <div className="minutes-footer">
      <button className="primary" disabled={!messages.length || verifying} onClick={() => verify(fresh =>
        saveText(title, '회의록', fresh[0], notesText(title, fresh, meetingNotes(fresh), scope)))}><Download size={16}/>{verifying ? '확인 중…' : '회의록 TXT 저장'}</button>
    </div>
  </div>
}
