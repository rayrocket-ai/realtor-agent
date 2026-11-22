/**
 * Talk to the showing bot from the terminal (chat key "cli"; the conversation
 * persists between runs like a Telegram thread).
 *
 *   npm run showing-agent -- "N1234567 and 12 Busy St tomorrow 1pm for the Smiths"
 *   npm run showing-agent -- --confirm <action id>    # same as tapping Confirm
 *   npm run showing-agent -- --cancel <action id>
 *   npm run showing-agent -- --reset                  # forget the CLI conversation
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "../config.js";
import { db, closeDb, schema } from "../db/client.js";
import { runShowingAgentTurn } from "../showing-agent/loop.js";
import { confirmAndExecute, decideAction } from "../showing-agent/actions.js";
import { getAction } from "../showing-agent/store.js";

async function main(): Promise<void> {
  loadConfig();
  const here = path.dirname(fileURLToPath(import.meta.url));
  await migrate(db(), { migrationsFolder: path.resolve(here, "..", "..", "drizzle") });

  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? (args[i + 1] ?? "") : null;
  };
  try {
    if (args.includes("--reset")) {
      await db().delete(schema.operatorMessages).where(eq(schema.operatorMessages.chatKey, "cli"));
      console.log("CLI conversation cleared.");
      return;
    }
    const confirmId = flag("--confirm");
    const cancelId = flag("--cancel");
    if (confirmId !== null) {
      const report = await confirmAndExecute(confirmId, "cli", "cli");
      console.log(report.text);
      return;
    }
    if (cancelId !== null) {
      console.log((await decideAction(cancelId, "cancel", "cli", "cli")).message);
      return;
    }
    const text = args.join(" ").trim();
    if (!text) {
      console.error('Usage: npm run showing-agent -- "N1234567 Saturday 2pm for the Smiths"');
      process.exitCode = 1;
      return;
    }
    const result = await runShowingAgentTurn("cli", text);
    console.log(`\n${result.output}\n`);
    for (const id of result.proposedActionIds) {
      const a = await getAction(id);
      if (!a) continue;
      console.log(`${"-".repeat(60)}\n${a.summary}\n\nConfirm: npm run showing-agent -- --confirm ${a.id}\nCancel:  npm run showing-agent -- --cancel ${a.id}\n`);
    }
  } finally {
    await closeDb();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
