/**
 * Real-browser test of the always-on BrokerBay session against a fake BrokerBay
 * (edge.brokerbay.com) and a fake Honeywell sign-in (auth.brokerbay.com):
 * email → password → one-time code → app. Skipped when no Chromium is installed.
 */
import { existsSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { BrowserContext } from "playwright-core";

const CHROME = ["/opt/pw-browsers/chromium-1243/chrome-linux64/chrome", process.env.BROWSER_EXECUTABLE_PATH ?? ""].find((p) => p && existsSync(p));
const tmp = mkdtempSync(path.join(os.tmpdir(), "bb-profile-"));
Object.assign(process.env, {
  BROKERBAY_MODE: "live",
  BROKERBAY_EMAIL: "ray@example.com",
  BROKERBAY_PASSWORD: "correct-horse",
  BROKERBAY_DATA_DIR: tmp,
  BROWSER_EXECUTABLE_PATH: CHROME ?? "",
  BROWSER_HEADLESS: "true",
});

const { UiBrokerBayClient } = await import("./live.js");
const { BrokerBaySession } = await import("./session.js");

let serverLogins = 0;
let codeRequests = 0;

const APP = `<!doctype html><html><body>
<header><input placeholder="Search listings or agents... (Shift + Enter)"></header>
<aside><nav>
  <a href="#/brokerage">Brokerage</a><a href="#/dashboard">Dashboard</a><a href="#/lockboxes">Lockboxes</a>
  <a href="#/activities">My Activities</a><a href="#/my_business/showings/buyer">Showings</a><a href="#/contacts">Contacts</a>
</nav></aside><main id="m">Home</main>
<script>
  async function load() {
    const h = location.hash;
    if (h.includes("showings/buyer")) await fetch("https://api.brokerbay.com/v2/appointments?side=buyer").then(r => r.json());
    if (h.includes("showings/seller")) await fetch("https://api.brokerbay.com/v2/appointments?side=seller").then(r => r.json());
    if (h.includes("lockboxes")) await fetch("https://api.brokerbay.com/v2/lockboxes").then(r => r.json());
    document.getElementById("m").textContent = h || "Home";
  }
  window.addEventListener("hashchange", load); load();
</script></body></html>`;

const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const json = (data: unknown) => ({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "https://edge.brokerbay.com" }, body: JSON.stringify(data) });

async function fakeBrokerBay(ctx: BrowserContext): Promise<void> {
  await ctx.route(/^(?!https:\/\/(edge|auth|api)\.brokerbay\.com\/).*/, (route) => route.abort());
  await ctx.route("https://edge.brokerbay.com/**", async (route) => {
    const cookies = await ctx.cookies("https://edge.brokerbay.com");
    if (!cookies.some((c) => c.name === "bb" && c.value === "1")) {
      return route.fulfill({ contentType: "text/html", body: page(`<script>location.replace("https://auth.brokerbay.com/login")</script>`) });
    }
    return route.fulfill({ contentType: "text/html", body: APP });
  });
  await ctx.route("https://auth.brokerbay.com/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/login")
      return route.fulfill({ contentType: "text/html", body: page(`<form onsubmit="event.preventDefault();location.href='/password?e='+encodeURIComponent(document.querySelector('input').value)"><input type="email" name="email"><button type="submit">Continue</button></form>`) });
    if (u.pathname === "/password")
      return route.fulfill({ contentType: "text/html", body: page(`<p>Honeywell</p><form onsubmit="event.preventDefault();location.href=document.querySelector('input').value==='correct-horse'?'/code':'/bad'"><input type="password"><button type="submit">Sign in</button></form>`) });
    if (u.pathname === "/bad") return route.fulfill({ contentType: "text/html", body: page(`<p>Incorrect password. Please try again.</p><input type="password">`) });
    if (u.pathname === "/code") {
      codeRequests++;
      return route.fulfill({ contentType: "text/html", body: page(`<form onsubmit="event.preventDefault();if(document.querySelector('input').value==='123456'){document.cookie='bb=1; domain=.brokerbay.com; path=/; max-age=86400';location.href='https://edge.brokerbay.com/'}"><input autocomplete="one-time-code"><button type="submit">Verify</button></form>`) });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  await ctx.route("https://api.brokerbay.com/**", (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("/lockboxes")) return route.fulfill(json({ lockboxes: [{ serial: "SUPRA-7781", listing: "33 Valleyford Avenue", status: "assigned" }] }));
    const side = u.searchParams.get("side");
    const soon = Date.now() + 2 * 86_400_000;
    return route.fulfill(
      json({
        data: [
          side === "buyer"
            ? { _id: "S1", startTime: new Date(soon).toISOString(), endTime: new Date(soon + 1_800_000).toISOString(), status: "Pending", listing: { _id: "L1", address: { full: "12 Main St, Vaughan" } } }
            : { _id: "IN1", startTime: new Date(soon).toISOString(), duration: 30, status: "Awaiting Approval", listing: { _id: "M1", address: { full: "33 Valleyford Avenue" } }, showingAgent: { firstName: "Kirby", lastName: "Chan", phone: "416-555-0199" } },
        ],
      }),
    );
  });
  ctx.on("request", (r) => {
    if (r.url().startsWith("https://auth.brokerbay.com/password")) serverLogins++;
  });
}

