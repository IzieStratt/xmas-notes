export interface Env {
  DB: D1Database
  SLACK_BOT_TOKEN: string
  SLACK_SIGNING_SECRET: string
  // Hack Club CDN API key (sk_cdn_... from https://cdn.hackclub.com/api_keys).
  HACKCLUB_CDN_KEY: string
  OWNER_ID: string
  REVIEW_CHANNEL_ID: string
  HELP_CHANNEL_ID: string
  // Public channel every demo action is logged to.
  DEMO_CHANNEL_ID: string
  // Deployment tag, changed on every upload: the first cron run after a
  // deploy posts an "I'm up" line so the review channel shows restarts.
  BUILD_TAG: string
  // Hack Club AI API key (https://ai.hackclub.com). Optional: AI review is
  // skipped gracefully until this is set.
  HACKCLUB_AI_API_KEY?: string
  // Hack Club Auth OAuth app (https://auth.hackclub.com).
  HCA_CLIENT_ID?: string
  HCA_CLIENT_SECRET?: string
}

export function nowIso(): string {
  return new Date().toISOString()
}
