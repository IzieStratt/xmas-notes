// Checks the configuration cannot silently lose the bot's setup: the Orchard
// deployment files must exist, the Slack manifest must keep the scopes and
// request paths the code relies on, and the legacy Cloudflare config must not
// re-enable the old cron (the every-minute cron now runs on Orchard).
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const errors = []

for (const file of ['orchard/server.ts', 'orchard/cron.ts', 'orchard/schema.ts', 'Dockerfile']) {
  if (!fs.existsSync(`${root}/${file}`)) errors.push(`${file} is missing`)
}

const wrangler = fs.readFileSync(`${root}/wrangler.toml`, 'utf8')

if (/^\s*crons\s*=/m.test(wrangler)) {
  errors.push('wrangler.toml has a cron trigger again; production cron runs on Orchard')
}
if (/^\s*(SLACK_BOT_TOKEN|SLACK_SIGNING_SECRET)\s*=/m.test(wrangler)) {
  errors.push('wrangler.toml mentions a secret; secrets belong in Orchard env vars, not the repo')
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
  const slash = manifest.features?.slash_commands?.[0]?.url ?? ''
  if (!slash.includes('/slack/commands')) {
    errors.push('slack-manifest.json slash command never points at /slack/commands')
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
console.log('config check ok: orchard files + slack-manifest.json + no Cloudflare cron')
