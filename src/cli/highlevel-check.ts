/**
 * "Is HighLevel ready for the agents?" Read-only.
 *   npm run highlevel:check
 *   docker compose exec app node dist/cli/highlevel-check.js
 */
import { loadConfig } from "../config.js";
import { checkHighLevel } from "../channels/highlevel/check.js";
import { closeDb } from "../db/client.js";

loadConfig();
const lines = await checkHighLevel();
for (const l of lines) console.log(`${l.ok ? "✓" : "✗"} ${l.text}`);
console.log(lines.every((l) => l.ok) ? "\nReady." : "\nNot ready: fix the lines marked ✗.");
console.log("Not checked here: sending a message and saving a note (those need edit permissions).");
process.exitCode = lines.every((l) => l.ok) ? 0 : 1;
await closeDb().catch(() => {});
