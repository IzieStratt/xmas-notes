# Orchard version of xmas-notes

This branch (`Orchard-version`) runs the same Slack bot on **Orchard** instead
of Cloudflare Workers + D1. Nothing on `main` or Cloudflare is changed.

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

- `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `HACKCLUB_CDN_KEY`
- `OWNER_ID`, `REVIEW_CHANNEL_ID`, `HELP_CHANNEL_ID`, `DEMO_CHANNEL_ID`
- `PORT` (default 3000), `BUILD_TAG`

> No production Slack/CDN/Cloudflare keys are attached here. With secrets
> unset the server starts, `/` and `/status.json` work, and Slack calls fail
> only when an action actually tries to call Slack.

## Deploying on Orchard

- Build: Dockerfile at repo root, port 3000, `npm run orchard:build` bundles
  `orchard/server.ts`, `orchard/cron.ts`, `orchard/migrate.ts` with esbuild
  (only `pg` stays external and is installed with `npm ci --omit=dev`).
- Server start: `node dist-orchard/server.js`.
- Cron job: type `app`, command `node dist-orchard/cron.js`, schedule
  `* * * * *`, concurrency `forbid`.
- Health check: `GET /` (200 only when Postgres answers `SELECT 1`), plus
  `GET /status.json` for a shields.io badge.

## Local run

```sh
npm install
createdb xmas_notes_orchard_test
DATABASE_URL=postgresql://localhost:5432/xmas_notes_orchard_test \
  bun orchard/smoke.ts
DATABASE_URL=postgresql://localhost:5432/xmas_notes_orchard_test \
  PORT=3000 node dist-orchard/server.js   # after npm run orchard:build
```
