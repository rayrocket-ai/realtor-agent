/**
 * Manual BrokerBay sign-in, the fallback when automatic sign-in isn't set up
 * (BROKERBAY_EMAIL / BROKERBAY_PASSWORD) or fails. Opens a visible browser on the
 * bot's own profile; you sign in, then press Enter here. Stop the bot first:
 * only one process can use the profile at a time.
 *
 *   npm run brokerbay:login
 */
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "../config.js";
import { brokerbayPaths, isLoginUrl, openPersistentContext, saveStorageState } from "../channels/brokerbay/session.js";

async function main(): Promise<void> {
  const c = loadConfig();
  const context = await openPersistentContext({ headless: false });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});

  const rl = readline.createInterface({ input: stdin, output: stdout });
  console.log("\nA browser window opened at BrokerBay.");
  console.log("1. Sign in there (Honeywell/Supra SSO, plus the MFA code if asked).");
  console.log("2. Wait until you see your normal BrokerBay dashboard.");
  await rl.question("3. Come back here and press Enter to save the session… ");

  if (isLoginUrl(page.url())) {
    console.error(`\nThe window is still on a sign-in page (${new URL(page.url()).hostname}). Finish signing in, then run this again.`);
    rl.close();
    await context.close();
    process.exit(1);
  }

  await saveStorageState(context);
  const { statePath } = brokerbayPaths();

  // Verify by reopening the profile headless.
  await context.close();
  const check = await openPersistentContext({ headless: true });
  const p2 = check.pages()[0] ?? (await check.newPage());
  await p2.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
  await p2.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  const ok = !isLoginUrl(p2.url());
  await check.close();
  rl.close();

  if (!ok) {
    console.error(
      `\nReopening the profile landed on a sign-in page. Set BROKERBAY_EMAIL / BROKERBAY_PASSWORD so the bot can sign itself in.`,
    );
    process.exit(1);
  }
  console.log(`\n✅ BrokerBay session saved to ${statePath} and verified.`);
  console.log("Keep that file private: it works like a password until BrokerBay expires it.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
