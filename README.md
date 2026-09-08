# realtor-agent

Your 24/7 AI real estate assistant. It answers leads on **email (Gmail)** and **WhatsApp/Instagram (via Boosend)**, books **showings** straight into your "Real Estate" Google Calendar, drafts **offers** (Ontario / OREA Form 100 terms) that **you approve before anything is sent**, and follows up with leads automatically.

Built for a solo agent running everything on one small server (e.g. a Hetzner VPS).

## What it does

- **Answers every lead, instantly, 24/7** — email, WhatsApp, and Instagram DMs all flow into one conversation timeline per lead. The assistant always discloses that it's your AI assistant.
- **Books showings** — checks your real Google Calendar availability (working hours: 9am–8pm Toronto by default), proposes times, books the event with the lead invited, and sends 24h + 2h reminders.
- **Drafts offers, never sends them** — when a buyer is ready, it collects price, deposit, irrevocable date, closing date, and conditions, then emails *you* a terms sheet + draft email with **Approve / Reject** links. You can also just reply "approve" to the email, or edit the draft on the dashboard first. Only your approval sends anything. This is enforced in code — the AI has no "send offer" capability at all.
- **Knows when to shut up** — if you reply to a lead yourself (from Gmail or the Boosend console), the assistant pauses on that lead for 4 hours. You can also pause any lead permanently from the dashboard.
- **Escalates to you** — legal/financing questions, upset leads, or "can I talk to Ray?" pause the AI and email you immediately.
- **Dashboard** — a simple password-protected page at `/admin`: all leads, full timelines, pending offers (edit + approve), showings, manual takeover.
- **New-listing matcher** — every morning at 9:00 the matcher checks the live PropTx MLS feed against each buyer profile (budget, areas, beds, property type) and drafts a short personal message pitching up to 3 fresh matches per buyer — never the same listing twice, never homes they've already seen, always through your approval mode. Matches show on each buyer's card and in the morning briefing. Requires the PropTx connection; without it the job just skips.
- **Lead reactivation** — leads that go quiet get an automatic, personal re-engagement message at 30, 60, and 90 days of silence (in their language, English or Dari, offering a market pulse or fresh listings — the 90-day message politely offers an easy out). Messages go through the same approval mode as everything else; leads with no messaging channel trigger a "needs a personal touch" email to you instead. One message per tier, the clock resets whenever the lead replies, and each morning briefing lists what was re-engaged.
- **Buyer profiles + weekly update** — a buyer agent scans every buyer client's conversations, showings, tours, and offers, and builds an AI profile per buyer: their requirements (budget, areas, pre-approval, must-haves), every home they've seen with liked/disliked reactions, offers in play, and a suggested next step. Profiles live at `/admin/buyers`, refresh daily at 6:30 (or on demand), and every Monday at 8:00 you get a weekly buyer-clients update email.
- **Showing-booking agent (you talk to it)** — text it listings and a time (Telegram, the dashboard, or the terminal) and it signs in through Realm/PropTx, opens BrokerBay, and requests the showings. If a slot is taken it offers the nearest open times; if you send several listings it checks each one's availability, orders them by real driving time from the office, and books them back to back. See [Showing-booking agent](#showing-booking-agent).
- **Social media lead capture** — a public page at `/connect` you put in your Instagram/TikTok bio. Viewers pick *buying / selling / general question*, answer a few qualifying questions (timeline, pre-approval, budget…), and leave their contact info — in **English or Dari (دری)** via a toggle. Every submission is auto-scored hot/warm/cold, emailed to you, and lands on the dashboard; leads who leave an email get picked up by the AI assistant automatically (in their chosen language).

## Setup (about 30 minutes)

### 0. What you need

