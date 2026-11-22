#!/usr/bin/env bash
# One-time setup for running the showing bot on a Mac.
#   cd realtor-agent && bash scripts/mac-setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."

say() { printf "\n\033[1;32m==> %s\033[0m\n" "$*"; }

command -v brew >/dev/null || { echo "Install Homebrew first: https://brew.sh"; exit 1; }
command -v node >/dev/null || { say "Installing Node 22"; brew install node@22; }

say "Installing and starting Postgres 16"
brew list postgresql@16 >/dev/null 2>&1 || brew install postgresql@16
brew services start postgresql@16
export PATH="$(brew --prefix postgresql@16)/bin:$PATH"
for _ in $(seq 1 20); do pg_isready -q && break; sleep 1; done
createdb realtor 2>/dev/null || echo "(database 'realtor' already exists)"

say "Installing app dependencies"
npm ci

if [ ! -f .env ]; then
  say "Creating .env from .env.showing-bot.example"
  cp .env.showing-bot.example .env
  secret=$(openssl rand -hex 24)
  sed -i '' "s|^APPROVAL_TOKEN_SECRET=.*|APPROVAL_TOKEN_SECRET=${secret}|" .env
  sed -i '' "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=$(openssl rand -hex 12)|" .env
  sed -i '' "s|^DATABASE_URL=.*|DATABASE_URL=postgres://$(whoami)@localhost:5432/realtor|" .env
  chmod 600 .env
else
  echo "(.env already exists, left as is)"
fi

if [ ! -d "/Applications/Google Chrome.app" ]; then
  echo "Google Chrome isn't installed. Install it (the BrokerBay login and recording use it), or set BROWSER_EXECUTABLE_PATH in .env."
fi

say "Done"
cat <<'MSG'
Next:
  1. Open .env and fill in ANTHROPIC_API_KEY and SHOWING_BOT_TOKEN (new, rotated values).
  2. npm run showing-bot          -> message your bot /whoami, put the number in
                                     ALLOWED_TELEGRAM_USER_IDS, stop (Ctrl+C) and start again.
  3. Try it in mock mode: "N1234567 and 12 Busy St Saturday 2pm for the Smiths".
  4. npm run brokerbay:login      -> sign in to BrokerBay in the window that opens.
  5. npm run brokerbay:record     -> do each BrokerBay task once while it records.
  6. npm run brokerbay:analyze    -> send docs/brokerbay-api.md to Claude to finish the live client.
MSG
