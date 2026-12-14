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
    const workspace = { cursor: '0', rooms: [room, other], agents: [], projects: [{ id: 'p1', name: '프로젝트' }] }
    await page.addInitScript(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.stream = this }
        close() {}
      }
    })
    const refresh = () => page.evaluate(() => window.stream.onmessage({
      lastEventId: '1', data: JSON.stringify({ roomId: 'r1', type: 'message.created' }),
    }))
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
      if (path.endsWith('/messages')) {
        const before = url.searchParams.get('before')
        const posts = path.includes('/r2/') ? [row(40)] : before ? rows.slice(0, Number(before) - 1) : rows
        return route.fulfill({ json: { messages: posts.slice(-100), before: posts.length > 100 ? posts.at(-100).roomSeq : null,
          agents: [], tasks: [], files: [], jobs: [] } })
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
    const draft = page.getByRole('textbox', { name: '메시지', exact: true })
    await draft.fill('아직 올리지 않은 초안')
    await button('대화 저장').click()
    assert.ok(await button('대화 TXT').isDisabled())
    await button('이전 메시지 불러오기').click()
    await article(2).getByText('여기부터 끝까지').click()
    await page.getByText('100건 선택').waitFor()
    await article(3).getByRole('checkbox').uncheck()
    const raw = await download('대화 TXT')
    assert.ok(raw.startsWith('기획 회의 · 대화 99건'))
    assert.doesNotMatch(raw, /의견 (1|3|7)번|초안/)
    assert.ok(raw.endsWith(rows.at(-1).body))
    await button('모두 해제').click()
    for (const n of [11, 10, 9]) await article(n).getByRole('checkbox').check()
    await page.getByLabel('본문만').check()
    await page.setViewportSize({ width: 390, height: 844 })
    rows.push(row(104))
    await refresh()
    await article(104).waitFor()
    assert.equal(await download('대화 TXT'), rows.slice(8, 11).map(m => m.body).join('\n\n'))
    await button('회의록 요약').click()
    const notes = await download('회의록 TXT 저장')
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
    assert.deepEqual(errors, [])
  })
