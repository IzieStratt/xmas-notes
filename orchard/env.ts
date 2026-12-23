// Builds the same Env shape the Cloudflare Worker uses from process.env, with
// the D1 binding replaced by the Postgres adapter. Secrets are read from the
// environment; leaving them unset lets the app boot and answer health checks
// (Slack calls will simply fail until real keys are attached).

import type { Env } from '../src/config'
import { createPgD1, PgD1 } from './db'
import { applyOrchardSchema } from './schema'
import type { Pool } from 'pg'

export interface OrchardRuntime {
  env: Env
  db: PgD1
  pool: Pool
  close(): Promise<void>
}

export async function createOrchardRuntime(
  opts: { databaseUrl?: string; applySchema?: boolean } = {}
): Promise<OrchardRuntime> {
  const databaseUrl = opts.databaseUrl ?? process.env.DATABASE_URL ?? ''
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for the Orchard runtime')
  }
  const { pool, db } = createPgD1(databaseUrl)
  if (opts.applySchema !== false) {
    await applyOrchardSchema(pool)
  }
  const env = {
    DB: db as unknown as D1Database,
    SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN ?? '',
    SLACK_SIGNING_SECRET: process.env.SLACK_SIGNING_SECRET ?? '',
    HACKCLUB_CDN_KEY: process.env.HACKCLUB_CDN_KEY ?? '',
    OWNER_ID: process.env.OWNER_ID ?? 'U0AEYDUCLKF',
    REVIEW_CHANNEL_ID: process.env.REVIEW_CHANNEL_ID ?? 'C0CRL37F11N',
    HELP_CHANNEL_ID: process.env.HELP_CHANNEL_ID ?? 'C0CQAA62MSB',
    DEMO_CHANNEL_ID: process.env.DEMO_CHANNEL_ID ?? 'C0CQWJ5HWDT',
    BUILD_TAG: process.env.BUILD_TAG ?? '',
    HACKCLUB_AI_API_KEY: process.env.HACKCLUB_AI_API_KEY ?? '',
    HCA_CLIENT_ID: process.env.HCA_CLIENT_ID ?? 'b6c1160a9f51d80aabd43c2ddc080966',
    HCA_CLIENT_SECRET: process.env.HCA_CLIENT_SECRET ?? '',
  } as Env
  return {
    env,
    db,
    pool,
    close: () => pool.end(),
  }
}
