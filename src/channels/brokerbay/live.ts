/**
 * UI fallback for BrokerBay: drives the web app with label/role-based locators
 * on the shared, hand-signed-in browser session (session.ts). Used for
 * operations the discovery recording hasn't mapped to BrokerBay's own API yet.
 *
 * The locators were written from BrokerBay's documented booking flow (search →
 * listing → Book Showing → appointment type → date → time → duration → Book)
 * and have NOT been checked against the live site. The discovery recording's
 * trace.zip shows the real DOM; override any locator with BROKERBAY_SELECTORS_JSON.
 * Every failed step leaves a screenshot + HTML in BROKERBAY_DATA_DIR/debug.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright-core";
import { config } from "../../config.js";
import { localWallTimeToUtc } from "./parse.js";
import type { TimeWindow } from "../../showings/scheduler.js";
import { BrokerBayNotDiscovered, BrokerBayNotVerified, BrokerBaySessionExpired } from "./errors.js";
import { brokerbayPaths, isLoginUrl, sharedBrokerBaySession, type BrokerBaySession } from "./session.js";
import { autoLogin } from "./login.js";
import { digestJson, extractShowings, type ExtractedShowing } from "./extract.js";
import { redact } from "../../discovery/har.js";
import {
  blankListing,
  parseMaxDurationMinutes,
  parseNoticeMinutes,
  type BrokerBayClient,
  type BrokerBayListing,
  type BrokerBaySection,
  type DayAvailability,
  type IncomingShowing,
  type ListingSettings,
  type ListingSettingsPatch,
  type LoginState,
  type MyListing,
  type MyShowing,
  type SectionRead,
  type ShowingResponse,
  type ShowingRequestInput,
  type ShowingRequestOutcome,
} from "./client.js";

export interface Selectors {
  bbLoggedInMarker: string;
  loginEmail: string;
  loginPassword: string;
  loginCode: string;
  loginSubmit: string;
  loginHoneywellChoice: string;
  loginErrorPattern: string;
  /** Sidebar link by its label; {label} is replaced. */
  navItem: string;
  /** A tab inside a page by its label; {label} is replaced. */
  tabItem: string;
  notificationsButton: string;
  bbSearch: string;
  bbSearchResult: string;
  bbListingAddress: string;
  bbListingAgent: string;
  bbListingInstructions: string;
  bbBookButton: string;
  bbAppointmentType: string;
  bbDateInput: string;
  bbCalendarDay: string; // {day} is replaced with the day number
  bbCalendarNext: string;
  bbCalendarHeader: string;
  bbTimeSlot: string;
  bbSlotDisabledPattern: string; // regex on class/aria attributes meaning "not available"
  bbDurationSelect: string;
  bbNotes: string;
  bbClientName: string;
  bbSubmit: string;
  bbConfirmation: string;
  bbNotVerifiedPattern: string; // regex on page text
  bbCancelButton: string;
  bbCancelConfirm: string;
}

