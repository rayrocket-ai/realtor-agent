/**
 * One-time (and whenever it expires) BrokerBay sign-in, done by a human.
 * Opens a visible browser at BrokerBay; you sign in through Honeywell/Supra SSO
 * (and MFA), then press Enter here. The session is saved to
 * BROKERBAY_DATA_DIR/state.json (readable only by you) and reused by the bot.
 *
 *   npm run brokerbay:login
 */
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "../config.js";
import { brokerbayPaths, isLoginUrl, openBrowserContext, saveStorageState } from "../channels/brokerbay/session.js";

async function main(): Promise<void> {
  const c = loadConfig();
  const { browser, context } = await openBrowserContext({ headless: false, useSavedLogin: false });
  const page = await context.newPage();
  await page.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});

  const rl = readline.createInterface({ input: stdin, output: stdout });
  console.log("\nA browser window opened at BrokerBay.");
  console.log("1. Sign in there (Honeywell/Supra SSO, plus the MFA code if asked).");
  console.log("2. Wait until you see your normal BrokerBay dashboard.");
  await rl.question("3. Come back here and press Enter to save the session… ");

  if (isLoginUrl(page.url())) {
    console.error(`\nThe window is still on a sign-in page (${new URL(page.url()).hostname}). Finish signing in, then run this again.`);
    rl.close();
    await browser.close();
    process.exit(1);
  }

  await saveStorageState(context);
  const { statePath } = brokerbayPaths();

  // Verify the saved state on its own, in a fresh context.
  await browser.close();
  const check = await openBrowserContext({ headless: true });
  const p2 = await check.context.newPage();
  await p2.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
  await p2.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  const ok = !isLoginUrl(p2.url());
  await check.browser.close();
  rl.close();

  if (!ok) {
    console.error(
      `\nSaved ${statePath}, but reopening it landed on a sign-in page. BrokerBay may keep the login in a way a saved session can't carry. Tell Claude; the bot would then need to keep one browser window open instead.`,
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
