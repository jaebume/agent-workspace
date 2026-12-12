import { safeStart } from '../client.js'

safeStart({
  type: 'mock',
  async probe() { return { name: 'mock', version: '0.3.3' } },
  async invoke(context) {
    return { reply: 'mock 검증 응답. 참조 파일 ' + context.inputFiles.length + '개가 전달됐습니다.',
      files: [{ filename: 'mock-result.txt', mime: 'text/plain', bytes: Buffer.from('Agent Bridge mock result\n') }] }
  },
})
