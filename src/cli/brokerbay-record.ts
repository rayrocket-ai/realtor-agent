/**
 * Phase 0 discovery: record BrokerBay's own network calls while you do each
 * task once by hand. Produces a HAR (network log), a Playwright trace (DOM
 * snapshots + screenshots, for UI fallbacks), and flows.json (when each task
 * started and ended). Everything stays in BROKERBAY_DATA_DIR/discovery/<time>/
 * and is gitignored: the HAR contains your session, so never share it.
 * Afterwards run `npm run brokerbay:analyze` to get a shareable summary.
 *
 *   npm run brokerbay:record                 # all flows
 *   npm run brokerbay:record -- book_showing book_tour   # only some
 */
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadConfig } from "../config.js";
import { brokerbayPaths, isLoginUrl, openPersistentContext } from "../channels/brokerbay/session.js";
import type { FlowMarker } from "../discovery/har.js";

export const DISCOVERY_FLOWS: Array<{ id: string; what: string }> = [
  { id: "search_listing", what: "Use the top bar \"Search listings or agents\" to find a listing by MLS number, then by address, and open it." },
  { id: "view_availability", what: "On that listing, open the booking screen and look at the available (light green) dates and times. Don't book yet." },
  { id: "book_showing", what: "Book one real showing you actually want (Buyer/Broker, pick date/time/duration, Book Showing). You can cancel it afterwards." },
  { id: "view_confirmation", what: "Open your Showings tab and click into that booking to see its status and access instructions." },
  { id: "cancel_showing", what: "Cancel or reschedule a showing you booked (skip if you don't want to)." },
  { id: "book_tour", what: "Build a tour with 2–3 listings, use 'optimize route', and save it (cancel later if needed)." },
  { id: "my_listing_showings", what: "Open one of YOUR listings and view its showing requests. Approve, deny, or suggest a time on one if there's a real one." },
  { id: "my_listing_settings", what: "On your listing, open the showing settings (duration, overlap, auto-confirm, availability, lockbox/access, contacts). Look; save only if you meant to change something." },
  { id: "message_agents", what: "Open Message Agents on your listing and get as far as the template preview. Only press Send if you really mean to." },
  { id: "register_offer", what: "Open Register Offer on a listing and look at the form. Only submit a real offer." },
  { id: "view_feedback", what: "Open feedback for one of your listings and look at the responses." },
  { id: "tour_menu", what: "Click through the left menu once: Brokerage (Listings, Open Houses, Haves / Wants), Dashboard, Lockboxes, My Activities, Showings, My Favorites, Analytics, Contacts, plus the bell and chat icons." },
];

async function main(): Promise<void> {
  const c = loadConfig();
  const only = process.argv.slice(2);
  const flows = only.length ? DISCOVERY_FLOWS.filter((f) => only.includes(f.id)) : DISCOVERY_FLOWS;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = path.join(brokerbayPaths().discoveryDir, stamp);
  await fs.mkdir(dir, { recursive: true });

  // Separate profile so recording never disturbs the bot; sign in once in this window if asked.
  const context = await openPersistentContext({
    headless: false,
    recordHarPath: path.join(dir, "session.har"),
    profileDir: path.join(brokerbayPaths().dataDir, "discovery-profile"),
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  const rlLogin = readline.createInterface({ input: stdin, output: stdout });
  if (isLoginUrl(page.url())) {
    await rlLogin.question("Sign in to BrokerBay in the window (Honeywell email + password), then press Enter… ");
  }
  rlLogin.close();

  const rl = readline.createInterface({ input: stdin, output: stdout });
  const markers: FlowMarker[] = [];
  console.log(`\nRecording into ${dir}`);
  console.log("For each task: press Enter, do it in the browser window, then press Enter again. Type s + Enter to skip.\n");
  for (const [i, f] of flows.entries()) {
    console.log(`(${i + 1}/${flows.length}) ${f.id}: ${f.what}`);
    const go = (await rl.question("   Enter to start, s to skip: ")).trim().toLowerCase();
    if (go === "s") continue;
    const startedAt = new Date().toISOString();
    await rl.question("   …recording. Enter when done: ");
    markers.push({ flow: f.id, startedAt, endedAt: new Date().toISOString() });
    await fs.writeFile(path.join(dir, "flows.json"), JSON.stringify(markers, null, 2));
  }
  rl.close();

  await context.tracing.stop({ path: path.join(dir, "trace.zip") });
  await context.close(); // flushes the HAR
  await fs.writeFile(path.join(dir, "flows.json"), JSON.stringify(markers, null, 2));
  for (const f of ["session.har", "trace.zip", "flows.json"]) await fs.chmod(path.join(dir, f), 0o600).catch(() => {});

  console.log(`\n✅ Recorded ${markers.length} flow(s).`);
  console.log(`Next: npm run brokerbay:analyze -- "${dir}"`);
  console.log("Do NOT share session.har or trace.zip: they contain your login. The analyze step makes a safe summary.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
