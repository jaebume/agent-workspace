type Candidate = { id: string; displayName: string }

const fenceMarker = /^ {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/
const nickname = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u
const broadcast = /^(?:all|everyone|here)$/i
const boundary = /^(?:$|\s|[,!?，。！？；、]|[.:;)](?:$|\s))/u
const address = /(?:^|[\s,;:!?（(，；：！？、])@/gu

function plainProse(body: string) {
  const lines = body.replace(/<!--[\s\S]*?(?:-->|$)|<(pre|code|blockquote|q)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .split(/\r\n?|\n/)
  let fence = ''
  let quote = false
  const prose = lines.map(line => {
    const marker = line.match(fenceMarker)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = ''
      return ''
    }
    if (!line.trim()) quote = false
    if (/^ {0,3}>/.test(line)) quote = true
    if (quote || /^(?: {4}| {0,3}\t)/.test(line)) return ''
    if (!marker) return line
    fence = marker[1]
    return ''
  }).join('\n')

  // Consume whole literal spans before looking for a direct address inside ordinary prose.
  return prose
    .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ')
    .replace(/"[^"]*"|(?<![\p{L}\p{N}])'[^']*'|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|«[^»]*»/gu, ' ')
    .replace(/!?\[[^[\]\n]*\]\([^()\n]*\)|<[^<>\n]*>/gu, ' ')
    .replace(/(?:\b[A-Za-z][A-Za-z0-9+.-]*:\/\/|\b(?:mailto:|www\.))[^\s<>]+/gi, ' ')
}

export function bodyAddresses(body: string): string[] {
  if (body.length > 16000 || !body.includes('@')) return []
  const text = plainProse(body.normalize('NFC'))
  // Display names are at most 100 UTF-16 units. Keep the following boundary too.
  return Array.from(text.matchAll(address), match => {
    const start = match.index + match[0].length
    return text.slice(start, start + 103)
  })
}

export function bodyMentionId(addresses: readonly string[], candidates: readonly Candidate[]) {
  const matches = new Set<string>()
  for (const { id, displayName } of candidates) {
    const names = [id, displayName.normalize('NFC')].filter(name => nickname.test(name) && !broadcast.test(name))
    if (addresses.some(text => names.some(name => text.startsWith(name) && boundary.test(text.slice(name.length))))) {
      matches.add(id)
      if (matches.size > 1) return
    }
  }
  return matches.values().next().value
}
