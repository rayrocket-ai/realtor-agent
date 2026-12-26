import path from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "./config.js";
import { db, closeDb } from "./db/client.js";
import { buildApp } from "./server/app.js";
import { startWorker, stopWorker } from "./jobs/worker.js";
import { ensureRecurringJobs } from "./jobs/recurring.js";
import { startGmailPoller, stopGmailPoller } from "./channels/gmail/poller.js";
import { startShowingBotPolling, stopShowingBotPolling, registerShowingBotWebhook } from "./operator/poller.js";
import { scheduleStatusSync } from "./jobs/handlers/brokerbay-status-sync.js";
import { scheduleKeepalive } from "./jobs/handlers/brokerbay-keepalive.js";

const here = path.dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  const c = loadConfig(); // fail fast on bad .env

  // Migrations run on every boot — no separate deploy step for the operator.
  const migrationsFolder = path.resolve(here, "..", "drizzle");
  await migrate(db(), { migrationsFolder });
  console.log("[db] migrations applied");

  const app = await buildApp();
  await app.listen({ port: c.PORT, host: "0.0.0.0" });
  console.log(`[http] listening on :${c.PORT}`);

  startWorker();
  startGmailPoller();
  await ensureRecurringJobs();

  // @showing_ray_bot: long-poll by default; on a server with HTTPS, SHOWING_BOT_TRANSPORT=webhook.
  if (c.showingBotEnabled) {
    if (c.SHOWING_BOT_TRANSPORT === "webhook") {
      const url = await registerShowingBotWebhook().catch((err) => {
        console.error("[showing-bot] webhook registration failed:", (err as Error).message);
        return null;
      });
      if (url) console.log(`[showing-bot] webhook: ${url}`);
    } else {
      await startShowingBotPolling();
    }
  }
  // Always-on BrokerBay: stay signed in and watch for changes (live mode only for the keep-alive).
  await scheduleKeepalive(30_000);
  await scheduleStatusSync(60_000);

  if (!c.gmailEnabled) console.warn("[warn] Gmail/Calendar not configured — run `npm run auth:google` and fill in .env");
  if (c.highLevelEnabled && !c.HIGHLEVEL_WEBHOOK_SECRET) console.warn("[warn] HIGHLEVEL_WEBHOOK_SECRET missing: WhatsApp through HighLevel is off");
  if (!c.boosendEnabled) console.warn("[warn] Boosend not configured: lead replies on WhatsApp/Instagram are off");
  if (!c.ANTHROPIC_API_KEY && !c.MOCK_ANTHROPIC) {
    console.warn("[warn] ANTHROPIC_API_KEY missing — agent replies will fail until it is set");
  }

  const shutdown = async (signal: string) => {
    console.log(`[shutdown] ${signal}`);
    stopGmailPoller();
    stopShowingBotPolling();
    stopWorker();
    await app.close();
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
