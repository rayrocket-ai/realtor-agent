/**
 * Selector calibration for the live BrokerBay client. Signs in through PropTx
 * (prompting for the one-time authorization code in the terminal), searches for
 * a listing, opens the booking screen, and writes screenshots + HTML dumps to
 * BROWSER_PROFILE_DIR/debug at each step, printing the buttons/inputs it sees.
 *
 * Usage:
 *   BROKERBAY_MODE=live npm run brokerbay:probe -- "N1234567"
 *   BROKERBAY_MODE=live BROWSER_HEADLESS=false npm run brokerbay:probe -- "12 Main St"
 */
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "../config.js";
import { LiveBrokerBayClient } from "../channels/brokerbay/live.js";

async function main(): Promise<void> {
  const c = loadConfig({ ...process.env, BROKERBAY_MODE: "live" });
  const query = process.argv.slice(2).join(" ").trim();
  const client = new LiveBrokerBayClient();
  const rl = readline.createInterface({ input: stdin, output: stdout });

  let state = await client.ensureLoggedIn();
  while (state.status === "needs_code") {
    const code = await rl.question(`${state.prompt}\nAuthorization code: `);
    state = await client.submitLoginCode(code);
  }
  if (state.status === "error") {
    console.error(`Login failed: ${state.message}`);
    await client.close();
    process.exit(1);
  }
  console.log("✅ Logged in. Dump:", await client.probe("logged-in"));
  await describePage(client);

  if (query) {
    const listings = await client.findListing(query).catch((err) => {
      console.error("findListing failed:", (err as Error).message);
      return [];
    });
    console.log("Listings:", JSON.stringify(listings, null, 2));
    console.log("Dump:", await client.probe("listing"));
    await describePage(client);

    if (listings[0]) {
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: c.TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(
        new Date(Date.now() + 24 * 3_600_000),
      );
      const avail = await client.getAvailability(listings[0].ref, today).catch((err) => {
        console.error("getAvailability failed:", (err as Error).message);
        return null;
      });
      console.log("Availability for tomorrow:", JSON.stringify(avail, null, 2));
      console.log("Dump:", await client.probe("booking"));
      await describePage(client);
    }
  }

  console.log(`\nIf a step failed, open the .png/.html dumps under ${c.BROWSER_PROFILE_DIR}/debug and set BROKERBAY_SELECTORS_JSON in .env to override the locators in src/channels/brokerbay/live.ts.`);
  rl.close();
  await client.close();
}

async function describePage(client: LiveBrokerBayClient): Promise<void> {
  const page = await client.currentPage();
  console.log("URL:", page.url());
  const items = await page
    .locator("button, a, input, select, textarea, [role=button], [role=option]")
    .evaluateAll((els) =>
      els.slice(0, 80).map((el) => {
        const attr = (name: string) => el.getAttribute(name);
        return [
          el.tagName.toLowerCase(),
          attr("type") ? `type=${attr("type")}` : "",
          attr("name") ? `name=${attr("name")}` : "",
          attr("placeholder") ? `placeholder="${attr("placeholder")}"` : "",
          attr("aria-label") ? `aria-label="${attr("aria-label")}"` : "",
          attr("class") ? `class="${String(attr("class")).slice(0, 60)}"` : "",
          `"${(el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 50)}"`,
        ]
          .filter(Boolean)
          .join(" ");
      }),
    )
    .catch(() => []);
  for (const line of items) console.log("  ", line);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
