import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createReader } from './reader.js'

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: 'string' }, room: { type: 'string' }, root: { type: 'string' },
    alias: { type: 'string' }, file: { type: 'string', multiple: true },
  } })
  const { url, room, root, alias, file } = values
  if (!url || !room || !root || !alias || !file) throw Error('arguments')
  const reader = createReader({ url, room, root, alias, file })
  const stop = new AbortController()
  process.once('SIGINT', () => stop.abort())
  process.once('SIGTERM', () => stop.abort())
  console.log(JSON.stringify(reader.registration))
  while (!stop.signal.aborted) {
    try {
      if (!await reader.poll(stop.signal)) break
    } catch {
      if (!stop.signal.aborted) console.error('작업실 연결을 다시 확인합니다.')
    }
    await delay(5000, undefined, { signal: stop.signal }).catch(() => {})
  }
}

void main().catch(() => {
  console.error('실행 인수와 폴더, 파일의 경로·형식·권한을 확인하세요.')
  process.exitCode = 1
})
