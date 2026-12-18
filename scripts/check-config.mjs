// Checks the deploy configuration cannot silently lose the bot's setup:
// wrangler.toml must keep the D1 binding, the vars, the cron and the entry
// point, and the Slack manifest must keep the scopes the code relies on.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const errors = []

const wrangler = fs.readFileSync(`${root}/wrangler.toml`, 'utf8')

const must = (label, pattern) => {
  if (!pattern.test(wrangler)) errors.push(`wrangler.toml is missing ${label}`)
}

must('name = "xmas-notes"', /^name\s*=\s*"xmas-notes"/m)
must('main = "src/index.ts"', /^main\s*=\s*"src\/index\.ts"/m)
must('a compatibility_date', /^compatibility_date\s*=\s*"\d{4}-\d{2}-\d{2}"/m)
must('the every-minute cron', /crons\s*=\s*\["\* \* \* \* \*"\]/)
must('the DB binding', /\[\[d1_databases\]\][\s\S]*?binding\s*=\s*"DB"/)
must('the D1 database id', /database_id\s*=\s*"[0-9a-f-]{36}"/)
for (const v of ['OWNER_ID', 'REVIEW_CHANNEL_ID', 'HELP_CHANNEL_ID', 'DEMO_CHANNEL_ID']) {
  must(`var ${v}`, new RegExp(`^${v}\\s*=\\s*"`, 'm'))
}

// Secrets must never be *assigned* in wrangler.toml (naming them in a comment
// is how the next person learns where they live).
if (/^\s*(SLACK_BOT_TOKEN|SLACK_SIGNING_SECRET)\s*=/m.test(wrangler)) {
  errors.push('wrangler.toml mentions a secret; secrets belong in Cloudflare, not the repo')
}

let manifest
try {
  manifest = JSON.parse(fs.readFileSync(`${root}/slack-manifest.json`, 'utf8'))
} catch {
  errors.push('slack-manifest.json is not valid JSON')
}

if (manifest) {
  const scopes = new Set(manifest.oauth_config?.scopes?.bot ?? [])
  for (const need of [
    'chat:write',
    'im:write',
    'im:history',
    'users:read',
    'channels:read',
    'groups:read',
    'pins:write',
    'files:read',
  ]) {
    if (!scopes.has(need)) errors.push(`slack-manifest.json is missing the ${need} scope`)
  }

  const settings = manifest.settings ?? {}
  if (!settings.interactivity?.is_enabled) {
    errors.push('slack-manifest.json has interactivity disabled (buttons and modals need it)')
  }
  const urls = JSON.stringify(settings)
  for (const path of ['/slack/events', '/slack/interactivity']) {
    if (!urls.includes(path)) errors.push(`slack-manifest.json never points at ${path}`)
  }
  if (!manifest.features?.app_home?.home_tab_enabled) {
    errors.push('slack-manifest.json has the App Home tab disabled (the whole UI lives there)')
  }
}

if (errors.length > 0) {
  console.error(`config check failed (${errors.length}):`)
  for (const e of errors) console.error(`  - ${e}`)
  process.exit(1)
}
console.log('config check ok: wrangler.toml + slack-manifest.json')