| Thing | Where to get it |
|---|---|
| A server | Hetzner Cloud — a CX22/CPX11 (~€4/mo) with Ubuntu 24.04 is plenty |
| A domain/subdomain | e.g. `agent.yourdomain.com` — create a DNS **A record** pointing at the server's IP |
| Anthropic API key | [console.anthropic.com](https://console.anthropic.com) → API keys |
| Google OAuth client | [console.cloud.google.com](https://console.cloud.google.com): create a project → enable **Gmail API** and **Google Calendar API** → OAuth consent screen (External, add your Gmail as a test user) → Credentials → Create OAuth client ID → type **Desktop app** |
| Boosend API key + webhook | Your Boosend workspace settings (optional — skip to run email-only) |

### 1. Bootstrap the server

SSH in as root and run:

```bash
apt-get update && apt-get install -y git
git clone https://github.com/rayrocket-ai/realtor-agent.git /opt/realtor-agent
cd /opt/realtor-agent
bash scripts/bootstrap.sh
```

The script installs Docker, sets up the firewall, generates passwords, asks for your keys, walks you through the one-time Google sign-in, starts everything with HTTPS (automatic Let's Encrypt via Caddy), and installs a nightly database backup. At the end it prints your dashboard URL and login.

### 2a. Connect Telegram (free, 5 minutes — recommended first messaging channel)

1. In Telegram, message **@BotFather** → `/newbot` → give it a name (e.g. "Ray's Real Estate Assistant") and a username (e.g. `RayRocketBot`) → copy the token it gives you.
2. On the server, add to `/opt/realtor-agent/.env`:
   `TELEGRAM_BOT_TOKEN=<the token>` (TELEGRAM_WEBHOOK_SECRET is generated by bootstrap; if empty, put any long random string)
3. Run: `cd /opt/realtor-agent && docker compose up -d && docker compose exec app npx tsx src/cli/telegram-setup.ts`
4. Share your bot link (`https://t.me/YourBotUsername`) — anyone who messages it becomes a lead.

### 2b. Connect Boosend (WhatsApp/Instagram)

In Boosend's webhook settings, set:

- **URL:** `https://YOUR_DOMAIN/webhooks/boosend`
- **Secret:** the `BOOSEND_WEBHOOK_SECRET` value the bootstrap printed (also in `/opt/realtor-agent/.env`)

If replies fail, your Boosend plan may use a different send endpoint — the one place to adjust is `src/channels/boosend/client.ts`. To see exactly what Boosend sends, watch `docker compose logs -f app` while sending yourself a test WhatsApp message; ignored payloads are logged in full.

### 3. Choose your Gmail intake mode

By default (`GMAIL_MODE=label`) the assistant only handles email threads you label **AI-Handle** in Gmail — create that label and drag lead threads onto it. Safe way to start.

When you trust it, set `GMAIL_MODE=all` in `.env` and run `bash scripts/deploy.sh` — it will then pick up any new inbound email that looks like a lead (newsletters, no-replys, and mailing lists are filtered out).

### 4. Put your lead-capture link in your social media bios

Share `https://YOUR_DOMAIN/connect` as the link in your Instagram/TikTok/Facebook bio.

- Tag each platform to see where leads come from: `/connect?src=instagram`, `/connect?src=tiktok`, …
- Open in Dari by default for a Dari-speaking audience: `/connect?lang=prs` (viewers can always switch with the toggle).
- Submissions appear under **Social Leads** on the dashboard, auto-scored hot/warm/cold, and you get an email for each one. Leads who leave an email address flow straight into the AI assistant's normal follow-up (subject to the same approval mode as everything else); phone-only leads are flagged for you to follow up on WhatsApp.

## Showing-booking agent

This is *your* assistant, not the lead-facing one. You talk to it in plain text:

> book N1234567 Saturday at 2pm
> C5555555, 44 King St W and 9 Bay St this Saturday from 1pm — just book them
> can we move 44 King to 4:30?
> what's booked this weekend?

What it does with that:

1. Looks up every listing (MLS number, address, or a pasted Realm/BrokerBay link) — via your PropTx MLS feed when connected, then in BrokerBay.
2. Reads BrokerBay's availability for the day (open windows, taken slots, seller blocks, notice requirements).
3. **One listing:** requests your time if it's open; otherwise replies with the 2–3 nearest open times and asks which you want.
4. **Several listings:** orders the stops by driving time from `OFFICE_ADDRESS` (Google Maps when `MAPS_API_KEY` is set), chains them back to back with drive time between, and works around blocked slots — a stop that can't fit is listed with its open times so you can add it at the end or another day.
5. Shows you the itinerary, then submits the requests (immediately with `SHOWING_AGENT_BOOKING=auto`, or after you say "yes" with the default `confirm`; saying "just book it" in the message skips the question).
6. Adds each showing to your Google Calendar, tracks it under **Showing Agent** on the dashboard, and when BrokerBay's confirmation/decline email arrives it updates the record and messages you the status and lockbox code.

If PropTx asks for its one-time authorization code during sign-in, the agent asks you for it in the same chat and carries on. The browser profile is kept in a Docker volume, so that only happens occasionally.

### Talk to it

- **Telegram (recommended):** send `/whoami` to your bot, put the number it replies with into `.env` as `REALTOR_TELEGRAM_CHAT_ID=…`, run `bash scripts/deploy.sh`. From then on, messages from your chat go to the showing agent (everyone else is still treated as a lead).
- **Dashboard:** `https://YOUR_DOMAIN/admin/showing-agent` — chat box plus a table of every request and its status.
- **Terminal:** `docker compose exec app npx tsx src/cli/showing-agent.ts "book N1234567 Saturday 2pm"` (locally: `npm run showing-agent -- "…"`).

### Going live with BrokerBay

Neither Realm/PropTx nor BrokerBay has a booking API, so the agent drives their websites in a headless Chromium session. It ships in **mock mode** (`BROKERBAY_MODE=mock`): everything works end to end against an in-memory BrokerBay so you can try the conversation, but nothing is sent. To go live:

1. Put your PropTx sign-on in `.env`: `PROPTX_USER_ID`, `PROPTX_PIN` (the login URL defaults to PropTx's sign-on page; `BROKERBAY_URL` defaults to `https://app.brokerbay.com`).
2. Calibrate once: `docker compose exec app npx tsx src/cli/brokerbay-probe.ts "N1234567"` (any active MLS number). It signs in (asks for the authorization code in the terminal), searches, opens the booking screen, and prints what it sees, writing screenshots and HTML to `data/browser/debug/` at each step. The page locators were written from BrokerBay's documented flow (universal search → listing → Book Showing → date → time slots → Request) but **could not be verified against the live site from the build environment**, so expect to adjust one or two. Override any of them with `BROKERBAY_SELECTORS_JSON` (keys and defaults are in `src/channels/brokerbay/live.ts`).
3. Set `BROKERBAY_MODE=live` and redeploy. Keep `SHOWING_AGENT_BOOKING=confirm` for the first few days so you see every plan before it's submitted.

Notes: booking turns run in the background worker, which handles one job at a time, so a slow browser turn can delay reminders by a minute or two. Failed steps always leave a screenshot in `data/browser/debug/` and the agent tells you what it couldn't do rather than guessing.

## Day-to-day

- **Dashboard:** `https://YOUR_DOMAIN/admin` — leads, timelines, offers, showings.
- **Offer approvals** arrive in your normal Gmail inbox with subject `[OFFER-xxxxxxxx]`. Click **Approve** (confirmation page → send), click **Reject** (add feedback, the AI revises), or just **reply** to the email: "approve" sends it, anything else is treated as rejection feedback. Links expire after 72 hours.
- **Take over a conversation:** reply to the lead yourself from Gmail/Boosend (AI pauses 4h), or hit **Pause AI** on the lead's page (pauses until you resume).
- **Update the app:** `cd /opt/realtor-agent && bash scripts/deploy.sh`
- **Logs:** `docker compose logs -f app`
- **Backups:** nightly at 03:30 into `/opt/realtor-agent/backups` (14 kept). Restore: `gunzip -c backups/FILE.sql.gz | docker compose exec -T db psql -U postgres realtor`

## Local development

```bash
cp .env.example .env       # fill in DATABASE_URL for a local postgres
npm install
npm run db:generate        # only after schema changes
npm run dev                # starts server + worker + poller

# test the agent without any credentials:
MOCK_ANTHROPIC=1 npm run send-test -- "can I see 12 Main St this weekend?"

# talk to the showing-booking agent (needs ANTHROPIC_API_KEY; BrokerBay is mocked by default):
npm run showing-agent -- "book 12 Busy St and 45 Morning Ave tomorrow at 1pm"

npm test                   # unit tests
npm run typecheck
```

## Architecture (short version)

One Node.js process (TypeScript, Fastify) + Postgres + Caddy, via Docker Compose.

- **Inbound:** Gmail poller (every 45s, Gmail history API) and the Boosend webhook both normalize into one `messages` timeline per lead; the same person on email + WhatsApp merges into one lead by email/phone.
- **Showing agent:** the realtor's own chat (Telegram chat id, dashboard, CLI) runs a separate Claude tool loop (`src/showing-agent/`) whose tools wrap a BrokerBay client (`src/channels/brokerbay/` — Playwright in live mode, in-memory mock otherwise), the drive-time matrix, and a pure back-to-back scheduler (`src/showings/scheduler.ts`). Conversation history lives in `operator_messages`; bookings in `showing_requests`, which BrokerBay's confirmation emails update.
- **Agent:** each inbound message schedules a debounced turn (60s, so rapid texts collapse into one reply). A turn = load lead + timeline from Postgres → Claude (`ANTHROPIC_MODEL`, default `claude-sonnet-5`) with typed tools (`check_availability`, `book_showing`, `draft_offer`, `escalate_to_human`, …) → final text goes back out on the lead's channel. All state lives in Postgres; restarts lose nothing. Every turn is audit-logged in `agent_runs`.
- **Jobs:** a Postgres-backed queue (`FOR UPDATE SKIP LOCKED`, 15s tick) runs reminders, follow-ups, and notifications — durable across restarts, no double-fires, 3 retries then you get an email.
- **Offer safety:** `draft_offer` only writes a row and emails you. The single code path that can send an offer (`src/offers/approval.ts`) requires a valid single-use token or an authenticated dashboard action — i.e., you.
