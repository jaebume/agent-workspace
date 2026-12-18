import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { chromium } from 'playwright'

const room = { id: 'r1', projectId: 'p1', title: '기획 회의' }
const other = { ...room, id: 'r2', title: '다른 회의' }
const row = i => ({
  id: 'm' + i, roomSeq: String(i), createdAt: '2026-01-01T16:01:00Z', senderType: 'agent',
  senderId: 'member', senderName: '발표자', body: '의견 ' + i + '번', attachments: [], reactions: [],
})

test('Export real TXT downloads across history, selection, incoming posts and room switches',
  { skip: process.env.AW_TEST_BROWSER !== '1', timeout: 45000 }, async t => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(6500)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const rows = Array.from({ length: 103 }, (_, i) => row(i + 1))
    rows[6].deletedAt = rows[6].createdAt
    rows[7].body = ''
    rows[8].body = '첫 일정을 금요일로 확정했습니다.'
    rows[9].body = '내일까지 자료를 준비하겠습니다.'
    rows[10].body = '비용은 얼마인가요?'
    rows[102].body = '마지막 글 🍀\n다음 줄'
    const agents = [{ id: 'member', name: '발표자' }, { id: 'reviewer', name: '검토자' }]
      .map(agent => ({ ...agent, enabled: 1, canPost: 1, mode: 'scheduled' }))
    const workspace = { cursor: '0', rooms: [room, other], agents, projects: [{ id: 'p1', name: '프로젝트' }] }
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.stream = this }
        close() {}
      }
    })
    const refresh = () => page.evaluate(() => window.stream.onmessage({
      lastEventId: '1', data: JSON.stringify({ roomId: 'r1', type: 'message.created' }),
    }))
    const sample = {name:'최근.md',version:1,artifactId:'doc',artifactVersionId:'current',sizeBytes:600,sha256:'c'.repeat(64)}
    let reads = 0
    await page.route('**/*', route => {
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname
      if (request.method() !== 'GET' || url.hostname !== 'workspace.test') {
        errors.push('unexpected outbound request')
        return route.abort()
      }
      if (path === '/api/v1/auth/bootstrap') return route.fulfill({ json: { user: { id: 'owner', displayName: '사용자' } } })
      if (path === '/api/v1/workspace') return route.fulfill({ json: workspace })
      const single = path.match(/^\/api\/v1\/rooms\/r1\/messages\/(m[0-9]+)$/)
      if (single) {
        const message=rows.find(m=>m.id===single[1])
        return route.fulfill(message?{json:message}:{status:404})
      }
      if (path === '/api/v1/rooms/r1/files' && url.searchParams.get('start')==='old') {
        reads++
        return route.fulfill({json:{files:[{...sample,artifactId:'past',artifactVersionId:'old',name:'이전.md'}],fileNext:null}})
      }
      if (path.endsWith('/messages')) {
        const before = url.searchParams.get('before')
        const posts = path.includes('/r2/') ? [row(40)] : before ? rows.slice(0, Number(before) - 1) : rows
        return route.fulfill({ json: { messages: posts.slice(-100), before: posts.length > 100 ? posts.at(-100).roomSeq : null,
          agents, tasks: [], files: [sample],fileNext:'old', jobs: [] } })
      }
      if (path === '/' || path.startsWith('/assets/')) return route.fulfill({ path: 'dist/web' + (path === '/' ? '/index.html' : path) })
      return route.fulfill({ status: 204 })
    })
    const button = name => page.getByRole('button', { name, exact: true })
    const article = i => page.locator('#chat-message-m' + i)
    const download = async name => {
      const [file] = await Promise.all([page.waitForEvent('download'), button(name).click()])
      assert.ok(file.suggestedFilename().endsWith('.txt'))
      const content = await readFile(await file.path(), 'utf8')
      assert.equal(content.charCodeAt(0), 0xfeff)
      return content.slice(1)
    }
    await page.goto('https://workspace.test/')
    await page.setViewportSize({ width: 390, height: 844 })
    await article(103).getByRole('button', { name: '메시지에 답글' }).click()
    const recipient = page.getByText('자동 호출 @member', { exact: true })
    await recipient.waitFor()
    await button('호출').click()
    await page.locator('.mention-popover button').filter({ hasText: '검토자' }).click()
    await button('호출 목록 닫기').click()
    await recipient.waitFor()
    await page.getByLabel('선택한 비서만 호출').check()
    assert.equal(await recipient.count(), 0)
    await page.getByLabel('선택한 비서만 호출').uncheck()
    await recipient.waitFor()
    await page.locator('.selection').filter({ hasText: '검토자' }).click()
    await page.getByLabel('호출 없이 답글').check()
    assert.equal(await recipient.count(), 0)
    await button('답글 취소').click()
    await page.setViewportSize({ width: 1440, height: 900 })
    const draft = page.getByRole('textbox', { name: '메시지', exact: true })
    await draft.fill('아직 올리지 않은 초안')
    await button('대화 저장').click()
    assert.ok(await button('대화 TXT').isDisabled())
    await button('이전 메시지 불러오기').click()
    await article(2).getByText('여기부터 끝까지').click()
    await page.getByText('100건 선택').waitFor()
    assert.match(await download('대화 TXT'), /검토 범위  #기획 회의 2~103번 · 구간 선택 · 본문 100건 중 100건/)
    await article(3).getByRole('checkbox').uncheck()
    const raw = await download('대화 TXT')
    assert.match(raw, /검토 범위  #기획 회의 2~103번 · 선택 발췌 · 본문 100건 중 99건/)
    assert.match(raw, /^검토용 대화 기록입니다\..*운영 승인이 아닙니다\.\n\n기획 회의 · 대화 99건/)
    assert.match(raw, /\[seq 2\].*\[비서\] 발표자 @member\n의견 2번/)
    assert.doesNotMatch(raw, /\[seq (1|3|7)\]/)
    assert.doesNotMatch(raw, /의견 (1|3|7)번|초안/)
    assert.ok(raw.endsWith(rows.at(-1).body))
    await button('모두 해제').click()
    for (const n of [11, 10, 9]) await article(n).getByRole('checkbox').check()
    await page.getByLabel('본문만').check()
    await page.setViewportSize({ width: 390, height: 844 })
    rows.push(row(104))
    await refresh()
    await article(104).waitFor()
    rows[8].body='첫 일정을 금요일로 변경하여 확정했습니다.'
    assert.equal(await download('대화 TXT'), rows.slice(8, 11).map(m => m.body).join('\n\n'))
    await button('회의록 요약').click()
    const notes = await download('회의록 TXT 저장')
    assert.match(notes, /검토 범위  #기획 회의 9~11번 · 선택 발췌 · 본문 3건 중 3건/)
    assert.ok(notes.startsWith(raw.split('\n')[0] + '\n\n'))
    assert.deepEqual(notes.match(/seq \d+/g), ['seq 9', 'seq 10', 'seq 11'])
    assert.match(await page.locator('.minutes-list button').first().innerText(), /seq 9 · 발표자/)
    assert.match(notes, /결정 관련 발언.*일정을 금요일.*후속 작업.*자료를 준비.*질문과 쟁점.*비용은/s)
    assert.doesNotMatch(notes, /의견 104번|초안/)
    await page.locator('.minutes-list button').first().click()
    await page.locator('#chat-message-m9:focus').waitFor()
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 })
      assert.ok(await page.evaluate(() => ['.tabs', '.export-bar', '.content'].every(selector => {
        const node = document.querySelector(selector)
        return node.scrollWidth <= node.clientWidth
      })), 'no overflow at ' + width)
    }
    await button('선택 종료').click()
    assert.equal(await draft.inputValue(), '아직 올리지 않은 초안')
    await article(10).getByRole('button', { name: '이 글 선택' }).click()
    rows[9].deletedAt = rows[9].createdAt
    await refresh()
    await page.getByText(/삭제되거나 화면에서 사라진/).waitFor()
    assert.ok(await button('대화 TXT').isDisabled())
    await button('다른 회의').click()
    await page.locator('.export-bar').waitFor({ state: 'detached' })
    agents[0].source={version:'0.3.27',sha256:'1'.repeat(64),count:48}
    agents[0].executors=['codex']
    agents[0].capabilities=['test:isolated']
    agents.push(...['분석가','작성자','데스크톱 비서'].map((name,i)=>({...agents[1],id:i===2?'desktop':'extra'+i,name,executors:i===2?['claude']:[]})))
    await page.goto('https://workspace.test/?room=r1')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.tabs button').filter({hasText:'작업'}).first().click()
    await button('새 작업').click()
    const editor=page.getByRole('dialog')
    await editor.locator('select[name=assignee]').selectOption('member')
    const focus=editor.getByLabel('작업 대상'), goal=editor.getByLabel('완료 기준')
    assert.equal(reads,0)
    await editor.locator('.work-inputs summary').click()
    assert.equal(await editor.getByRole('checkbox',{name:/이전.md/}).count(),0)
    await button('더보기').click()
    const old=editor.getByRole('checkbox',{name:/이전.md/})
    await old.check()
    await button('최근만 보기').click()
    assert.ok(await old.isChecked())
    await editor.getByLabel('작업 이름').fill('코드 검토')
    await focus.fill('대화 내보내기')
    await goal.fill('기존 완료 기준 보존')
    await editor.getByLabel('실행 방식').selectOption('codex')
    assert.equal(await goal.inputValue(),'기존 완료 기준 보존')
    assert.equal(await focus.inputValue(),'대화 내보내기')
    await goal.clear()
    await goal.focus()
    await page.keyboard.insertText('모바일 한글 입력')
    assert.equal(await goal.inputValue(),'모바일 한글 입력')
    await focus.fill('대화 기록 동기화')
    await goal.fill('누락된 편집과 삭제 사례 검토')
    await editor.getByLabel('실행 방식').selectOption('agent')
    await editor.getByLabel('실행 방식').selectOption('codex')
    assert.equal(await focus.inputValue(),'대화 기록 동기화')
    assert.equal(await goal.inputValue(),'누락된 편집과 삭제 사례 검토')
    assert.ok(await editor.getByRole('button',{name:'검토·답변'}).isDisabled())
    assert.ok(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth))
    await page.screenshot({path:'test-results/editable-review.png'})
    await button('전체 선택').click()
    assert.equal(await editor.locator('.panel-peers input:checked').count(),4)
    await button('선택 해제').click()
    assert.equal(await editor.locator('.panel-peers input:checked').count(),0)
    await button('전체 선택').click()
    const desktopRoute=editor.getByLabel(/데스크톱 비서 · 검토 실행기/)
    assert.equal(await desktopRoute.inputValue(),'agent')
    await desktopRoute.selectOption('claude')
    assert.equal(await editor.getByRole('checkbox',{name:/데스크톱 비서도 Markdown/}).count(),0)
    await desktopRoute.evaluate(el=>el.scrollIntoView())
    await page.screenshot({path:'test-results/desktop-routing.png'})
    await editor.getByLabel('공통 검토 지시').fill('공통 확인')
    await editor.getByLabel(/작성자 · 개별/).fill('화면 대조')
    await editor.getByLabel('종합 시작 조건').selectOption('3')
    await editor.getByLabel(/종합 후 P1/).check()
    await editor.getByText('협업 비서 · 4명').evaluate(el=>el.scrollIntoView())
    assert.ok(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth))
    await page.screenshot({path:'test-results/panel-mobile.png'})
    let sent
    await page.route('**/api/v1/rooms/r1/tasks',route=>{
      const payload=route.request().postDataJSON()
      sent=payload.work
      sent.attachments=payload.attachments
      return route.fulfill({status:201,json:{id:'test',jobId:'job'}})
    })
    await button('작업 요청').click()
    await editor.waitFor({state:'detached'})
    assert.equal(sent.criteria,'누락된 편집과 삭제 사례 검토')
    assert.equal(sent.target,'대화 기록 동기화')
    assert.equal(sent.sourceSha,agents[0].source.sha256)
    assert.deepEqual(sent.attachments,[])
    assert.equal(sent.panel.minimum,3)
    assert.equal(sent.panel.fix,true)
    assert.equal(sent.panel.reviewers.length,4)
    assert.equal(sent.panel.reviewers[3].executor,'claude')
    assert.equal(sent.panel.reviewers[3].permission,'read_only')
    assert.equal(sent.panel.reviewers[2].criteria,'공통 확인\n화면 대조')
    await page.locator('.tabs button').filter({hasText:'파일'}).first().click()
    await page.getByText('최근.md',{exact:true}).waitFor()
    assert.equal(await page.getByText('이전.md',{exact:true}).count(),0)
    await button('더보기').click()
    await page.getByText('이전.md',{exact:true}).waitFor()
    await button('최근만 보기').click()
    await page.getByText('이전.md',{exact:true}).waitFor({state:'detached'})
    assert.equal(reads,2)
    await page.locator('.tabs button').filter({hasText:'채팅'}).first().click()
    await article(104).waitFor()
    await page.locator('.content').evaluate(node=>node.scrollTop=0)
    const last=button('맨 끝 글로')
    await last.waitFor()
    await page.screenshot({path:'test-results/jump-latest.png'})
    await last.click()
    await last.waitFor({state:'hidden'})
    assert.ok(await page.locator('.content').evaluate(node=>node.scrollHeight-node.clientHeight-node.scrollTop<2))
    await page.locator('.tabs button').filter({hasText:'작업'}).first().click()
    await button('새 작업').click()
    await editor.locator('select[name=assignee]').selectOption('desktop')
    await editor.getByLabel('실행 방식').selectOption('claude')
    assert.ok(await editor.getByRole('button',{name:'파일 제작'}).isDisabled())
    assert.equal(await editor.getByRole('button',{name:'검토·답변'}).getAttribute('aria-pressed'),'true')
    workspace.serverVersion='0.0.0'
    await page.goto('https://workspace.test/?room=r1')
    await button('새로고침').waitFor()
    assert.deepEqual(errors, [])
  })
