# Orchard version of xmas-notes

Production runs the same Slack bot on **Orchard** instead of Cloudflare
Workers + D1, as of 21 December 2026. `main` is the Orchard version. The old
Cloudflare files (`wrangler.toml`, `src/index.ts` Worker entry) are kept for
reference, but the Cloudflare cron trigger and deploy workflow are removed so
nothing can send from the old Worker.

## What is different

| Cloudflare (main) | Orchard (this branch) |
| --- | --- |
| `fetch` / `scheduled` Worker entry | Node 22 HTTP server (`orchard/server.ts`) |
| D1 (SQLite) binding `env.DB` | Orchard managed **Postgres** through a small D1-shaped adapter (`orchard/db.ts`) |
| `wrangler.toml` every-minute cron | Orchard **job** with `* * * * *`, running `node dist-orchard/cron.js` |
| `wrangler deploy` | Orchard builds the root `Dockerfile` from this branch |

All application logic in `src/` is unchanged and shared with the Worker. The
only app-code adjustments needed for Postgres were two SQLite-isms:
`ORDER BY rowid` is rewritten to Postgres `ctid` by the adapter, and the
timezone warm-up query wraps `DISTINCT` in a subquery before `ORDER BY RANDOM()`.
`?1` placeholders, `INTEGER PRIMARY KEY AUTOINCREMENT` (runtime DDL), and
`meta.last_row_id` (via `RETURNING *` on `INSERT`) are translated by the
adapter. Timestamps stay ISO-8601 `TEXT`, so every existing query works
identically. Postgres `COUNT`/`SUM` int8 strings are parsed back to numbers.

## Layout

- `orchard/schema.ts` — consolidated Postgres schema (equivalent to all
  `migrations/*.sql`) + default settings, `IF NOT EXISTS` / `ON CONFLICT` so
  it is safe to run on every boot.
- `orchard/db.ts` — `PgD1`, D1-compatible `prepare().bind().all()/first()/run()`
  and transactional `batch()` over `pg.Pool`.
- `orchard/env.ts` — builds the same `Env` shape from `process.env`
  (`DATABASE_URL` required; Slack/CDN secrets optional so it boots and answers
  health checks without keys).
- `orchard/server.ts` — Node HTTP adapter for the Worker's `fetch` handler,
  listens on `PORT` (default 3000).
- `orchard/cron.ts` — runs `runCron(env)` once and exits; intended for an
  Orchard job scheduled every minute.
- `orchard/migrate.ts` — applies the schema once (the server also runs it on
  boot).
- `orchard/smoke.ts` — local integration smoke test against a real Postgres
  (`DATABASE_URL=... bun orchard/smoke.ts`), exercising health, notes,
  approvals, digest edit-in-place, stats canvas, opt-out/opt-in, admin DM
  queue, delivery and a cron tick with Slack HTTP stubbed.

## Environment variables on Orchard

Required for a working deployment:

- `DATABASE_URL` — Orchard Postgres connection string (internal connection is
  fine; it is the only secret this branch's test deployment needs).

Optional / same as the Worker (`src/index.ts` defaults are used if absent):

- `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `HACKCLUB_CDN_KEY`, `HACKCLUB_AI_API_KEY` (AI review)
- `OWNER_ID`, `REVIEW_CHANNEL_ID`, `HELP_CHANNEL_ID`, `DEMO_CHANNEL_ID`
- `PORT` (default 3000), `BUILD_TAG`

Production has all of these attached as Orchard deployment env vars
(`SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `HACKCLUB_CDN_KEY` are write-only
secrets). With secrets unset the server still starts and answers health checks.

## Production deployment

- Project: **xmas-notes** (slug `xmas-notes-orchard`)
- Deployment: **xmas-notes** — `https://xmas.apps.willkitch.me/`
  (root is behind Orchard ingress protection; `/status.json`, `/slack/events`,
  `/slack/interactivity`, `/slack/commands`, `/img` and `/bulk-template.csv`
  bypass it. Slack's Event Subscriptions URL is verified.)
- Database: Orchard Postgres **xmas-notes-db** (1 GiB, daily backups ~03:20 UTC)
- Cron job: **xmas-notes-cron** — `* * * * *`, type `app`, command
  `node dist-orchard/cron.js`, concurrency `forbid`. Disable the job to stop
  scheduled activity in an emergency.
- Build: root `Dockerfile`; `npm run orchard:build` bundles
  `orchard/server.ts`, `orchard/cron.ts`, `orchard/migrate.ts` with esbuild
  (only `pg` stays external and is installed with `npm ci --omit=dev`).
- Server start: `node dist-orchard/server.js` on port 3000.
- Updating: merge to `main`, then rebuild/redeploy the Orchard deployment.
  The server applies `orchard/schema.ts` (`CREATE ... IF NOT EXISTS`) on boot.
- Health: `GET /status.json` (shields.io endpoint), and `GET /` inside the
  deployment returns the bot health text (503 if Postgres is down).
 - Website: public stats at `/`, admin sign-in at `/login` (Slack DM one-time
  code, admin-only cookie session), dashboard at `/admin` (notes, bulk groups,
  people, settings, activity, backups, Orchard stats). Static assets live in
  `site/` (Allo font + cachet.hackclub.com emojis downloaded locally).
  API: `/api/public/stats`, `/api/auth/start|verify|logout`, `/admin/api/*`.
  Custom domain target: CNAME `xmas.dino.icu` -> `orchard.willkitch.me`.
- Data migration (21 Dec 2026): D1 SQL dump → SQLite → gzipped NDJSON payload →
  imported inside the deployment pod with `orchard-import.cjs` (truncates the
  17 tables, inserts in batches, restores identity sequences, verifies counts).
  The pre-migration backup is in iCloud Drive `xmas-notes-backup-2026-12-21/`.

## Local run

```sh
npm install
createdb xmas_notes_orchard_test
DATABASE_URL=postgresql://localhost:5432/xmas_notes_orchard_test \
  bun orchard/smoke.ts
DATABASE_URL=postgresql://localhost:5432/xmas_notes_orchard_test \
  PORT=3000 node dist-orchard/server.js   # after npm run orchard:build
```
