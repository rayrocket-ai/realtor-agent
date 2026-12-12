/**
 * Showing bot only — the MacBook mode. Runs @showing_ray_bot (Telegram
 * long-polling, no public URL needed), the job worker (sequential: one thing at
 * a time, one browser), and the BrokerBay status checks. Lead-side jobs
 * (email polling, briefings, follow-ups) are not started.
 *
 *   npm run showing-bot
 *   SHOWING_BOT_DASHBOARD=true npm run showing-bot   # also serves http://localhost:3000/admin/showing-agent
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "./config.js";
import { db, closeDb } from "./db/client.js";
import { startWorker, stopWorker } from "./jobs/worker.js";
import { scheduleStatusSync } from "./jobs/handlers/brokerbay-status-sync.js";
import { scheduleKeepalive } from "./jobs/handlers/brokerbay-keepalive.js";
import { scheduleRecurring } from "./jobs/recurring.js";
import { startShowingBotPolling, stopShowingBotPolling } from "./operator/poller.js";
import { hasSavedLogin, brokerbayPaths } from "./channels/brokerbay/session.js";

const here = path.dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  const c = loadConfig();
  await migrate(db(), { migrationsFolder: path.resolve(here, "..", "drizzle") });
  console.log("[db] migrations applied");

  if (!c.showingBotEnabled) {
    console.error("SHOWING_BOT_TOKEN is not set. Create the bot with @BotFather and put the token in .env.");
    process.exit(1);
  }
  if (!c.allowedTelegramUserIds.length) {
    console.warn("[warn] ALLOWED_TELEGRAM_USER_IDS is empty: send /whoami to the bot, put the number in .env, restart.");
  }
  if (!c.ANTHROPIC_API_KEY && !c.MOCK_ANTHROPIC) console.warn("[warn] ANTHROPIC_API_KEY is missing; the bot can't think until it's set.");
  if (c.brokerbayLive && !hasSavedLogin()) {
    console.warn(`[warn] BROKERBAY_MODE=live but no sign-in is set up (${brokerbayPaths().profileDir}). Set BROKERBAY_EMAIL and BROKERBAY_PASSWORD, or run npm run brokerbay:login.`);
  }
  console.log(`[brokerbay] mode: ${c.BROKERBAY_MODE}${c.brokerbayLive ? "" : " (nothing is sent to BrokerBay)"}`);

  startWorker();
  await scheduleKeepalive(15_000);
  await scheduleRecurring("brokerbay-digest-morning");
  await scheduleRecurring("brokerbay-digest-evening");
  await scheduleStatusSync(30_000);
  await startShowingBotPolling();

  let close: (() => Promise<void>) | undefined;
  if (process.env.SHOWING_BOT_DASHBOARD === "true") {
    const { buildApp } = await import("./server/app.js");
    const app = await buildApp();
    await app.listen({ port: c.PORT, host: "127.0.0.1" });
    console.log(`[http] dashboard on http://localhost:${c.PORT}/admin/showing-agent`);
    close = () => app.close();
  }

  const shutdown = async (signal: string) => {
    console.log(`[shutdown] ${signal}`);
    stopShowingBotPolling();
    stopWorker();
    await close?.();
    const { sharedBrokerBaySession } = await import("./channels/brokerbay/session.js");
    await sharedBrokerBaySession().reset();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
