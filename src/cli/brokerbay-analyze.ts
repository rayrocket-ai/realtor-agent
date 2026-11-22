/**
 * Turn a discovery recording into an endpoint catalogue.
 *   docs/brokerbay-api.md          shapes and names only — safe to commit / send to Claude
 *   <recording>/endpoints.json     redacted samples, stays local
 *
 *   npm run brokerbay:analyze                      # newest recording
 *   npm run brokerbay:analyze -- data/brokerbay/discovery/<time>
 */
import fs from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config.js";
import { brokerbayPaths } from "../channels/brokerbay/session.js";
import { catalogue, renderMarkdown, type FlowMarker, type Har } from "../discovery/har.js";

async function newestRecording(): Promise<string | null> {
  const root = brokerbayPaths().discoveryDir;
  const names = await fs.readdir(root).catch(() => [] as string[]);
  const sorted = names.sort().reverse();
  return sorted[0] ? path.join(root, sorted[0]) : null;
}

async function main(): Promise<void> {
  const c = loadConfig();
  const dir = process.argv[2] ? path.resolve(process.argv[2]) : await newestRecording();
  if (!dir) {
    console.error("No recording found. Run `npm run brokerbay:record` first.");
    process.exit(1);
  }
  const har = JSON.parse(await fs.readFile(path.join(dir, "session.har"), "utf8")) as Har;
  const flows = JSON.parse(await fs.readFile(path.join(dir, "flows.json"), "utf8").catch(() => "[]")) as FlowMarker[];
  const hosts = c.BROKERBAY_API_HOSTS.split(",").map((h) => h.trim()).filter(Boolean);
  const endpoints = catalogue(har, flows, hosts);

  const md = renderMarkdown(endpoints, { recordedAt: path.basename(dir), flows });
  await fs.mkdir("docs", { recursive: true });
  await fs.writeFile(path.join("docs", "brokerbay-api.md"), md);
  await fs.writeFile(path.join(dir, "endpoints.json"), JSON.stringify(endpoints, null, 2));
  await fs.chmod(path.join(dir, "endpoints.json"), 0o600).catch(() => {});

  const perFlow = new Map<string, number>();
  for (const e of endpoints) for (const f of e.flows.length ? e.flows : ["(unmarked)"]) perFlow.set(f, (perFlow.get(f) ?? 0) + 1);
  console.log(`Found ${endpoints.length} BrokerBay API endpoint(s) in ${har.log.entries.length} recorded requests.`);
  for (const [f, n] of perFlow) console.log(`  ${f}: ${n}`);
  if (!endpoints.length) {
    console.log(`\nNothing matched BROKERBAY_API_HOSTS=${c.BROKERBAY_API_HOSTS}. Open session.har in Chrome DevTools (Network → import) to see which host the app calls, then set that variable and rerun.`);
  }
  console.log(`\nWrote docs/brokerbay-api.md (safe to commit/share) and ${path.join(dir, "endpoints.json")} (local only).`);
  console.log("Read the doc once before sharing it; it should contain no names, phone numbers, or codes.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
