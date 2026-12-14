import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bodyAddresses, bodyMentionId } from '../src/shared/body-mentions.js'

const members = [{ id: 'helper', displayName: '도우미' }, { id: 'qa-guide', displayName: '검증 비서' }]
const mention = (body: string) => bodyMentionId(bodyAddresses(body), members)

test('Plain body resolves one exact nickname or stable ID, including mid-sentence aliases', () => {
  for (const body of ['@도우미 질문입니다.', '- 정리했습니다. @도우미 어느 수준이 좋을까요?',
    '먼저, @helper. 이어서 @도우미 부탁해요.', '@도우미,질문입니다.']) assert.equal(mention(body), 'helper', body)
  assert.equal(mention('@검증 비서 질문입니다.'), 'qa-guide')
  assert.equal(mention('@' + '도우미'.normalize('NFD') + ' 질문입니다.'), 'helper')
})

test('Do not turn code, quotations, URLs or email addresses into inbox calls', () => {
  for (const body of [
    '`@도우미`입니다.', '``명령 ` @도우미 실행``', '```text\n@도우미 내용\n```', '~~~~\n@helper\n~~~~',
    '- ```text\n  @도우미 예시\n  ```', '    @도우미 코드', '> @도우미 인용', '> 인용\n@도우미 인용 이어짐',
    '"@도우미 질문"을 인용', '"한 줄\n@도우미 두 줄\n마지막 줄"',
    "'@도우미 질문'을 인용", '“인용\n@도우미…”', '「@도우미 인용」', '<blockquote>\n@도우미\n</blockquote>',
    '<!--\n@도우미\n-->', 'https://example.test/a?who:@helper', 'mailto:@helper', 'hello@helper',
    '[@도우미 링크](https://example.test)', 'example.test/@helper', '\\@도우미',
  ]) assert.equal(mention(body), undefined, body)
  assert.equal(mention('> @도우미 인용\n\n@helper 실제 질문'), 'helper')
})

test('No partial matches, lookalikes, broadcasts or multi-target inference', () => {
  for (const body of ['@도우미님 질문', '@helper-bot', '@helper.example', '@helper@example.test', '@Helper',
    '@helper:foo', '@helper\u200b', '@helper @qa-guide', '@도우미, @검증 비서']) assert.equal(mention(body), undefined, body)
  assert.equal(bodyMentionId(bodyAddresses('@도우미 질문'), [...members, { id: 'other', displayName: '도우미' }]), undefined)
  assert.equal(bodyMentionId(bodyAddresses('@everyone'), [{ id: 'everyone', displayName: 'Everyone' }]), undefined)
})
