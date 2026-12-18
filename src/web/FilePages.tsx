import { useEffect, useState } from 'react'
import { api } from './api.js'
import type { FilePage } from './api.js'

export function fileTime(iso?: string) {
  if (!iso) return ''
  const date = new Date(iso)
  return ' · ' + (date.getMonth()+1) + '/' + date.getDate() + ' ' +
    String(date.getHours()).padStart(2,'0') + ':' + String(date.getMinutes()).padStart(2,'0')
}

export function useFilePages(roomId: string, first?: FilePage) {
  // A changed boundary invalidates old pages, but the editor keeps its selections.
  const key = roomId + '/' + (first?.fileNext ?? '')
  const [extra,setExtra] = useState<FilePage & {key:string}>()
  const [request,setRequest] = useState<AbortController>()
  const [error,setError] = useState(false)
  const page = extra?.key === key ? extra : undefined
  const next = page ? page.fileNext : first?.fileNext
  useEffect(() => {
    setExtra(undefined)
    setError(false)
    setRequest(current => { current?.abort(); return undefined })
  }, [key])
  useEffect(() => () => request?.abort(), [request])
  async function more() {
    if (!next || request) return
    const controller = new AbortController()
    setRequest(controller)
    setError(false)
    try {
      const result = await api<FilePage>('/rooms/' + roomId + '/files?start=' + next, {signal:controller.signal})
      if (!controller.signal.aborted) setExtra({key, files:[...(page?.files ?? []), ...result.files],fileNext:result.fileNext})
    } catch {
      if (!controller.signal.aborted) setError(true)
    } finally {
      setRequest(current => current === controller ? undefined : current)
    }
  }
  const controls = <footer className="file-pages">
    {error && <span role="alert">파일을 불러오지 못했습니다.</span>}
    {next && <button type="button" disabled={!!request} onClick={more}>{request ? '불러오는 중…' : '더보기'}</button>}
    {page && <button type="button" disabled={!!request} onClick={() => { setExtra(undefined); setError(false) }}>최근만 보기</button>}
  </footer>
  return { files: [...(first?.files ?? []), ...(page?.files ?? [])], controls, expanded: !!page }
}
