export const permissions = ['read_only', 'artifact_write', 'external_gated'] as const
export const executors = ['agent', 'codex', 'claude', 'herdr'] as const
export type ReviewSource = {version:string; sha256:string; count:number}
export const reviewCriteria = 'P0·P1 후보와 파일·줄 번호, 확인 범위와 한계를 Markdown 파일로 제출'
export const desktopReadOnly=(id:string,executor?:string)=>id==='desktop' && executor==='claude'
export type Delegation = { executor?:typeof executors[number]; agentId:string; mode:'review'|'assist'; criteria:string; permission:'read_only'|'artifact_write' }
export type Handoff = {
  executor?:typeof executors[number]; jobId:string; taskId:string; agentId:string; mode:Delegation['mode']; permission:Delegation['permission']
  criteria:string; state:'waiting'|'approval'|'returned'|'stopped'; reason?:string
  answer?:{body:string; messageId:string; attachments:string[]; report?:WorkReport; untrusted:true}
}
export type Panel = {
  reviewers: Omit<Delegation,'mode'>[]
  minimum:number; fix:boolean
}
export type Submission = NonNullable<Handoff['answer']>
export type Round = {
  draft:Submission; members:Handoff[]; final?:Handoff; state:'collecting'|'summarizing'|'finished'|'stopped'
  completed:number; previous:string[]; reason?:string
}
export type Brief = {
  panel?:Panel
  synthesis?:{fix:boolean; draft:Submission; reviews:{agentId:string; criteria:string; answer:Submission}[]; missing:string[]}
  delegation?: Delegation
  parent?: {jobId:string; taskId:string; agentId:string; mode:Delegation['mode']}
  requires?: ('repo:workspace'|'exec:codex'|'test:isolated')[]
  followUp?: {parentTaskId:string; reportId:string; reportSha256:string; designs?:{id:string;sha256:string}[]; reviewedSource:ReviewSource}
  source?: ReviewSource
  sourceMessageId?: string
  referenceIds?: string[]
  priorityId?: string
  permission: typeof permissions[number]
  executor: typeof executors[number]
  target: string
  criteria: string
}
export type WorkReport = { verified: string; unverified: string; commitSha?: string; resultUrl?: string }
export type Decision = { accepted: boolean; note: string; at: string; resultHash: string }
export type WorkRecord = { work?: Brief; externalRunId?: string; decision?: Decision; handoff?:Handoff; round?:Round }
export const permissionNames = { read_only: '검토·답변', artifact_write: '파일 제작', external_gated: '외부 작업 초안' }
export const needsFile = (s:string) => /(?:파일|첨부물|보고서|결과물|\.md|pdf|xlsx|png)\s*(?:을|를|로|으로)?\s*(?:제출|첨부|업로드|올려|생성|제작|반환)|(?:첨부|제출)\s*파일/i.test(s.replace(/(?:파일|첨부)\s*(?:없이|금지|불필요|제외|하지|안 함)/g,''))
export function blockedReply(s: string) {
  const [first, second] = s.trimStart().split(/\r?\n/, 2)
  const line = (first.trim() === '## 결과물' ? second ?? '' : first).trim()
    .replace(/^#{1,6}[ \t]+/, '').replace(/\*\*|__/g, '').trim()
  return /^(?:(?:리뷰 상태|작업 상태|리뷰|검토|작업|실행|분석|결과|상태)(?:[ \t]*[:：-][ \t]*|[ \t]+))?(?:차단됨|진행 불가|실행 불가|보류|자료 부족|입력 부족|검토 불가|리뷰 불가)(?:[.]|[ \t]*[—–:：-][ \t]*\S.*)?$/.test(line)
}
export const executorNames = { agent: '비서 직접 실행', codex: 'Codex', claude: 'Claude', herdr: 'Herdr' }
export const scopeNotes = {
  read_only: '자료를 검토하고 글로 답합니다. 파일을 추가할 수 없습니다.',
  artifact_write: '결과 파일을 하나 이상 제작해 최종 답변에 첨부합니다.',
  external_gated: '발송·게시 등은 실행하지 않고 초안만 제출해 소유자의 판단을 기다립니다.',
}
