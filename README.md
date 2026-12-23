<p align="center"><img width="125" height="125" alt="cat-gun-santa-512" src="https://github.com/user-attachments/assets/2e56e747-33ae-4e11-8d7f-f93c8f3f5e53" /></p>

<h1 align="center">Christmas Notes</h1>

> [!IMPORTANT]
> Almost all of the code in this project has been created with OpenCode. Use and clone at your own risk as not the entire codebase has been read and checked. 

## Welcome! 

This a slack-contained bot used for sending optionally anon christmas notes to your friends, delivered on Christmas Day. 

[![Hackatime](https://hackatime.hackclub.com/api/v1/badge/U0AEYDUCLKF/xmas-notes)](https://hackatime.hackclub.com/api/v1/badge/U0AEYDUCLKF/xmas-notes)
![checks](https://github.com/JacobNavaratne/xmas-notes/actions/workflows/checks.yml/badge.svg)
![uptime](https://github.com/JacobNavaratne/xmas-notes/actions/workflows/uptime.yml/badge.svg)
[![bot](https://img.shields.io/endpoint?url=https%3A%2F%2Fxmas.dino.icu%2Fstatus.json)](https://xmas.dino.icu/status.json)
![last commit](https://img.shields.io/github/last-commit/JacobNavaratne/xmas-notes)
![built with OpenCode](https://img.shields.io/badge/built%20with-OpenCode-111111)

<img width="1132" height="808" alt="image" src="https://github.com/user-attachments/assets/32568d99-b66c-4b71-8872-65daa32b6651" />

## How it works

Learn how the bot works and what it does :)

- Send a message to the bot using the App Home or using DMs or even using our new command: `/send-note` and optionally @ the user after the command to pre-fill the user!
- Anyone can attach images to a note. Notes can have up to 3 attached images (jpg, png, gif or webp, 4 MB each); reviewers see a "View images" button on the review card that opens a pop-up with them, and recipients get the same button in their Christmas delivery. Images are uploaded to the [Hack Club CDN](https://cdn.hackclub.com) (the modal warns senders that files are auto uploaded there); that needs the `HACKCLUB_CDN_KEY` Worker secret (create a key at https://cdn.hackclub.com/api_keys) and the `files:read` Slack scope (apply `slack-manifest.json` and reinstall the app).
- A human reviewer checks the message, approves or rejects it and it is logged.
- It is logged, and queued, and can be withdrawn whenever you want, right up to 1 hour before Christmas Day.
- On christmas day, at local midnight, the bot releases all the notes for them!

- Everything is sent to that person in one got, at midnight their time on Christmas Day!
- Reviewers can see the user that sent it, the recipient, the message and buttons to approve and reject! It doesn't matter if the person is anon - reviewers can still see the user, just in case (to report to shroud if neccesary).
- Approval queues the message and tells the sender it was approved.
- Rejection requests the reviewer a reason why, then displays this reason to the user.

**Some images are below of the reviewing side of this bot!**

<img width="539" height="243" alt="image" src="https://github.com/user-attachments/assets/176531a1-8fb8-4b7e-a550-6dbcef117e20" />
<img width="479" height="409" alt="image" src="https://github.com/user-attachments/assets/fa27613a-4782-4f94-aae5-50da1af069f4" />
<img width="544" height="119" alt="image" src="https://github.com/user-attachments/assets/ca8e8855-78d8-463e-8bd2-7cfac7806825" />
<img width="348" height="56" alt="image" src="https://github.com/user-attachments/assets/e6a61576-fcf5-4490-8f67-268bd60310a4" />
<img width="457" height="193" alt="image" src="https://github.com/user-attachments/assets/32dea7f4-e063-45fe-b852-67189227efff" />

As you can also see in the screenshots, there is an image of a message in the public [#xmas-notes](https://hackclub.enterprise.slack.com/archives/C0CQAA62MSB) channel on slack! If not anon, it says @user sent a note to someone! If anon, it says Someone sent a note! On Christmas Day the line is edited to name the recipient too (and the sender, unless it was anon).

## CI and Deploys

- PR checks in `.github/workflows/checks.yml` (typecheck, tests, scripts and the Orchard bundle)
- Production runs on **Orchard** (Node 22 server + managed Postgres + every-minute Orchard job). See [`orchard/README.md`](orchard/README.md) for architecture and deployment details.
- Health check: `GET /status.json` on the Orchard URL (GitHub `uptime.yml` checks it every 10 minutes).
- Slack request URLs (events, interactivity, `/send-note`) point at the Orchard URL; the Cloudflare Worker and D1 are retired (no cron trigger, `deploy.yml` removed). `wrangler.toml` is kept for legacy reference only.

### Managing the Orchard deployment

- Orchard project: **xmas-notes** (slug `xmas-notes-orchard`)
- Deployment: **xmas-notes** — `https://xmas.dino.icu/` (public site; Slack API routes and `/status.json` are public)
- Database: Orchard Postgres **xmas-notes-db** (schema applied on boot from `orchard/schema.ts`; daily backup at ~03:20 UTC)
- Cron job: **xmas-notes-cron** — `* * * * *`, `node dist-orchard/cron.js`, concurrency `forbid`. Pause/disable it to stop scheduled sends in an emergency.
- Env vars: `DATABASE_URL` (Orchard-managed) plus secrets `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `HACKCLUB_CDN_KEY`; plain vars `OWNER_ID`, `REVIEW_CHANNEL_ID`, `HELP_CHANNEL_ID`, `DEMO_CHANNEL_ID`, `BUILD_TAG`.
- Updating: push to `main`, then rebuild/redeploy the Orchard deployment (it builds the root `Dockerfile`). `BUILD_TAG` is posted once in the review channel on the next cron run.
- Logs: Orchard deployment logs and job run logs.

### AI first-pass review

- Every new note is scored by Hack Club AI (`https://ai.hackclub.com`, OpenAI-compatible endpoint) using `mistralai/mistral-nemo` (cheapest model that returned reliable JSON — about $0.000003 per note; the `:free` models are $0 but rate-limited, and the cheaper `inclusionai/ling-3.0-flash` burned its budget on reasoning and returned no content).
- Badness 1–10: **1–4 auto-approves** (sender DM + feed + AI card), **5–8 posts the AI note for a human reviewer** and waits, **9–10 auto-rejects** with a short reason (sender DM + AI card). Every AI card explains that a model decided and has a **Return to manual review** button if a human disagrees.
- Bulk groups share one AI score for their common body, and can be approved / rejected / returned to manual together in one click.
- Requires the `HACKCLUB_AI_API_KEY` secret on Orchard (attached via Orchard env vars). Disable or tweak thresholds/model in Admin → Settings (website) or set `ai_review_enabled=0`.

### Website

- Public stats + admin sign-in at `https://xmas.dino.icu/` (CNAME to `orchard.willkitch.me`). Plain `http://` requests on public hosts redirect to `https://` (308) and responses send HSTS. Trailing slashes are stripped before routing, so `/status.json/`, `/card/find-slack/` and `/card/<id>/<gen>/` all work; POST routes are normalised in place rather than redirected.
- Public `/intro` page (`https://xmas.dino.icu/intro`, no login) explains what the bot is and links to the Slack feed, source, stats, status and hugs bot. It is linked from the footer, not the stats menu bar.
- The public **Leaderboard** tab toggles between human reviewers (anonymous-note reviews count) and senders (anonymous notes excluded), using Cachet pfps and display names.
- The card landing page is the **Card** tab on the main page (`/#card`), styled like the rest of the simple site. `/card` redirects there; direct routes `/card/find-slack`, `/card/<slack-id>` and `/card/<slack-id>/<4-digit generation>` stay as standalone pages. `/card/find-slack` signs in with Hack Club Auth (Slack DM code hidden as backup), then `/card/<slack-id>` lists that member's **delivered received notes** and lets them pick notes, styles and paper, preview a card and generate a public PDF. Generated cards appear on the maker page when any exist. The PDF has the original Trulle123 card on page 1 (left half back with From: sender list + To: user name, right half front cover) and the bordered double-page inside on page 2 with auto-fitting notes in Zarathustra. Slack emoji shortcodes in notes (`:hackshark:`, `:yay:`, `:heart:`, ...) are resolved through Cachet (`https://cachet.hackclub.com/emojis/<name>/r`) and drawn inline as images in the PDF (GIFs use the first frame converted to PNG; unknown emoji stay as text). Options: A5/A4 landscape, inside colour style, note style, text size, sender names, fold marks, 150/300/600 DPI template. All card pages/pages of the PDF credit Trulle123 (https://www.trulle123.se/en/home/) for the card design under CC BY-SA 4.0. Background: `site/card/card-bg.png` washed out behind the simple-site palette; 3D render: `site/card/card-3d.png`; page-1 templates: `site/card/template-page1-{150,300,600}.jpg` (JPEG so pdf-lib embeds them compressed instead of decoding a huge bitmap); Zarathustra font: `site/card/fonts/` (SIL OFL, license alongside).
- Review-channel activity logs: every admin login, card-site login, generated card (with link and option details in the thread) and generated-card PDF hit posts a message in the review channel with the user, IP, coarse location (Cloudflare headers or ipwho.is fallback) and browser. Channel joins post a basic `👋 @user joined #channel` line; joins caused by the bot's help-channel invite reply in that note's review thread and are broadcast to the channel (`reply_broadcast`). This needs the `member_joined_channel` bot event in the Slack app (updated in `slack-manifest.json`; apply it in the Slack app settings). `channel_invites` migration 0024 links the invite to the note.
- Sign-in uses **Hack Club Auth** (`https://auth.hackclub.com`) as the main option for both the admin dashboard (`/login`) and the card maker (`/card/find-slack`): OAuth authorization code flow with scope `slack_id`, callback `/oauth/callback`, state cookie; the returned Slack ID is checked against admins (admin flow) or the Slack workspace (card flow) before setting the HttpOnly session cookie. The old Slack DM 6-digit code form is still available behind a "use a Slack code instead" toggle as a backup. Requires `HCA_CLIENT_ID` (defaults to the registered app id) and `HCA_CLIENT_SECRET` on Orchard. Admins get the dashboard at `/admin` with notes, bulk groups, people, settings, activity log, backups/downloads and Orchard runtime stats.
- No Slack app changes are needed for website auth (it uses the existing bot token DM).

## Admin + Demo 

- Admins don't have to be in the review channel, but they can still review (approve and deny cards). Being an admin lets people manage the whole platform.
- There is one hardcoded 'super admin'. In this case, its me (@macaroni).
- Admins can schedule, change permissions, edit limits.
- They can also set roles, set bans, audit the system, check mail boxes and check up on the [stats canvas](https://hackclub.enterprise.slack.com/docs/T0266FRGM/F0CRZBDT4U8).
- The roles screen lists every current reviewer (with how many notes they've reviewed) and admin, each with a Remove button; add several people at once.
- The stats canvas has a reviewer leaderboard, and there's a Leaderboard button on the admin page.
- Reviewers get a "Reviewing" section on their home tab: queue size, their own count, their rank, and a button to the oldest card.
- Admins and reviewers can pick who reviews a note they send ("Who reviews it?" in the write modal). They can pick themselves or any reviewer or admin, but never the person the note is for. The card goes only to that reviewer by DM, and the review channel gets a line saying who it's waiting on. If the DM can't be sent, or that person has stopped being a reviewer, the note goes through the usual review instead. A note still waiting on them after 12 hours, or once they stop being a reviewer, is handed back to the usual review by the cron: their copy is deleted and a normal card is posted.
- The bot nudges the review channel when the oldest note has waited 6h (at most every 4h), and once when review closes in under 24h with notes still waiting. Switch it off under Permissions.
- **Send DM**: an admin-only flow that messages one person, or a preset group (currently "got a christmas note but never sent one", with a tick to also include people already DMed about that group, and an Export list button that sends the whole group to your own DM as @ mentions plus the ids in a code block). The message is written in Slack's own rich text composer (bold, italic, links, emoji in a toolbar), and in a group `{user.name}` / `{user.slack}` fill in per person (the confirm screen shows how the first one reads). Nothing sends until a confirm screen lists every recipient as a mention (the full list, split over sections if it is long) and asks "are you sure?". People who have opted out can never be DMed, admin included: the group skips them, the direct picker refuses them with an error, and the send itself re-checks before every message so opting out mid-flow still stops it. A send is queued in `admin_dm_queue` and drained a few people at a time (immediately, then by the every-minute cron): Workers Free allows 50 subrequests per invocation, which a big group would blow through mid-send. Each queue row saves its progress as it goes and checks the DM history before ever re-posting a DM, so an interrupted send resumes without anyone getting two copies. Every DM is logged as a thread in the review channel ("@admin sent a direct/group DM to @user", with "From @admin:" and the message called out in the thread), the recipient's copy ends with a small "Sent by @admin" line, and each thread has a Retract button that deletes the DM from that person's DMs and rewrites the record with RETRACTED DM at the bottom.

> [!CAUTION]
> if using yourself, the 'Erase ALL' does actually erase all notes, you cannot reverse this!

- Demo mode auto approves tickets, separate the real tickets and logs specifically the [demo channel](https://hackclub.enterprise.slack.com/archives/C0CQWJ5HWDT)!

> [!TIP]
> if you are a reviewer, send a note to anyone and contain specifically the text `phantom review` in the note! The bot will not send anyone a note (just in case, send it to @macaroni (me) to make sure it doesn't send it to anyone that doesnt want it! It will walk you through everything in DMs! 

## Credits 

Created by [Jacob Navaratne](https://jacob.navaratne.uk/) for the [Hack Club Slack](https://hackclub.com/slack/)! Edited by [Freddie Yershon](https://yershon.dev/) with Claude. Orchard hosting thanks to [Will Kitch (@wkc)](https://github.com/glimmercharger). With inspiration from the [hugs bot](https://github.com/heygideon/hugs-bot/), by [Gideon from Hack Club](https://gideon.sh/)! 
