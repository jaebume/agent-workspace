import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Both the running app and the Windows release snapshot compute this, independently.
export function reviewSource(root: string) {
  const files: { path: string; body: string }[] = []
  let size = 0
  function collect(path: string) {
    const name = join(root, path)
    const stat = lstatSync(name)
    if (stat.isSymbolicLink()) throw Error('source_link')
    if (stat.isDirectory()) {
      for (const item of readdirSync(name).sort()) {
        if (!/^[a-zA-Z0-9][\w.-]*$/.test(item)) continue
        collect(path + '/' + item)
      }
    } else if (stat.isFile() && (/\.(?:tsx?|css|sql)$/.test(path) || path === 'package.json')) {
      if ((size += stat.size) > 600000) throw Error('review_too_large')
      files.push({ path, body: readFileSync(name,'utf8') })
    }
  }
  for (const dir of ['package.json','src','db/migrations']) collect(dir)
  const version: string = JSON.parse(files[0].body).version
  const sha256 = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  return { files, source: { version, sha256, count: files.length } }
}
