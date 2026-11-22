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
- **Showing bot (@showing_ray_bot)** — Ray's private Telegram bot for BrokerBay. Text it listings, a time, and the client; it checks availability, orders the stops by driving time, and books them back to back after you tap Confirm. Runs on a MacBook. See [Showing bot](#showing-bot-showing_ray_bot).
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

## Showing bot (@showing_ray_bot)

Ray's private Telegram bot for BrokerBay. You text it listings, a day, a start time, and the client's name. It looks each listing up, reads BrokerBay's availability, orders the stops by driving time, and sends back an itinerary card with **Confirm** and **Cancel** buttons. Nothing reaches BrokerBay until you tap Confirm.

> N1234567, 44 King St W and 9 Bay St Saturday from 1pm for the Smiths
> move 44 King to 4:30
> /status

**How it schedules.** The first showing starts at the time you asked. If that slot is taken it tries +30, then −30, then +60 minutes, then the next open slot. The other stops follow back to back: 15–30 minutes each (capped by the listing's own maximum), plus the drive, plus a 5-minute buffer. A stop that can't fit is listed with its open times.

**What the card shows.** It opens with the CLIENT NAME, then each stop's time, address, price, year built/age, size, access instructions as written on the listing, the listing agent's name and phone, the drive time, and the status (⏳ pending approval, ✅ confirmed, ❌ denied). It is written by code from the MLS feed and BrokerBay, never by the AI. You get an updated card whenever a status changes.

**Safety rules built in.**
- The AI can only *propose*. Bookings, cancellations, and reschedules run only after you tap Confirm, press Confirm on the dashboard, or reply "yes" to that proposal. A double tap books once. Proposals expire after 24 hours.
- Every outward action is logged with who confirmed it and what happened (dashboard → Showing Agent → Action log).
- Listing facts belong to the MLS (PropTx); the bot never edits them in BrokerBay. Access instructions are reported as written: SentriLock one-day codes can't come through BrokerBay.
- Offers and messages to other agents are not built yet. When they are, they will always need your explicit confirmation.
- No BrokerBay password is stored. You sign in by hand; the saved session works like a password, so it stays in `data/brokerbay/` (gitignored, owner-only).

### Before anything else: rotate the exposed credentials

The BrokerBay password, the Anthropic API key, and the Telegram bot token were pasted into a chat. Replace all three before going live:
- **Telegram:** in @BotFather send `/revoke`, pick @showing_ray_bot, then `/token` for a new one.
- **Anthropic:** console.anthropic.com → API keys → delete the old key, create a new one.
- **BrokerBay:** change the password through Honeywell/Supra SSO.

Put the new values only in `.env` on your Mac. Never paste them into a chat, email, or document.

### Run it on your Mac

```bash
git clone https://github.com/rayrocket-ai/realtor-agent.git && cd realtor-agent
bash scripts/mac-setup.sh        # Postgres 16 via Homebrew, dependencies, a starter .env
# edit .env: ANTHROPIC_API_KEY and SHOWING_BOT_TOKEN
npm run showing-bot              # send /whoami to the bot, put the number in ALLOWED_TELEGRAM_USER_IDS, restart
```

It starts in **mock mode**: the conversation, planning, cards, and buttons all work against a pretend BrokerBay, and nothing is sent. Listings with "busy", "morning", "notice", "auto", or "short" in the address behave differently, so you can see conflicts and alternatives. Add `SHOWING_BOT_DASHBOARD=true` to also open `http://localhost:3000/admin/showing-agent`.

The bot uses long-polling, so it needs no domain or open port. It runs while the Mac is awake and the terminal stays open.

### Phase 0: discovery (do this before going live)

BrokerBay has no public booking API, but its web app talks to its own JSON backend. Building on those calls is far sturdier than clicking buttons, so first record what the app does:

1. `npm run brokerbay:login`: a Chrome window opens at BrokerBay. Sign in (Honeywell SSO, plus MFA if asked), wait for your dashboard, then press Enter in the terminal. The session is saved and checked.
2. `npm run brokerbay:record`: the terminal walks you through each task: search, view availability, book one real showing, view the confirmation, cancel, build a tour, your listing's showing requests and settings, Message Agents (stop at the preview), Register Offer (look only), feedback. Press Enter before and after each, or `s` to skip. It records the network log and a page trace into `data/brokerbay/discovery/`. Those files contain your login: never share them.
3. `npm run brokerbay:analyze`: writes `docs/brokerbay-api.md`, a list of BrokerBay's endpoints with field names and types only (no values, cookies, names, or phone numbers). Read it once, then send it to Claude. The live client and the listing-side features get built on it.

Until then, `BROKERBAY_MODE=live` uses the web-UI fallback. Its locators follow BrokerBay's documented booking flow but have not been checked against the real site. Failed steps leave a screenshot in `data/brokerbay/debug/`, and the bot tells you what failed and what still went through.

**When the login expires** the bot messages you once: run `npm run brokerbay:login` again and reply "retry". Anything you already confirmed picks up where it stopped.

**Account verification.** BrokerBay blocks booking for accounts the board or listing agent hasn't verified. The bot says so plainly. BrokerBay support: 1-877-699-6787, support@brokerbay.com.

**Terms.** This automates BrokerBay through your own account at low volume with you confirming every action. It is unofficial, so it can break when BrokerBay changes its site, and BrokerBay's terms of use are worth a read.

### Moving to the server later

The same code runs in Docker. Set `SHOWING_BOT_TRANSPORT=webhook` and `SHOWING_BOT_WEBHOOK_SECRET`, and copy `data/brokerbay/state.json` from the Mac into the `brokerbay_data` volume (sign-in needs a screen, so it happens on the Mac).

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

# talk to the showing bot from the terminal (needs ANTHROPIC_API_KEY; BrokerBay is mocked by default):
npm run showing-agent -- "12 Busy St and 45 Morning Ave tomorrow at 1pm for the Smiths"
npm run showing-agent -- --confirm <action id>

npm test                   # unit tests
npm run typecheck
```

## Architecture (short version)

One Node.js process (TypeScript, Fastify) + Postgres + Caddy, via Docker Compose.

- **Inbound:** Gmail poller (every 45s, Gmail history API) and the Boosend webhook both normalize into one `messages` timeline per lead; the same person on email + WhatsApp merges into one lead by email/phone.
- **Showing bot:** Ray's chat (`src/operator/`, Telegram today, swappable) feeds a separate Claude tool loop (`src/showing-agent/`). Its tools can only propose; `src/showing-agent/actions.ts` runs a `pending_actions` row once Ray confirms. BrokerBay access is `src/channels/brokerbay/` (its own API once discovered, the web UI meanwhile, an in-memory mock for dev) on one hand-signed-in browser session. Scheduling is the pure `src/showings/scheduler.ts`; cards are rendered by `src/showings/summary.ts`; a 10-minute job tracks BrokerBay status.
- **Agent:** each inbound message schedules a debounced turn (60s, so rapid texts collapse into one reply). A turn = load lead + timeline from Postgres → Claude (`ANTHROPIC_MODEL`, default `claude-sonnet-5`) with typed tools (`check_availability`, `book_showing`, `draft_offer`, `escalate_to_human`, …) → final text goes back out on the lead's channel. All state lives in Postgres; restarts lose nothing. Every turn is audit-logged in `agent_runs`.
- **Jobs:** a Postgres-backed queue (`FOR UPDATE SKIP LOCKED`, 15s tick) runs reminders, follow-ups, and notifications — durable across restarts, no double-fires, 3 retries then you get an email.
- **Offer safety:** `draft_offer` only writes a row and emails you. The single code path that can send an offer (`src/offers/approval.ts`) requires a valid single-use token or an authenticated dashboard action — i.e., you.
