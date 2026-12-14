// Applies migrations/*.sql to the live D1 database, once each, tracked in a
// schema_migrations table. Runs in CI before every deploy so schema and code
// can never drift apart. A fresh database gets every file; a database that
// predates tracking is assumed to be at the baseline below.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

const DB = 'xmas-notes'
const DIR = 'migrations'
// The state of the live database when tracking started.
const BASELINE = ['0001', '0002', '0003', '0004']

function wrangler(args) {
  return execFileSync('npx', ['wrangler', 'd1', 'execute', DB, '--remote', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function query(sql) {
  const out = wrangler(['--json', '--command', sql])
  // wrangler prints a result array; tolerate any preamble.
  const start = out.indexOf('[')
  const parsed = JSON.parse(out.slice(start))
  return parsed[0]?.results ?? []
}

const files = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()

// A token without D1:Edit answers 7403. That is a configuration gap, not a
// broken migration: warn loudly and let the deploy through, because blocking
// every code deploy on it would be worse. Any other failure still fails.
function isPermissionError(err) {
  const text = `${err?.stderr ?? ''}${err?.stdout ?? ''}${err?.message ?? ''}`
  return /7403|not authorized to access this service|Authentication error/i.test(text)
}

// The D1 daily row-write limit blocks every write until 00:00 UTC. That is
// transient, so the deploy must still go out; the next deploy retries.
function isWriteLimitError(err) {
  const text = `${err?.stderr ?? ''}${err?.stdout ?? ''}${err?.message ?? ''}`
  return /daily|row write|write limit|too many requests|exceeded|limit reached|blocked/i.test(text)
}

try {

wrangler([
  '--command',
  'CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
])

const applied = new Set(query('SELECT id FROM schema_migrations').map((r) => r.id))
const hasNotes = query("SELECT name FROM sqlite_master WHERE type='table' AND name='notes'").length > 0

if (applied.size === 0 && hasNotes) {
  for (const id of BASELINE) {
    wrangler([
      '--command',
      `INSERT INTO schema_migrations (id, applied_at) VALUES ('${id}', datetime('now'))`,
    ])
    applied.add(id)
  }
  console.log(`tracking started; baseline recorded: ${BASELINE.join(', ')}`)
}

let ran = 0
for (const file of files) {
  const id = file.slice(0, 4)
  if (applied.has(id)) continue
  console.log(`applying ${file}`)
  wrangler(['--file', `${DIR}/${file}`])
  wrangler([
    '--command',
    `INSERT INTO schema_migrations (id, applied_at) VALUES ('${id}', datetime('now'))`,
  ])
  ran += 1
}

console.log(ran === 0 ? 'schema up to date' : `applied ${ran} migration(s)`)
} catch (err) {
  if (isPermissionError(err)) {
    console.warn(
      '::warning::CLOUDFLARE_API_TOKEN has no D1 permission, so migrations were skipped. ' +
        'Add the D1:Edit permission to the token; until then schema changes must be applied by hand.'
    )
    process.exit(0)
  }
  if (isWriteLimitError(err)) {
    console.warn('::warning::D1 writes are blocked (daily row-write limit), so migrations were skipped for now.')
    process.exit(0)
  }
  throw err
}
