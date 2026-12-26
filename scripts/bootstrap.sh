#!/usr/bin/env bash
# One-command setup for a fresh Hetzner (Ubuntu/Debian) server.
#
#   ssh root@YOUR_SERVER_IP
#   apt-get update && apt-get install -y git
#   git clone https://github.com/rayrocket-ai/realtor-agent.git /opt/realtor-agent
#   cd /opt/realtor-agent && bash scripts/bootstrap.sh
#
set -euo pipefail

APP_DIR="/opt/realtor-agent"
cd "$(dirname "$0")/.."

say() { printf "\n\033[1;32m==> %s\033[0m\n" "$*"; }
ask() { local v; read -r -p "$1: " v; echo "$v"; }

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root (or with sudo)."; exit 1
fi

say "Installing Docker + firewall"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
apt-get install -y ufw >/dev/null 2>&1 || true
ufw allow 22/tcp >/dev/null || true
ufw allow 80/tcp >/dev/null || true
ufw allow 443/tcp >/dev/null || true
ufw --force enable >/dev/null || true

say "Configuring .env"
if [ ! -f .env ]; then
  cp .env.example .env
fi
# An empty value followed by a comment is still empty; drop the comment so it gets filled in below.
sed -i -E 's/^([A-Z0-9_]+=)[[:space:]]+#.*$/\1/' .env

gen() { openssl rand -hex 24; }
set_env() { # set_env KEY VALUE  (only if currently empty/placeholder)
  local key="$1" val="$2"
  if grep -qE "^${key}=(change-me)?$" .env || ! grep -q "^${key}=" .env; then
    sed -i "s|^${key}=.*|${key}=${val}|" .env 2>/dev/null || echo "${key}=${val}" >> .env
  fi
}

set_env POSTGRES_PASSWORD "$(gen)"
set_env ADMIN_PASSWORD "$(gen)"
set_env APPROVAL_TOKEN_SECRET "$(gen)"

current() { grep "^$1=" .env | head -1 | cut -d= -f2-; }

if [ -z "$(current DOMAIN)" ] || [ "$(current DOMAIN)" = "agent.example.com" ]; then
  DOMAIN=$(ask "Your domain (DNS A record must already point at this server, e.g. agent.yourdomain.com)")
  sed -i "s|^DOMAIN=.*|DOMAIN=${DOMAIN}|" .env
  sed -i "s|^APP_BASE_URL=.*|APP_BASE_URL=https://${DOMAIN}|" .env
fi
[ -z "$(current ANTHROPIC_API_KEY)" ] && sed -i "s|^ANTHROPIC_API_KEY=.*|ANTHROPIC_API_KEY=$(ask "Anthropic API key (console.anthropic.com)")|" .env
[ -z "$(current GOOGLE_CLIENT_ID)" ] && sed -i "s|^GOOGLE_CLIENT_ID=.*|GOOGLE_CLIENT_ID=$(ask "Google OAuth client ID")|" .env
[ -z "$(current GOOGLE_CLIENT_SECRET)" ] && sed -i "s|^GOOGLE_CLIENT_SECRET=.*|GOOGLE_CLIENT_SECRET=$(ask "Google OAuth client secret")|" .env
[ -z "$(current BOOSEND_API_KEY)" ] && sed -i "s|^BOOSEND_API_KEY=.*|BOOSEND_API_KEY=$(ask "Boosend API key (enter to skip)")|" .env
[ -z "$(current BOOSEND_WEBHOOK_SECRET)" ] && set_env BOOSEND_WEBHOOK_SECRET "$(gen)"
[ -z "$(current TELEGRAM_WEBHOOK_SECRET)" ] && set_env TELEGRAM_WEBHOOK_SECRET "$(gen)"

say "BrokerBay showings agent"
ensure_key() { grep -q "^$1=" .env || echo "$1=" >> .env; }
for k in BROKERBAY_MODE BROKERBAY_EMAIL BROKERBAY_PASSWORD BROKERBAY_LOGIN_CODE_SECRET ALLOWED_WHATSAPP_NUMBERS HIGHLEVEL_API_TOKEN HIGHLEVEL_LOCATION_ID HIGHLEVEL_WEBHOOK_SECRET HIGHLEVEL_WHATSAPP_NUMBER HIGHLEVEL_AGENT_USER_ID PAPERWORK_WHATSAPP_NUMBER PAPERWORK_TASK_ID PAPERWORK_TASK_TOKEN; do ensure_key "$k"; done
if [ -z "$(current BROKERBAY_EMAIL)" ]; then
  sed -i "s|^BROKERBAY_EMAIL=.*|BROKERBAY_EMAIL=$(ask "BrokerBay sign-in email (the Honeywell login)")|" .env
fi
if [ -z "$(current BROKERBAY_PASSWORD)" ]; then
  read -r -s -p "BrokerBay / Honeywell password (not shown): " BBPW; echo
  # Store without echoing; escape | and & for sed.
  ESC=$(printf '%s' "$BBPW" | sed -e 's/[|&\\]/\\&/g')
  sed -i "s|^BROKERBAY_PASSWORD=.*|BROKERBAY_PASSWORD=${ESC}|" .env
  unset BBPW ESC
fi
[ -z "$(current ALLOWED_WHATSAPP_NUMBERS)" ] && sed -i "s|^ALLOWED_WHATSAPP_NUMBERS=.*|ALLOWED_WHATSAPP_NUMBERS=$(ask "Your own WhatsApp number (e.g. +14165550000)")|" .env
if [ -z "$(current HIGHLEVEL_API_TOKEN)" ]; then
  read -r -s -p "HighLevel private integration token (not shown, enter to skip): " HLTOKEN; echo
  sed -i "s|^HIGHLEVEL_API_TOKEN=.*|HIGHLEVEL_API_TOKEN=${HLTOKEN}|" .env
  unset HLTOKEN
