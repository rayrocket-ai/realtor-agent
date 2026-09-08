/**
 * Talk to the showing-booking agent from the terminal (chat key "cli" — the
 * conversation persists between runs, just like a Telegram thread).
 *
 *   BROKERBAY_MODE=mock npm run showing-agent -- "book 12 Busy St and 45 Morning Ave tomorrow 1pm"
 *   npm run showing-agent -- "yes, book them"
 *   npm run showing-agent -- --reset        # forget the CLI conversation
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "../config.js";
import { db, closeDb, schema } from "../db/client.js";
import { runShowingAgentTurn } from "../showing-agent/loop.js";

async function main(): Promise<void> {
  loadConfig();
  const here = path.dirname(fileURLToPath(import.meta.url));
  await migrate(db(), { migrationsFolder: path.resolve(here, "..", "..", "drizzle") });

  const args = process.argv.slice(2);
  if (args.includes("--reset")) {
    await db().delete(schema.operatorMessages).where(eq(schema.operatorMessages.chatKey, "cli"));
    console.log("CLI conversation cleared.");
    await closeDb();
    return;
  }
  const text = args.join(" ").trim();
  if (!text) {
    console.error('Usage: npm run showing-agent -- "book N1234567 Saturday 2pm"');
    process.exit(1);
  }
  try {
    const result = await runShowingAgentTurn("cli", text);
    console.log(`\n${result.output}\n\n(${result.toolCalls} tool call${result.toolCalls === 1 ? "" : "s"})`);
  } catch (err) {
    console.error("Turn failed:", err);
  }
  await closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
