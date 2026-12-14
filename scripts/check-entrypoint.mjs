// The worker is only useful if it still exports both handlers and both POST
// routes are wired. A refactor that drops one would deploy cleanly and then
// silently stop answering Slack.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const index = fs.readFileSync(`${root}/src/index.ts`, 'utf8')
const errors = []

const need = [
  ['a fetch handler', /fetch\s*[:(]/],
  ['a scheduled handler', /scheduled\s*[:(]/],
  ['the /slack/events route', /['"]\/slack\/events['"]/],
  ['the /slack/interactivity route', /['"]\/slack\/interactivity['"]/],
  ['the /slack/commands route', /['"]\/slack\/commands['"]/],
  ['request signature verification', /verifySlackSignature/],
]

for (const [label, re] of need) {
  if (!re.test(index)) errors.push(`src/index.ts no longer has ${label}`)
}

// Anything that must be loaded before a request is answered.
if (!/await\s+.*handle|await dispatch|import\('\.\//.test(index) && !/handleEvent|handleInteractivity/.test(index)) {
  errors.push('src/index.ts does not appear to call the event/interactivity handlers')
}

if (errors.length > 0) {
  console.error(`entrypoint check failed (${errors.length}):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log('entrypoint check ok: fetch + scheduled + both routes')