fi
[ -z "$(current HIGHLEVEL_LOCATION_ID)" ] && sed -i "s|^HIGHLEVEL_LOCATION_ID=.*|HIGHLEVEL_LOCATION_ID=$(ask "HighLevel location (sub-account) ID")|" .env
[ -z "$(current HIGHLEVEL_WHATSAPP_NUMBER)" ] && sed -i "s|^HIGHLEVEL_WHATSAPP_NUMBER=.*|HIGHLEVEL_WHATSAPP_NUMBER=$(ask "The showings agent's WhatsApp number in HighLevel (e.g. +16475550000)")|" .env
[ -z "$(current HIGHLEVEL_AGENT_USER_ID)" ] && sed -i "s|^HIGHLEVEL_AGENT_USER_ID=.*|HIGHLEVEL_AGENT_USER_ID=$(ask "The agent's HighLevel user ID (enter to skip)")|" .env
if [ -z "$(current PAPERWORK_WHATSAPP_NUMBER)" ]; then
  sed -i "s|^PAPERWORK_WHATSAPP_NUMBER=.*|PAPERWORK_WHATSAPP_NUMBER=$(ask "The paperwork agent's WhatsApp number (enter to skip)")|" .env
fi
if [ -n "$(current PAPERWORK_WHATSAPP_NUMBER)" ]; then
  [ -z "$(current PAPERWORK_TASK_ID)" ] && sed -i "s|^PAPERWORK_TASK_ID=.*|PAPERWORK_TASK_ID=$(ask "Paperwork task ID (starts with trig_)")|" .env
  if [ -z "$(current PAPERWORK_TASK_TOKEN)" ]; then
    read -r -s -p "Paperwork task token (not shown): " PWTOKEN; echo
    sed -i "s|^PAPERWORK_TASK_TOKEN=.*|PAPERWORK_TASK_TOKEN=${PWTOKEN}|" .env
    unset PWTOKEN
  fi
fi
[ -z "$(current HIGHLEVEL_WEBHOOK_SECRET)" ] && set_env HIGHLEVEL_WEBHOOK_SECRET "$(gen)"
[ -z "$(current BROKERBAY_LOGIN_CODE_SECRET)" ] && set_env BROKERBAY_LOGIN_CODE_SECRET "$(gen)"
sed -i "s|^BROKERBAY_MODE=.*|BROKERBAY_MODE=live|" .env
chmod 600 .env

if [ -z "$(current GOOGLE_REFRESH_TOKEN)" ]; then
  say "Google authorization (one-time)"
  docker compose build app
  docker compose run --rm app npx tsx src/cli/google-auth.ts || true
  TOKEN=$(ask "Paste the GOOGLE_REFRESH_TOKEN value printed above")
  [ -n "$TOKEN" ] && sed -i "s|^GOOGLE_REFRESH_TOKEN=.*|GOOGLE_REFRESH_TOKEN=${TOKEN}|" .env
fi

say "Starting services"
docker compose up -d --build

say "Waiting for health check"
DOMAIN=$(current DOMAIN)
for i in $(seq 1 30); do
  if docker compose exec -T app wget -qO- http://localhost:3000/healthz >/dev/null 2>&1; then
    echo "App is healthy."
    break
  fi
  sleep 2
done

say "Checking the BrokerBay sign-in (signs in automatically, then reads your buyer showings)"
docker compose stop app >/dev/null 2>&1 || true
docker compose run --rm app node dist/cli/brokerbay-check.js || echo "BrokerBay check failed: see the message above and data/brokerbay/debug/ screenshots (docker compose exec app ls data/brokerbay/debug)."
docker compose start app >/dev/null 2>&1 || docker compose up -d

say "Checking HighLevel (reads only, sends nothing)"
docker compose exec -T app node dist/cli/highlevel-check.js || echo "Fix the lines marked above, then run: docker compose exec app node dist/cli/highlevel-check.js"

say "Installing nightly database backup (03:30, keeps 14)"
CRON_LINE="30 3 * * * ${APP_DIR}/scripts/backup.sh >> /var/log/realtor-agent-backup.log 2>&1"
( crontab -l 2>/dev/null | grep -v backup.sh ; echo "$CRON_LINE" ) | crontab -

say "Done!"
cat <<EOF

  Dashboard:        https://${DOMAIN}/admin
  Login:            $(current ADMIN_USER) / $(current ADMIN_PASSWORD)
  Health check:     https://${DOMAIN}/healthz

  WhatsApp:         message the showings agent's WhatsApp number from your own phone
                    (the number in ALLOWED_WHATSAPP_NUMBERS) — e.g. "what's my day?"
  Showing agent:    https://${DOMAIN}/admin/showing-agent
  Sign-in check:    docker compose stop app && docker compose run --rm app node dist/cli/brokerbay-check.js && docker compose start app

  HighLevel webhook: https://${DOMAIN}/webhooks/highlevel
                    (Custom Webhook, header x-webhook-secret: $(current HIGHLEVEL_WEBHOOK_SECRET))
  Boosend webhook:  https://${DOMAIN}/webhooks/boosend
                    (set this URL + secret "$(current BOOSEND_WEBHOOK_SECRET)" in Boosend's webhook settings)

  Gmail intake:     GMAIL_MODE=label — create a Gmail label called "$(current GMAIL_LABEL)"
                    and apply it to any thread the AI should handle.
                    Switch to GMAIL_MODE=all in .env to auto-handle all inbound lead email.

  Update later:     cd ${APP_DIR} && bash scripts/deploy.sh
EOF
