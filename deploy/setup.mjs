import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = 'local-secrets'
const credentialFiles = ['db.env', 'app.env', 'migrate.env', 'backup.env', 'owner.password']
const enrollment = join(directory, 'owner-enrollment.json')
const pathFor = name => join(directory, name)
const hex = () => randomBytes(32).toString('hex')
const password = () => 'Aw9!' + hex()
const [command, login = 'owner', displayName = 'Workspace Owner'] = process.argv.slice(2)

if (command === 'secrets') {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const existing = credentialFiles.filter(name => existsSync(pathFor(name)))
  if (existing.length === credentialFiles.length) {
    console.log('Workspace credentials already exist in local-secrets/.')
  } else if (existing.length) {
    throw Error('Incomplete credential set in local-secrets/. Restore it as a group before continuing.')
  } else {
    const migrate = password()
    const app = password()
    const backup = password()
    const files = {
      'db.env': 'MARIADB_ROOT_HOST=localhost\nMARIADB_ROOT_PASSWORD=' + password() +
        '\nAW_DB_MIGRATE_PASSWORD=' + migrate + '\nAW_DB_APP_PASSWORD=' + app + '\nAW_DB_BACKUP_PASSWORD=' + backup + '\n',
      'app.env': 'DB_USER=aw_app\nDB_PASSWORD=' + app + '\nAW_SECRET=' + hex() + '\n',
      'migrate.env': 'DB_USER=aw_migrate\nDB_PASSWORD=' + migrate + '\n',
      'backup.env': 'DB_USER=aw_backup\nDB_PASSWORD=' + backup + '\n',
      'owner.password': password() + '\n',
    }
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(pathFor(name), value, { flag: 'wx', mode: 0o600 })
    }
    console.log('Generated workspace credentials in local-secrets/.')
  }
} else if (command === 'bootstrap') {
  const ownerPassword = readFileSync(pathFor('owner.password'))
  const output = openSync(enrollment, 'wx', 0o600)
  let succeeded = false
  try {
    const result = spawnSync('docker', ['compose', 'exec', '-T', 'app', 'sh', '-euc', [
      'umask 077',
      'private=$(mktemp -d)',
      'trap \'rm -f "$private/password" "$private/enrollment.json"; rmdir "$private"\' EXIT',
      'cat >"$private/password"',
      'node --import tsx src/api/cli.ts bootstrap "$1" "$2" "$private/password" "$private/enrollment.json" >&2',
      'cat "$private/enrollment.json"',
    ].join('\n'), 'bootstrap', login, displayName], { input: ownerPassword, stdio: ['pipe', output, 'inherit'] })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error('Workspace owner setup failed')
    succeeded = true
  } finally {
    closeSync(output)
    if (!succeeded && !readFileSync(enrollment).length) unlinkSync(enrollment)
  }
  console.log('Owner enrollment saved in ' + enrollment + '.')
} else {
  throw Error('Use: node deploy/setup.mjs secrets | bootstrap [login] [display-name]')
}
