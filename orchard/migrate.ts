// Applies the Orchard (Postgres) schema. Safe to run repeatedly: every
// statement is IF NOT EXISTS / ON CONFLICT DO NOTHING. The server also runs
// this on boot, so a fresh deployment needs nothing else.

import { createOrchardRuntime } from './env'

async function main(): Promise<void> {
  const runtime = await createOrchardRuntime()
  console.log('orchard schema applied')
  await runtime.close().catch(() => {})
}

main().catch((err) => {
  console.error('orchard migrate failed', String(err))
  process.exit(1)
})
