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
- **BrokerBay showings agent** — always on, on WhatsApp. It books showings back to back by driving distance, runs your listings' showing requests and settings, builds your day's route, answers anything in BrokerBay, and sends daily digests. Nothing changes in BrokerBay without your yes. See [BrokerBay showings agent](#brokerbay-showings-agent).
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

### 2b. Connect HighLevel (your WhatsApp chat with the showings agent, and client notes)

1. **Token:** Settings > Private Integrations. Allow view and edit for contacts, conversations and messages, plus view users.
2. **Number:** use a number already in Settings > Phone Numbers and put it in `HIGHLEVEL_WHATSAPP_NUMBER`. Text messages work right away. For WhatsApp, also connect it in Settings > WhatsApp. The agent replies the way you last wrote. Messages to any other number are left alone.
3. **User (optional):** add the agent in Settings > Users with the User role, and put its id in `HIGHLEVEL_AGENT_USER_ID` so notes carry its name.
4. **Workflow:** trigger *Customer Replied*, with Reply Channel = SMS (add a second trigger for WhatsApp once connected) and a tag only your own contact has. Action *Custom Webhook*, event CUSTOM, method POST, content type `application/json`:
   - URL `https://YOUR_DOMAIN/webhooks/highlevel`
   - Header `x-webhook-secret`: the `HIGHLEVEL_WEBHOOK_SECRET` the bootstrap printed
   - Raw body `{"contact_id":"{{contact.id}}"}`
5. Turn off any Conversation AI bot on that number, or both will answer.
6. Send the agent a message, then run `docker compose exec app node dist/cli/highlevel-check.js`. It lists anything still missing. It only reads.

The webhook only says who wrote. The agent reads the message back from HighLevel, answers only numbers in `ALLOWED_WHATSAPP_NUMBERS`, and handles each message once. Showings that are booked, moved, cancelled or changed are noted on the client's record when exactly one client has that full name; otherwise the agent asks which client it is. Lockbox codes and access instructions are never put in a note.

### 2c. Connect the paperwork agent (optional)

The paperwork agent is a Claude scheduled task with its own WhatsApp number. The same workflow serves both agents: the server looks at which number you wrote to.

1. Connect a second number in HighLevel (Settings > WhatsApp) and put it in `PAPERWORK_WHATSAPP_NUMBER`.
2. Open the task at claude.ai/code/routines > Edit > Trigger > + > API. Generate a token (shown once). Put it in `PAPERWORK_TASK_TOKEN` and the task's `trig_...` ID in `PAPERWORK_TASK_ID`, on the server only.

Only messages from `ALLOWED_WHATSAPP_NUMBERS` start it, once per message. Claude allows 30 starts an hour per task.

### 2d. Connect Boosend (optional: leads on WhatsApp/Instagram)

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

## BrokerBay showings agent

A dedicated agent that runs BrokerBay for you, always on, on both sides. You talk to it on **WhatsApp** (its own number, through HighLevel), with Telegram and the dashboard as backups.

**What it does**
- **Books showings** you ask for ("N12345678, 44 King St W and 9 Bay St Saturday from 1pm for the Smiths"). It checks each listing's availability, orders the stops by driving time, and chains them back to back: 15–30 min each, capped by the listing's maximum, plus the drive and a 5-minute buffer. A taken time tries +30, −30, then +60 minutes.
- **Runs your listings.** Requests other agents book on your listings reach you as a card; reply APPROVE or DENY, or ask it to suggest another time. It reads and changes each listing's showing settings: approval mode (auto-confirm vs approval), max length, overlap, notice, availability and blocked times, showing and access instructions, seller contacts and how sellers are notified, and feedback requests.
- **Builds your day.** "What's my day?" gives your showings in order with drive times, gaps that are too tight, and a Google Maps route. It includes anything you booked directly in BrokerBay.
- **Answers anything in BrokerBay.** It can open any screen in the left menu (Brokerage, Dashboard, Lockboxes, My Activities, Showings, My Favorites, Analytics, Contacts, notifications) and answer from what it shows.
- **Keeps you posted.** It sends a 7:15 AM digest (today's route, showings on your listings, what's waiting on you) and a 6:30 PM preview of tomorrow when there's something. In between it sends instant updates when a showing is confirmed, denied or cancelled, or a new request comes in. Updates come from BrokerBay itself (checked every 10 minutes) and from BrokerBay's emails.

**Safety rules built in**
- Nothing changes in BrokerBay until you confirm: a tap on Telegram, a reply on WhatsApp ("yes", "no", "approve", "deny"), or the dashboard. A double confirm runs once. Proposals expire after 24 hours, and every action is logged on the dashboard.
- Listing facts (price, rooms, remarks) belong to the MLS (PropTx); the agent never edits them. Access instructions are reported as written: SentriLock one-day codes can't come through BrokerBay.
- Offers and Message Agents are not built yet; when they are, they will always need your explicit yes.

### Always on: how sign-in works

The agent runs on the Hetzner server with its own Chrome profile. It signs itself in through Honeywell with your BrokerBay email and password, which are stored only in the server's `.env` (owner-only). That's the route that needs no texted code. A check every 20 minutes keeps the session alive and signs back in when BrokerBay logs it out. If BrokerBay ever asks for a one-time code, the agent reads it from your Gmail, or you can reply with the digits on WhatsApp. An iPhone Shortcut can also forward texted codes to `POST /webhooks/login-code` with the `x-login-code-secret` header.

You only hear about sign-in when it can't fix it itself, for example after a password change. Then update `BROKERBAY_PASSWORD` on the server and restart. A refused password stops further attempts, so it can never lock your account.

### Before anything else: rotate the exposed credentials

The BrokerBay password, an Anthropic API key, and the Telegram token were pasted into a chat. Replace all three, and put the new values only in the server's `.env`:
- **BrokerBay/Honeywell:** change the password.
- **Anthropic:** console.anthropic.com → API keys → delete the old key and create a new one.
- **Telegram:** in @BotFather send `/revoke`, then `/token`.

### Set up the server (Hetzner)

1. **Get into the server without the lost root password.** In the Hetzner Cloud console open the CCX23 and choose **Rescue → Reset root password**, which shows a new password and wipes nothing. Don't choose **Rebuild** (it erases the server) until you know what is on it: the Caddyfile routes to Central Command, Ali, the campaign dashboard and `homes.rayrealestate.ca`. Once in, run `docker ps -a` and `ls /opt` first. If those services are there, don't run the bootstrap script as is, because it also wants ports 80 and 443.
2. SSH in and follow [Bootstrap the server](#1-bootstrap-the-server) above. The script now also asks for your BrokerBay email and password (the password isn't shown as you type), and for your own WhatsApp number. It then runs a sign-in check that signs in and reads your buyer showings, and prints where it got stuck if it fails.
3. **HighLevel:** follow [Connect HighLevel](#2b-connect-highlevel-your-whatsapp-chat-with-the-showings-agent-and-client-notes) (the script prints the URL and secret). Then message the agent's number from your own phone, e.g. "what's my day?".
4. **Gmail (for BrokerBay emails and sign-in codes):** in Google Cloud, set the OAuth consent screen to **In production**. In "Testing", Google expires the sign-in every 7 days.

Check anytime:

```
docker compose stop app && docker compose run --rm app node dist/cli/brokerbay-check.js && docker compose start app
```

The dashboard's Showing Agent page also shows the last successful check.

### What still needs the one-time discovery recording

Reading BrokerBay works now: the agent opens a screen and reads the data the app loads, so no button positions are guessed. Some actions still need BrokerBay's screens mapped once: approving/denying requests and changing listing settings in live mode, listing your listings, and exact field mapping for some screens. Until then the agent says so and gives you the BrokerBay link or the exact steps.

To map them, on your Mac (with Chrome installed) run the two commands below, then send `docs/brokerbay-api.md` to Claude. That file contains field names and types only: no values, names, or phone numbers.

```
npm run brokerbay:record
npm run brokerbay:analyze
```

`brokerbay:record` walks you through each task in BrokerBay once, including a pass through every menu item. `brokerbay:analyze` writes the doc.

**WhatsApp's 24-hour rule.** WhatsApp only lets the business number message you freely within 24 hours of your last message. Outside that window, updates fall back to Telegram (if set up), then email.

**Terms.** This is unofficial automation of your own BrokerBay account, at low volume, with you confirming every change. It can break when BrokerBay changes its site, and BrokerBay's terms are worth a read. BrokerBay support: 1-877-699-6787, support@brokerbay.com.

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
- **BrokerBay showings agent:** Ray's chat (`src/operator/`: WhatsApp via HighLevel, Telegram, dashboard) feeds a separate Claude tool loop (`src/showing-agent/`). Its tools read freely but only *propose* changes; `src/showing-agent/actions.ts` runs a `pending_actions` row once Ray confirms. BrokerBay access is `src/channels/brokerbay/`: one persistent Chrome profile that signs itself in (`login.ts`), reads screens by capturing the JSON the app loads (`extract.ts`), and falls back to the web UI for bookings. Jobs keep it alive (20 min), sync both sides (10 min), and send the digests (7:15 / 18:30).
- **Agent:** each inbound message schedules a debounced turn (60s, so rapid texts collapse into one reply). A turn = load lead + timeline from Postgres → Claude (`ANTHROPIC_MODEL`, default `claude-sonnet-5`) with typed tools (`check_availability`, `book_showing`, `draft_offer`, `escalate_to_human`, …) → final text goes back out on the lead's channel. All state lives in Postgres; restarts lose nothing. Every turn is audit-logged in `agent_runs`.
- **Jobs:** a Postgres-backed queue (`FOR UPDATE SKIP LOCKED`, 15s tick) runs reminders, follow-ups, and notifications — durable across restarts, no double-fires, 3 retries then you get an email.
- **Offer safety:** `draft_offer` only writes a row and emails you. The single code path that can send an offer (`src/offers/approval.ts`) requires a valid single-use token or an authenticated dashboard action — i.e., you.