function client(profile: string, fetchCode = async () => "123456") {
  const session = new BrokerBaySession({ profileDir: profile, onContext: fakeBrokerBay });
  return { session, bb: new UiBrokerBayClient(session, undefined, fetchCode) };
}

const sessions: Array<{ reset(): Promise<void> }> = [];
afterEach(async () => {
  for (const s of sessions.splice(0)) await s.reset();
});
afterAll(async () => {
  for (const s of sessions) await s.reset();
});

describe.skipIf(!CHROME)("always-on BrokerBay session (real Chromium, fake BrokerBay)", () => {
  const profile = path.join(tmp, "profile-a");

  it("signs itself in: email → Honeywell password → one-time code → app", async () => {
    const { session, bb } = client(profile);
    sessions.push(session);
    expect(await bb.ensureLoggedIn()).toEqual({ status: "ready" });
    expect(bb.lastLogin).toMatchObject({ ok: true, steps: ["email", "password", "code-requested", "code"] });
  }, 60_000);

  it("reads buyer and seller showings from the data the app loads", async () => {
    const { session, bb } = client(profile);
    sessions.push(session);
    const mine = await bb.listMyShowings(new Date(), new Date(Date.now() + 7 * 86_400_000));
    expect(mine).toEqual([expect.objectContaining({ brokerbayRef: "S1", address: "12 Main St, Vaughan", status: "requested" })]);
    const incoming = await bb.listIncomingShowings(new Date(), new Date(Date.now() + 7 * 86_400_000));
    expect(incoming[0]).toMatchObject({ brokerbayRef: "IN1", agentName: "Kirby Chan", agentPhone: "416-555-0199", status: "requested" });
    await session.reset();
  }, 60_000);

  it("reopens the same profile already signed in (no new login), and reads a screen by its menu label", async () => {
    const before = serverLogins;
    const { session, bb } = client(profile);
    sessions.push(session);
    expect(await bb.ensureLoggedIn()).toEqual({ status: "ready" });
    expect(serverLogins).toBe(before);
    const read = await bb.readSection("lockboxes");
    expect(read.digest).toContain("SUPRA-7781");
    await session.reset();
  }, 60_000);

  it("heals mid-operation when BrokerBay drops the session", async () => {
    const { session, bb } = client(profile);
    sessions.push(session);
    const page = await session.page();
    await page.context().clearCookies();
    const mine = await bb.listMyShowings(new Date(), new Date(Date.now() + 7 * 86_400_000));
    expect(mine).toHaveLength(1);
    expect(bb.lastLogin?.ok).toBe(true);
    await session.reset();
  }, 90_000);

  it("stops after a refused password instead of retrying into a lockout", async () => {
    process.env.BROKERBAY_PASSWORD = "wrong";
    const { config } = await import("../../config.js");
    (config() as { BROKERBAY_PASSWORD: string }).BROKERBAY_PASSWORD = "wrong";
    const { session, bb } = client(path.join(tmp, "profile-b"));
    sessions.push(session);
    const first = await bb.ensureLoggedIn();
    expect(first.status).toBe("needs_login");
    expect((first as { message: string }).message).toMatch(/Incorrect password/);
    const attempts = serverLogins;
    const second = await bb.ensureLoggedIn();
    expect(second.status).toBe("needs_login");
    expect(serverLogins).toBe(attempts); // no second attempt
    (config() as { BROKERBAY_PASSWORD: string }).BROKERBAY_PASSWORD = "correct-horse";
  }, 60_000);
});
