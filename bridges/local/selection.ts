import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'

type Reason = 'changed' | 'unsafe' | 'unavailable'
type Result = { status: 'ok'; files: number; bytes: number; lines: number; conflicts: number; todoLines: number; sha256: string }
  | { status: 'blocked'; reason: Reason }
class Blocked extends Error {
  constructor(readonly reason: Reason) { super(reason) }
}
function requireSafe(valid: boolean): asserts valid {
  if (!valid) throw new Blocked('unsafe')
}
function unchanged(valid: boolean) {
  if (!valid) throw new Blocked('changed')
}

const windows = process.platform === 'win32'
const unit = 1024 * 1024
const source = /\.(?:md|txt|[cm]?[jt]sx?|css|html?|py|go|rs|java|cs|[ch](?:pp)?|sql|kt|swift|vue|svelte)$/i
const privateName = /(?:secret|credential|password|passwd|private[._-]?key|api[._-]?key|token|id_rsa|\.env\b|(?:^|[._-])(?:env|config|settings|cookies?)(?:[._-]|$))/i
const privateText = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:aw_[\w-]{20,}|sk-[\w-]{20,}|gh[pousr]_[\w-]{20,})|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*["'][^"'\r\n]+["']/i
const badPart = /^(?:\.|(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))|[<>:"|?*\x00-\x1f]|[. ]$/i

function paths(root: string, files: string[]) {
  requireSafe(isAbsolute(root) && !/^[\\/]{2}/.test(root) && (!windows || /^[a-z]:[\\/]/i.test(root)))
  requireSafe(!root.split(/[\\/]/).includes('..') && files.length > 0 && files.length <= 32)
  const base = resolve(root)
  const volume = parse(base).root
  requireSafe(base !== volume && base.slice(volume.length).split(sep).every(p => !badPart.test(p)))
  const selected = files.map(file => {
    const parts = file.split(/[\\/]/)
    requireSafe(parts.every(p => !!p && !badPart.test(p) && !privateName.test(p)) && source.test(file))
    return join(base, ...parts)
  })
  requireSafe(new Set(selected.map(p => p.toLowerCase())).size === files.length)
  return { base, selected }
}

function identity(stats: BigIntStats) {
  requireSafe(stats.ino !== 0n)
  return [stats.dev, stats.ino, stats.birthtimeNs].join('/')
}
function stamp(stats: BigIntStats) {
  return [identity(stats), stats.size, stats.mtimeNs, stats.ctimeNs].join('/')
}
function fileStamp(stats: BigIntStats) {
  requireSafe(stats.isFile() && stats.nlink === 1n && stats.size <= BigInt(unit))
  return stamp(stats)
}
function inspect(path: string) {
  const stats = lstatSync(path, { bigint: true })
  requireSafe(!stats.isSymbolicLink() && realpathSync.native(path) === path)
  return stats
}

// Check only metadata in a repository rooted here. Never follow a .git pointer,
// inspect files in a parent checkout or invoke a user-installed Git command.
function gitState(base: string) {
  const dir = join(base, '.git')
  const metadata = (path: string, directory: boolean) => {
    try {
      const item = inspect(path)
      requireSafe(directory ? item.isDirectory() : item.isFile() && item.nlink === 1n)
      return stamp(item)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }
  }
  const git = metadata(dir, true)
  if (!git) return ''
  if (metadata(join(dir, 'index.lock'), false) || metadata(join(dir, 'HEAD.lock'), false)) throw new Blocked('changed')
  const logs = metadata(join(dir, 'logs'), true)
  return [git, metadata(join(dir, 'HEAD'), false), metadata(join(dir, 'index'), false),
    logs, logs && metadata(join(dir, 'logs', 'HEAD'), false)].join('|')
}

function snapshot(base: string, selected: string[]) {
  const dirs = new Map<string, string>()
  let total = 0
  const files = selected.map(path => {
    let parent = parse(path).root
    for (const part of path.slice(parent.length).split(sep).slice(0, -1)) {
      parent = join(parent, part)
      if (!dirs.has(parent)) {
        const stats = inspect(parent)
        requireSafe(stats.isDirectory())
        dirs.set(parent, identity(stats))
      }
    }
    const info = inspect(path)
    const version = fileStamp(info)
    total += Number(info.size)
    requireSafe(total <= 4 * unit)
    return { version, size: Number(info.size) }
  })
  return { files, fingerprint: JSON.stringify([[...dirs.values()], files, gitState(base)]) }
}

function scan(base: string, selected: string[], expected?: string) {
  const { files, fingerprint } = snapshot(base, selected)
  if (expected !== undefined) unchanged(fingerprint === expected)
  const hash = createHash('sha256')
  let bytes = 0, lines = 0, conflicts = 0, todoLines = 0
  for (const [i, path] of selected.entries()) {
    const { version, size } = files[i]
    // Bind the read to the pre-checked file identity, including on Windows
    // where O_NOFOLLOW is not available. Don't use an unbounded readFile().
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      unchanged(fileStamp(fstatSync(fd, { bigint: true })) === version)
      const data = Buffer.alloc(size)
      let read = 0
      while (read < size) {
        const count = readSync(fd, data, read, size - read, null)
        unchanged(count > 0)
        read += count
      }
      unchanged(fileStamp(fstatSync(fd, { bigint: true })) === version)
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) }
      catch { throw new Blocked('unsafe') }
      requireSafe(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && !privateText.test(text))
      bytes += size
      const list = text.split(/\r\n?|\n/)
      if (list.at(-1) === '') list.pop()
      lines += list.length
      for (const line of list) {
        if (/^(?:<{7,}|={7,}|>{7,}|\|{7,})(?:\s|$)/.test(line)) conflicts++
        if (/\b(?:TODO|FIXME)\b/i.test(line)) todoLines++
      }
      hash.update(String(size) + ':').update(data)
    } finally { closeSync(fd) }
  }
  unchanged(snapshot(base, selected).fingerprint === fingerprint)
  return { fingerprint, result: { status: 'ok' as const, files: files.length, bytes, lines, conflicts, todoLines, sha256: hash.digest('hex') } }
}

// The server never selects filenames and cannot reset this baseline.
export function prepareSelection(root: string, files: string[]): () => Result {
  const { base, selected } = paths(root, files)
  const baseline = scan(base, selected)
  return () => {
    try {
      const { result } = scan(base, selected, baseline.fingerprint)
      unchanged(result.sha256 === baseline.result.sha256)
      return result
    } catch (error) {
      return { status: 'blocked', reason: error instanceof Blocked ? error.reason : 'unavailable' }
    }
  }
}
