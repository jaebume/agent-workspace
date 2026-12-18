// Example participants. A separate, owner-issued memory credential is always required.
export const memoryAgents = ['analyst', 'writer', 'desktop', 'reader', 'notetaker']
export const memoryScope = 'agent:memory'
export const adminScope = 'agent:memory-admin'
export const coreMemoryNames = ['agents.md', 'context.md', 'memory.md'] as const
export const memoryLimits = { maxBytes: 65536, warnAtBytes: 16384, maxActiveDocs: 50 } as const

export function validName(name: string) {
  return !name.includes('..') && /^(?:[a-z0-9][a-z0-9._-]{0,63}\/){0,2}[a-z0-9][a-z0-9._-]{0,63}\.md$/.test(name)
}

const secretPatterns = [
  /(?:aw_|am_|sk-|ghp_|github_pat_|xox[abprs]-)[a-zA-Z0-9_-]{12,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/,
  /(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*\S/i,
  /\bBearer\s+[\w.-]{12,}/i,
]
export function secretLines(content: string) {
  const lines: number[] = []
  content.split(/\r\n?|\n/).forEach((line, i) => {
    if (lines.length < 20 && secretPatterns.some(pattern => pattern.test(line))) lines.push(i + 1)
  })
  return lines
}