export const DEFAULT_SELECTORS: Selectors = {
  // From the real app: the top search bar says "Search listings or agents…", the sidebar has "My Activities" and "Lockboxes".
  bbLoggedInMarker: 'input[placeholder*="Search listings or agents" i], a:has-text("My Activities"), a:has-text("Lockboxes")',
  loginEmail: 'input[type="email"], input[autocomplete="username"], input[name*="email" i], input[id*="email" i], input[name*="user" i]',
  loginPassword: 'input[type="password"]',
  loginCode: 'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="code" i], input[id*="code" i], input[placeholder*="code" i]',
  loginSubmit: 'button[type="submit"], input[type="submit"], button:has-text("Continue"), button:has-text("Next"), button:has-text("Sign in"), button:has-text("Sign In"), button:has-text("Log in"), button:has-text("Login"), button:has-text("Verify")',
  loginHoneywellChoice: 'button:has-text("Honeywell"), a:has-text("Honeywell"), button:has-text("Supra"), a:has-text("Supra")',
  loginErrorPattern: "(incorrect|invalid|wrong) (e-?mail|password|credentials|username|code)|account (is |has been )?(locked|disabled|suspended)|too many (failed )?attempts",
  navItem: 'nav a:has-text("{label}"), aside a:has-text("{label}"), [class*="sidebar" i] a:has-text("{label}"), [class*="menu" i] a:has-text("{label}"), a:text-is("{label}")',
  tabItem: '[role="tab"]:has-text("{label}"), a:text-is("{label}"), button:text-is("{label}"), li:text-is("{label}")',
  notificationsButton: '[aria-label*="notification" i], button:has([class*="bell" i]), [class*="notification" i] button, [class*="notification" i] a',
  bbSearch: 'input[placeholder*="Search listings or agents" i], input[placeholder*="search" i], input[aria-label*="search" i], input[type="search"]',
  bbSearchResult: '[role="option"], [role="listbox"] li, [class*="result" i] a, [class*="result" i] li, [class*="suggestion" i] li',
  bbListingAddress: 'h1, [class*="address" i]',
  bbListingAgent: '[class*="agent" i]',
  bbListingInstructions: '[class*="instruction" i], [class*="remark" i], [class*="requirement" i]',
  bbBookButton: 'button:has-text("Book Showing"), a:has-text("Book Showing"), button:has-text("Book"), a:has-text("Book"), button:has-text("Schedule"), a:has-text("Schedule")',
  bbAppointmentType: 'select[name*="type" i], select[aria-label*="appointment" i], [role="combobox"][aria-label*="type" i]',
  bbDateInput: 'input[type="date"], input[placeholder*="date" i], input[aria-label*="date" i]',
  bbCalendarDay: '[role="gridcell"]:not([aria-disabled="true"]):text-is("{day}"), button:not([disabled]):text-is("{day}"), td:not(.disabled):text-is("{day}")',
  bbCalendarNext: 'button[aria-label*="next" i], button:has-text("›"), button:has-text(">"), button:has-text("Next")',
  bbCalendarHeader: '[class*="calendar" i] [class*="header" i], [class*="month" i], [class*="picker" i] h2, [class*="picker" i] h3',
  bbTimeSlot: 'button:text-matches("^\\\\s*\\\\d{1,2}:\\\\d{2}\\\\s*(AM|PM|am|pm)?\\\\s*$"), [role="option"]:text-matches("^\\\\s*\\\\d{1,2}:\\\\d{2}\\\\s*(AM|PM|am|pm)?\\\\s*$"), [class*="slot" i]:text-matches("\\\\d{1,2}:\\\\d{2}")',
  bbSlotDisabledPattern: "disabled|unavailable|booked|blocked|taken|inactive|grey|gray|closed",
  bbDurationSelect: 'select[name*="duration" i], select[aria-label*="duration" i], select:has(option:text-matches("min"))',
  bbNotes: 'textarea, input[name*="note" i], input[placeholder*="note" i], input[placeholder*="message" i]',
  bbClientName: 'input[name*="client" i], input[placeholder*="client" i], input[name*="buyer" i], input[placeholder*="buyer" i]',
  bbSubmit: 'button:has-text("Book Showing"), button:has-text("Request"), button:has-text("Book"), button:has-text("Submit"), button:has-text("Confirm")',
  bbConfirmation: ':text-matches("request(ed)? (has been )?(sent|submitted)|confirmed|booked|success", "i")',
  bbNotVerifiedPattern: "not (yet )?verified|unverified|verification (is )?required|verify your account",
  bbCancelButton: 'button:has-text("Cancel Showing"), button:has-text("Cancel Appointment"), button:has-text("Cancel")',
  bbCancelConfirm: 'button:has-text("Yes"), button:has-text("Confirm"), button:has-text("Cancel Showing")',
};

