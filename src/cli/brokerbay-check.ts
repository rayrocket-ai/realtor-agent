/**
 * "Can the bot get into BrokerBay right now?" Signs in automatically if needed
 * (Honeywell email + password from .env), opens your buyer showings, and prints
 * what it found or exactly where it got stuck (with a screenshot path).
 * Run it with the bot stopped (one browser profile at a time):
 *
 *   npm run brokerbay:check
 *   docker compose run --rm app npx tsx src/cli/brokerbay-check.ts
 */
import { loadConfig } from "../config.js";
import { createHybridClient } from "../channels/brokerbay/hybrid.js";
import { sharedBrokerBaySession } from "../channels/brokerbay/session.js";
import { BrokerBayNotDiscovered } from "../channels/brokerbay/errors.js";
import { closeDb } from "../db/client.js";

async function main(): Promise<void> {
  const c = loadConfig({ ...process.env, BROKERBAY_MODE: "live" });
  console.log(`BrokerBay: ${c.BROKERBAY_URL}  ·  automatic sign-in: ${c.brokerbayAutoLogin ? "on" : "OFF (set BROKERBAY_EMAIL and BROKERBAY_PASSWORD)"}`);
  const bb = createHybridClient();
  let code = 0;
  try {
    const state = await bb.ensureLoggedIn();
    if (state.status !== "ready") {
      console.error(`✗ Not signed in: ${state.message}`);
      code = 1;
      return;
    }
    console.log(`✓ Signed in.${bb.lastLogin ? ` Steps: ${JSON.stringify(bb.lastLogin)}` : ""}`);
    try {
      const mine = await bb.listMyShowings(new Date(Date.now() - 86_400_000), new Date(Date.now() + 30 * 86_400_000));
      console.log(`✓ Buyer showings page read: ${mine.length} showing(s) in the next 30 days.`);
      for (const s of mine.slice(0, 5)) console.log(`   ${s.startsAt.toISOString()}  ${s.address}  [${s.status}]`);
    } catch (err) {
      if (err instanceof BrokerBayNotDiscovered) {
        console.log("• Buyer showings page opened, but its data isn't mapped yet (a redacted sample was saved under data/brokerbay/debug/). Send it to Claude to finish the mapping.");
      } else throw err;
    }
  } finally {
    await sharedBrokerBaySession().reset();
    await closeDb().catch(() => {});
    process.exitCode = code;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