export function loadSelectors(json: string): Selectors {
  if (!json.trim()) return DEFAULT_SELECTORS;
  try {
    return { ...DEFAULT_SELECTORS, ...(JSON.parse(json) as Partial<Selectors>) };
  } catch (err) {
    throw new Error(`BROKERBAY_SELECTORS_JSON is not valid JSON: ${(err as Error).message}`);
  }
}

/** Parse "2:30 PM" / "14:30" into wall-clock minutes since midnight. */
export function parseClockMinutes(text: string): number | null {
  const m = text.trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM|am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ap = m[3]?.toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Merge consecutive slots (wall-clock minutes) into contiguous windows on `date`. */
export function slotsToWindows(date: string, slotsMin: number[], slotLenMin: number, timeZone: string): TimeWindow[] {
  const sorted = [...new Set(slotsMin)].sort((a, b) => a - b);
  const [y, mo, d] = date.split("-").map(Number);
  const at = (mins: number) =>
    localWallTimeToUtc(new Date(Date.UTC(y!, mo! - 1, d!, Math.floor(mins / 60), mins % 60)), timeZone);
  const out: TimeWindow[] = [];
  let start: number | null = null;
  let prev: number | null = null;
  for (const s of sorted) {
    if (start === null) start = s;
    else if (prev !== null && s - prev > slotLenMin) {
      out.push({ start: at(start), end: at(prev + slotLenMin) });
      start = s;
    }
    prev = s;
  }
  if (start !== null && prev !== null) out.push({ start: at(start), end: at(prev + slotLenMin) });
  return out;
}

/** Infer the slot length from the spacing between consecutive slot times. */
export function inferSlotLength(slotsMin: number[]): number {
  const sorted = [...new Set(slotsMin)].sort((a, b) => a - b);
  const gaps = sorted.slice(1).map((v, i) => v - sorted[i]!).filter((g) => g > 0);
  if (!gaps.length) return 15;
  const counts = new Map<number, number>();
  for (const g of gaps) counts.set(g, (counts.get(g) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

function wallDateParts(d: Date, timeZone: string): { date: string; minutes: number; day: number; monthLabel: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const v = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return {
    date: `${v("year")}-${v("month")}-${v("day")}`,
    minutes: (Number(v("hour")) % 24) * 60 + Number(v("minute")),
    day: Number(v("day")),
    monthLabel: new Intl.DateTimeFormat("en-US", { timeZone, month: "long", year: "numeric" }).format(d),
  };
}

const notOk = (message: string): ShowingRequestOutcome => ({
  ok: false,
  status: "requested",
  brokerbayRef: null,
  lockboxCode: null,
  accessInstructions: null,
  message,
});

/** How to reach each section: a known route, or the sidebar label (+ tab) seen in the real app. */
export const SECTION_NAV: Record<BrokerBaySection, { route?: string; label?: string; tab?: string }> = {
  dashboard: { label: "Dashboard" },
  brokerage: { label: "Brokerage", tab: "Listings" },
  open_houses: { label: "Brokerage", tab: "Open Houses" },
  haves_wants: { label: "Brokerage", tab: "Haves / Wants" },
  lockboxes: { label: "Lockboxes" },
  activities: { label: "My Activities" },
  showings_buyer: { route: "#/my_business/showings/buyer", label: "Showings" },
  showings_seller: { route: "#/my_business/showings/seller", label: "Showings" },
  favorites: { label: "My Favorites" },
  analytics: { label: "Analytics" },
  contacts: { label: "Contacts" },
  notifications: {},
};

function sectionNav(section: BrokerBaySection): { route?: string; label?: string; tab?: string } {
  const base = SECTION_NAV[section];
  const json = config().BROKERBAY_ROUTES_JSON.trim();
  if (!json) return base;
  try {
    const routes = JSON.parse(json) as Record<string, string>;
    return routes[section] ? { ...base, route: routes[section] } : base;
  } catch {
    return base;
  }
}

function apiHosts(): string[] {
  return config().BROKERBAY_API_HOSTS.split(",").map((h) => h.trim()).filter(Boolean);
}

export interface CapturedPayload {
  url: string;
  json: unknown;
}

export interface LastLogin {
  at: string;
  ok: boolean;
  reason: string | null;
  steps: string[];
}

const MIN_LOGIN_GAP_MS = 2 * 60_000;

export class UiBrokerBayClient implements BrokerBayClient {
  private readonly sel: Selectors;
  /** Set after a refused password / locked account: no more attempts until the bot restarts with fixed credentials. */
  private fatalLogin: string | null = null;
  private lastLoginAttempt = 0;
  lastLogin: LastLogin | null = null;

  constructor(
    private readonly session: BrokerBaySession = sharedBrokerBaySession(),
    selectors?: Selectors,
    private readonly fetchCode: (since: Date) => Promise<string | null> = async (since) =>
      (await import("../../showing-agent/login-code.js")).waitForLoginCode(since),
  ) {
    this.sel = selectors ?? loadSelectors(config().BROKERBAY_SELECTORS_JSON);
  }

  capabilities(): { listingWrites: boolean } {
    return { listingWrites: false };
  }

  private async visible(page: Page, selector: string, timeout = 2_500): Promise<Locator | null> {
    const loc = page.locator(selector).first();
    try {
      await loc.waitFor({ state: "visible", timeout });
      return loc;
    } catch {
      return null;
    }
  }

  private async fail(step: string, message: string): Promise<never> {
    const where = await this.session.dump(step);
    throw new Error(`BrokerBay ${step}: ${message} (screenshot: ${where}.png)`);
  }

  /** Throw the right typed error when BrokerBay bounced us to sign-in or blocks an unverified account. */
  private async guard(page: Page): Promise<void> {
    if (isLoginUrl(page.url())) throw new BrokerBaySessionExpired();
    const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
    if (new RegExp(this.sel.bbNotVerifiedPattern, "i").test(body)) throw new BrokerBayNotVerified();
  }

  private async inApp(page: Page): Promise<boolean> {
    return !isLoginUrl(page.url()) && Boolean(await this.visible(page, this.sel.bbLoggedInMarker, 6_000));
  }

  /** Sign in by itself (Honeywell email + password; code from Gmail/text/chat if asked). Caller holds the lock. */
  private async heal(page: Page): Promise<{ ok: boolean; reason: string | null }> {
    const c = config();
    if (!c.brokerbayAutoLogin) return { ok: false, reason: "Automatic sign-in isn't set up (BROKERBAY_EMAIL / BROKERBAY_PASSWORD)." };
    if (this.fatalLogin) return { ok: false, reason: this.fatalLogin };
    if (Date.now() - this.lastLoginAttempt < MIN_LOGIN_GAP_MS) return { ok: false, reason: "A sign-in attempt just failed; waiting before trying again." };
    this.lastLoginAttempt = Date.now();
    const res = await autoLogin(page, this.sel, {
      appUrl: c.BROKERBAY_URL,
      email: c.BROKERBAY_EMAIL,
      password: c.BROKERBAY_PASSWORD,
      fetchCode: this.fetchCode,
    });
    this.lastLogin = { at: new Date().toISOString(), ok: res.ok, reason: res.ok ? null : res.reason, steps: res.steps };
    if (res.ok) {
      await this.session.backup();
      console.log(`[brokerbay] signed in automatically (${res.steps.join(" → ") || "session still valid"})`);
      return { ok: true, reason: null };
    }
    if (res.fatal) this.fatalLogin = res.reason;
    const where = await this.session.dump("auto-login");
    return { ok: false, reason: `${res.reason} (screenshot: ${where}.png)` };
  }

  /** Run an operation; if BrokerBay sent us to sign-in, sign back in and run it once more. */
  private withSession<T>(fn: (page: Page) => Promise<T>): Promise<T> {
    return this.session.lock.run(async () => {
      const page = await this.session.page();
      try {
        return await fn(page);
      } catch (err) {
        if (!(err instanceof BrokerBaySessionExpired)) throw err;
        const healed = await this.heal(page);
        if (!healed.ok) throw new BrokerBaySessionExpired(`BrokerBay sign-in failed: ${healed.reason}`);
        return fn(page);
      }
    });
  }

  async ensureLoggedIn(): Promise<LoginState> {
    return this.session.lock.run(async () => {
      try {
        const page = await this.session.page();
        await page.goto(config().BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
        if (await this.inApp(page)) return { status: "ready" };
        const healed = await this.heal(page);
        return healed.ok ? { status: "ready" } : { status: "needs_login", message: healed.reason ?? "BrokerBay sign-in needed." };
      } catch (err) {
        return { status: "error", message: (err as Error).message };
      }
    });
  }

  /** Open a section the way a person would (route, else sidebar label, then tab) and capture the JSON it loads. */
  private async captureSection(page: Page, section: BrokerBaySection): Promise<{ url: string; payloads: CapturedPayload[] }> {
    const payloads: CapturedPayload[] = [];
    const hosts = apiHosts();
    const onResponse = async (res: import("playwright-core").Response) => {
      try {
        const host = new URL(res.url()).hostname;
        if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) return;
        if (!(res.headers()["content-type"] ?? "").includes("json") || res.status() >= 400) return;
        payloads.push({ url: res.url(), json: await res.json() });
      } catch {
        /* body unavailable */
      }
    };
    page.on("response", onResponse);
    try {
      const base = config().BROKERBAY_URL.replace(/\/$/, "");
      const nav = sectionNav(section);
      if (!page.url().startsWith(base)) await page.goto(base, { waitUntil: "domcontentloaded" });
      await this.guard(page);
      if (section === "notifications") {
        const bell = await this.visible(page, this.sel.notificationsButton, 4_000);
        if (bell) await bell.click();
      } else if (nav.route) {
        await page.goto(`${base}/${nav.route.replace(/^\//, "")}`, { waitUntil: "domcontentloaded" });
      } else if (nav.label) {
        const link = await this.visible(page, this.sel.navItem.replaceAll("{label}", nav.label), 6_000);
        if (!link) await this.fail(`nav-${section}`, `menu item "${nav.label}" not found`);
        await link!.click();
      }
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      if (nav.tab) {
        const tab = await this.visible(page, this.sel.tabItem.replaceAll("{label}", nav.tab), 4_000);
        if (tab) {
          await tab.click();
          await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
        }
      }
      await page.waitForTimeout(1_500);
      await this.guard(page);
      return { url: page.url(), payloads };
    } finally {
      page.off("response", onResponse);
    }
  }

  async readSection(section: BrokerBaySection): Promise<SectionRead> {
    return this.withSession(async (page) => {
      const { url, payloads } = await this.captureSection(page, section);
      const digest = payloads.length
        ? payloads.map((p) => `# ${new URL(p.url).pathname}\n${digestJson(p.json, 3_000)}`).join("\n").slice(0, 12_000)
        : `(The ${section} screen loaded no data I could read. Screenshot: ${await this.session.dump(`read-${section}`)}.png)`;
      return { section, url, digest, payloadCount: payloads.length };
    });
  }

  private async showingsFrom(section: BrokerBaySection): Promise<ExtractedShowing[]> {
    return this.withSession(async (page) => {
      const { payloads } = await this.captureSection(page, section);
      const found = payloads.flatMap((p) => extractShowings(p.json));
      if (!found.length && payloads.length) {
        // Keep a redacted sample so the field mapping can be calibrated, then report "not mapped".
        const dir = brokerbayPaths().debugDir;
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, `${section}-${Date.now()}.json`), JSON.stringify(payloads.map((p) => ({ url: p.url, json: redact(p.json) })), null, 2)).catch(() => {});
        throw new BrokerBayNotDiscovered(`read ${section}`);
      }
      return found;
    });
  }

  async listMyShowings(from: Date, to: Date): Promise<MyShowing[]> {
    const rows = await this.showingsFrom("showings_buyer");
    return rows
      .filter((r) => r.startsAt >= from && r.startsAt <= to && r.ref)
      .map((r) => ({
        brokerbayRef: r.ref!,
        listingRef: r.listingRef,
        address: r.address,
        startsAt: r.startsAt,
        status: r.status ?? "requested",
        accessInstructions: r.accessInstructions,
        lockboxCode: null,
      }));
  }

  async listIncomingShowings(from: Date, to: Date): Promise<IncomingShowing[]> {
    const rows = await this.showingsFrom("showings_seller");
    return rows
      .filter((r) => r.startsAt >= from && r.startsAt <= to)
      .map((r) => ({
        brokerbayRef: r.ref,
        listingRef: r.listingRef,
        mlsNumber: r.mlsNumber,
        address: r.address,
        startsAt: r.startsAt,
        durationMin: r.durationMin,
        status: r.status,
        agentName: r.agentName,
        agentBrokerage: r.agentBrokerage,
        agentPhone: r.agentPhone,
        agentEmail: r.agentEmail,
        note: null,
      }));
  }

  private async searchAndOpen(page: Page, query: string): Promise<boolean> {
    if (/^https?:\/\//.test(query)) {
      await page.goto(query, { waitUntil: "domcontentloaded" });
      await this.guard(page);
      return true;
    }
    if (!page.url().startsWith(config().BROKERBAY_URL)) {
      await page.goto(config().BROKERBAY_URL, { waitUntil: "domcontentloaded" });
    }
    await this.guard(page);
    const search = await this.visible(page, this.sel.bbSearch, 8_000);
    if (!search) return this.fail("search", "universal search box not found");
    await search.click();
    await search.fill("");
    await search.pressSequentially(query, { delay: 40 });
    await page.waitForTimeout(1_500);
    const results = page.locator(this.sel.bbSearchResult);
    if ((await results.count().catch(() => 0)) === 0) return false;
    await results.first().click();
    await page.waitForLoadState("networkidle").catch(() => {});
    await this.guard(page);
    return true;
  }

  async findListing(query: string): Promise<BrokerBayListing[]> {
    return this.withSession(async (page) => {
      if (!(await this.searchAndOpen(page, query))) return [];
      const text = async (selector: string) => {
        const loc = await this.visible(page, selector, 2_000);
        return loc ? (await loc.innerText().catch(() => "")).replace(/\s+/g, " ").trim() : "";
      };
      const address = await text(this.sel.bbListingAddress);
      if (!address) return [];
      const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
      const instructions = await text(this.sel.bbListingInstructions);
      const agent = await text(this.sel.bbListingAgent);
      return [
        {
          ...blankListing(page.url(), address),
          mlsNumber: body.match(/\b([A-Z]\d{7,8})\b/)?.[1] ?? null,
          status: body.match(/\b(Active|Sold|Suspended|Terminated|Expired|Leased)\b/)?.[1] ?? null,
          listPrice: Number(body.match(/\$\s?([\d,]{4,})/)?.[1]?.replace(/,/g, "") ?? "") || null,
          listingAgent: agent || null,
          listingAgentPhone: agent.match(/(\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/)?.[1] ?? null,
          showingInstructions: instructions || null,
          accessInstructions: body.match(/(?:lock\s*box|access)[^\n]{0,160}/i)?.[0]?.trim() ?? null,
          noticeMinutes: parseNoticeMinutes(instructions || body),
          maxDurationMin: parseMaxDurationMinutes(body),
          autoConfirm: /go[- ]and[- ]show|auto[- ]?confirm/i.test(body) ? true : null,
        },
      ];
    });
  }

  private async openBooking(page: Page, listingRef: string): Promise<void> {
    if (!(await this.searchAndOpen(page, listingRef))) await this.fail("open", `listing ${listingRef} not found`);
    const book = await this.visible(page, this.sel.bbBookButton, 8_000);
    if (!book) return this.fail("book-button", "no Book Showing button on the listing page");
    await book.click();
    await page.waitForLoadState("networkidle").catch(() => {});
    await this.guard(page);
    const type = await this.visible(page, this.sel.bbAppointmentType, 1_500);
    if (type) {
      await type.selectOption({ label: "Buyer/Broker" }).catch(() => type.selectOption({ index: 0 }).catch(() => {}));
    }
  }

  private async pickDate(page: Page, target: Date): Promise<void> {
    const { date, day, monthLabel } = wallDateParts(target, config().TZ);
    const input = await this.visible(page, this.sel.bbDateInput, 2_000);
    if (input) {
      await input.fill(date);
      await input.press("Enter").catch(() => {});
      await page.waitForTimeout(800);
      return;
    }
    for (let i = 0; i < 6; i++) {
      const header = await this.visible(page, this.sel.bbCalendarHeader, 1_500);
      const headerText = header ? (await header.innerText().catch(() => "")).trim() : "";
      if (!headerText || headerText.toLowerCase().includes(monthLabel.split(" ")[0]!.toLowerCase())) {
        const dayLoc = await this.visible(page, this.sel.bbCalendarDay.replaceAll("{day}", String(day)), 2_000);
        if (dayLoc) {
          await dayLoc.click();
          await page.waitForTimeout(800);
          return;
        }
      }
      const next = await this.visible(page, this.sel.bbCalendarNext, 1_500);
      if (!next) break;
      await next.click();
      await page.waitForTimeout(500);
    }
    return this.fail("pick-date", `could not select ${date} in the booking calendar`);
  }

  private async readSlots(page: Page): Promise<Array<{ minutes: number; available: boolean; loc: Locator }>> {
    const slots = page.locator(this.sel.bbTimeSlot);
    const n = await slots.count().catch(() => 0);
    const re = new RegExp(this.sel.bbSlotDisabledPattern, "i");
    const out: Array<{ minutes: number; available: boolean; loc: Locator }> = [];
    for (let i = 0; i < n; i++) {
      const loc = slots.nth(i);
      const minutes = parseClockMinutes((await loc.innerText().catch(() => "")).trim());
      if (minutes === null) continue;
      const [disabled, ariaDisabled, cls, dataAvail] = await Promise.all([
        loc.isDisabled().catch(() => false),
        loc.getAttribute("aria-disabled").catch(() => null),
        loc.getAttribute("class").catch(() => ""),
        loc.getAttribute("data-available").catch(() => null),
      ]);
      out.push({ minutes, available: !disabled && ariaDisabled !== "true" && dataAvail !== "false" && !re.test(cls ?? ""), loc });
    }
    return out;
  }

  async getAvailability(listingRef: string, date: string): Promise<DayAvailability> {
    return this.withSession(async (page) => {
      const tz = config().TZ;
      const [y, m, d] = date.split("-").map(Number);
      await this.openBooking(page, listingRef);
      await this.pickDate(page, localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, 12, 0)), tz));
      const slots = await this.readSlots(page);
      if (!slots.length) {
        const where = await this.session.dump("slots");
        return { date, open: [], blocked: [], autoConfirm: false, note: `No time slots were visible for ${date} (screenshot: ${where}.png).` };
      }
      const len = inferSlotLength(slots.map((s) => s.minutes));
      const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
      return {
        date,
        open: slotsToWindows(date, slots.filter((s) => s.available).map((s) => s.minutes), len, tz),
        blocked: slotsToWindows(date, slots.filter((s) => !s.available).map((s) => s.minutes), len, tz),
        autoConfirm: /go[- ]and[- ]show|auto[- ]?confirm/i.test(body),
        note: null,
      };
    });
  }

  async requestShowing(input: ShowingRequestInput): Promise<ShowingRequestOutcome> {
    return this.withSession(async (page) => {
      await this.openBooking(page, input.listingRef);
      await this.pickDate(page, input.startsAt);
      const { minutes } = wallDateParts(input.startsAt, config().TZ);
      const slot = (await this.readSlots(page)).find((s) => s.minutes === minutes);
      if (!slot) return notOk("That start time is not offered on BrokerBay for this listing.");
      if (!slot.available) return notOk("That time slot is already taken or blocked on BrokerBay.");
      await slot.loc.click();
      const duration = await this.visible(page, this.sel.bbDurationSelect, 1_500);
      if (duration) {
        await duration
          .selectOption({ label: `${input.durationMin} min` })
          .catch(() => duration.selectOption({ label: `${input.durationMin} minutes` }).catch(() => {}));
      }
      if (input.clientName) {
        const client = await this.visible(page, this.sel.bbClientName, 1_000);
        if (client) await client.fill(input.clientName).catch(() => {});
      }
      if (input.note) {
        const notes = await this.visible(page, this.sel.bbNotes, 1_000);
        if (notes) await notes.fill(input.note).catch(() => {});
      }
      const submit = await this.visible(page, this.sel.bbSubmit, 3_000);
      if (!submit) return this.fail("submit", "could not find the Book Showing button");
      await submit.click();
      await page.waitForLoadState("networkidle").catch(() => {});
      await this.guard(page);
      if (!(await this.visible(page, this.sel.bbConfirmation, 10_000))) {
        const where = await this.session.dump("confirmation");
        return notOk(`Submitted, but no confirmation appeared (screenshot: ${where}.png). Check BrokerBay before retrying.`);
      }
      const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
      const confirmed = /auto[- ]?confirmed|\bconfirmed\b/i.test(body) && !/pending|awaiting/i.test(body);
      const ref = body.match(/(?:confirmation|request|appointment|showing)\s*(?:#|id|number)\s*:?\s*([A-Z0-9-]{4,})/i)?.[1] ?? null;
      return {
        ok: true,
        status: confirmed ? "confirmed" : "requested",
        brokerbayRef: ref ?? page.url(),
        lockboxCode: null,
        accessInstructions: confirmed ? (body.match(/(?:lock\s*box|access)[^\n]{0,160}/i)?.[0]?.trim() ?? null) : null,
        message: confirmed ? "Auto-confirmed by BrokerBay." : "Request sent; waiting for the listing brokerage to accept.",
      };
    });
  }

  async cancelShowing(brokerbayRef: string, reason?: string): Promise<{ ok: boolean; message: string }> {
    if (!/^https?:\/\//.test(brokerbayRef)) {
      return { ok: false, message: `Only the reference "${brokerbayRef}" is known, not a link — please cancel it in BrokerBay.` };
    }
    return this.withSession(async (page) => {
      await page.goto(brokerbayRef, { waitUntil: "domcontentloaded" });
      await this.guard(page);
      const cancel = await this.visible(page, this.sel.bbCancelButton, 5_000);
      if (!cancel) return { ok: false, message: "No cancel button on that appointment page." };
      await cancel.click();
      if (reason) {
        const notes = await this.visible(page, this.sel.bbNotes, 1_000);
        if (notes) await notes.fill(reason).catch(() => {});
      }
      const confirm = await this.visible(page, this.sel.bbCancelConfirm, 3_000);
      if (confirm) await confirm.click();
      await page.waitForLoadState("networkidle").catch(() => {});
      return { ok: true, message: "Cancellation submitted." };
    });
  }

  // Listing-side writes and settings need the real screens mapped first (discovery recording).
  async listMyListings(): Promise<MyListing[]> {
    throw new BrokerBayNotDiscovered("listMyListings");
  }
  async getListingSettings(_ref: string): Promise<ListingSettings> {
    throw new BrokerBayNotDiscovered("getListingSettings");
  }
  async updateListingSettings(_ref: string, _patch: ListingSettingsPatch): Promise<{ ok: boolean; message: string }> {
    throw new BrokerBayNotDiscovered("updateListingSettings");
  }
  async respondToShowing(_ref: string, _r: ShowingResponse): Promise<{ ok: boolean; message: string }> {
    throw new BrokerBayNotDiscovered("respondToShowing");
  }
}
