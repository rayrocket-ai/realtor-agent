/**
 * Live BrokerBay client: a single persistent Chromium session (Playwright)
 * that signs in through PropTx (the Realm/TRREB sign-on) and drives
 * app.brokerbay.com. All operations are serialized on one page.
 *
 * Neither PropTx nor BrokerBay has a public booking API, so this is driven
 * through their web UI with label/role-based locators. Every locator lives in
 * DEFAULT_SELECTORS and can be overridden with BROKERBAY_SELECTORS_JSON once
 * `npm run brokerbay:probe` has shown the real page structure. On any failure a
 * screenshot + HTML dump is written to BROWSER_PROFILE_DIR/debug.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { config } from "../../config.js";
import { localWallTimeToUtc } from "./parse.js";
import type { TimeWindow } from "../../showings/scheduler.js";
import {
  parseNoticeMinutes,
  type BrokerBayClient,
  type BrokerBayListing,
  type DayAvailability,
  type LoginState,
  type ShowingRequestInput,
  type ShowingRequestOutcome,
} from "./client.js";

export interface Selectors {
  /** PropTx sign-on */
  proptxUser: string;
  proptxPin: string;
  proptxSubmit: string;
  proptxCode: string;
  proptxCodeSubmit: string;
  proptxLoggedInMarker: string;
  /** BrokerBay */
  bbSsoButton: string; // "Log in with PropTx/TRREB" on the BrokerBay login page
  bbLoggedInMarker: string;
  bbSearch: string;
  bbSearchResult: string;
  bbListingAddress: string;
  bbListingMls: string;
  bbListingAgent: string;
  bbListingInstructions: string;
  bbBookButton: string;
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
  bbCancelButton: string;
  bbCancelConfirm: string;
}

export const DEFAULT_SELECTORS: Selectors = {
  proptxUser: 'input[name*="user" i], input[id*="user" i], input[placeholder*="user" i]',
  proptxPin: 'input[type="password"], input[name*="pin" i], input[placeholder*="pin" i]',
  proptxSubmit: 'button[type="submit"], input[type="submit"], button:has-text("Sign On"), button:has-text("Log in"), button:has-text("Login")',
  proptxCode: 'input[name*="code" i], input[id*="code" i], input[placeholder*="code" i], input[autocomplete="one-time-code"]',
  proptxCodeSubmit: 'button[type="submit"], input[type="submit"], button:has-text("Verify"), button:has-text("Continue"), button:has-text("Submit")',
  proptxLoggedInMarker: ':text-matches("log ?out|sign ?out|realm|brokerbay", "i")',
  bbSsoButton: 'button:has-text("PropTx"), a:has-text("PropTx"), button:has-text("TRREB"), a:has-text("TRREB"), button:has-text("board"), a:has-text("board"), button:has-text("MLS"), a:has-text("MLS")',
  bbLoggedInMarker: 'input[placeholder*="search" i], [aria-label*="search" i], :text-matches("dashboard|my showings|schedule", "i")',
  bbSearch: 'input[placeholder*="search" i], input[aria-label*="search" i], input[type="search"]',
  bbSearchResult: '[role="option"], [role="listbox"] li, [class*="result" i] a, [class*="result" i] li, [class*="suggestion" i] li',
  bbListingAddress: 'h1, [class*="address" i]',
  bbListingMls: ':text-matches("MLS\\\\s*#?\\\\s*:?\\\\s*[A-Z]?\\\\d{6,9}", "i")',
  bbListingAgent: '[class*="agent" i]',
  bbListingInstructions: '[class*="instruction" i], [class*="remark" i], [class*="requirement" i]',
  bbBookButton: 'button:has-text("Book"), a:has-text("Book"), button:has-text("Schedule"), a:has-text("Schedule"), button:has-text("Request Showing"), a:has-text("Request Showing")',
  bbDateInput: 'input[type="date"], input[placeholder*="date" i], input[aria-label*="date" i]',
  bbCalendarDay: '[role="gridcell"]:not([aria-disabled="true"]):text-is("{day}"), button:not([disabled]):text-is("{day}"), td:not(.disabled):text-is("{day}")',
  bbCalendarNext: 'button[aria-label*="next" i], button:has-text("›"), button:has-text(">"), button:has-text("Next")',
  bbCalendarHeader: '[class*="calendar" i] [class*="header" i], [class*="month" i], [class*="picker" i] h2, [class*="picker" i] h3',
  bbTimeSlot: 'button:text-matches("^\\\\s*\\\\d{1,2}:\\\\d{2}\\\\s*(AM|PM|am|pm)?\\\\s*$"), [role="option"]:text-matches("^\\\\s*\\\\d{1,2}:\\\\d{2}\\\\s*(AM|PM|am|pm)?\\\\s*$"), [class*="slot" i]:text-matches("\\\\d{1,2}:\\\\d{2}")',
  bbSlotDisabledPattern: "disabled|unavailable|booked|blocked|taken|inactive|grey|gray|closed",
  bbDurationSelect: 'select[name*="duration" i], select[aria-label*="duration" i], select:has(option:text-matches("min"))',
  bbNotes: 'textarea, input[name*="note" i], input[placeholder*="note" i], input[placeholder*="message" i]',
  bbClientName: 'input[name*="client" i], input[placeholder*="client" i], input[name*="buyer" i], input[placeholder*="buyer" i]',
  bbSubmit: 'button:has-text("Request"), button:has-text("Book"), button:has-text("Submit"), button:has-text("Confirm"), button:has-text("Send")',
  bbConfirmation: ':text-matches("request(ed)? (has been )?(sent|submitted)|confirmed|booked|success", "i")',
  bbCancelButton: 'button:has-text("Cancel Showing"), button:has-text("Cancel Appointment"), button:has-text("Cancel")',
  bbCancelConfirm: 'button:has-text("Yes"), button:has-text("Confirm"), button:has-text("Cancel Showing")',
};

export function loadSelectors(json: string): Selectors {
  if (!json.trim()) return DEFAULT_SELECTORS;
  try {
    const parsed = JSON.parse(json) as Partial<Selectors>;
    return { ...DEFAULT_SELECTORS, ...parsed };
  } catch (err) {
    throw new Error(`BROKERBAY_SELECTORS_JSON is not valid JSON: ${(err as Error).message}`);
  }
}

const NAV_TIMEOUT_MS = 45_000;
const STEP_TIMEOUT_MS = 15_000;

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

/** Merge consecutive slots (given as wall-clock minutes) into contiguous windows on `date`. */
export function slotsToWindows(
  date: string,
  slotsMin: number[],
  slotLenMin: number,
  timeZone: string,
): TimeWindow[] {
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
  const monthLabel = new Intl.DateTimeFormat("en-US", { timeZone, month: "long", year: "numeric" }).format(d);
  return {
    date: `${v("year")}-${v("month")}-${v("day")}`,
    minutes: (Number(v("hour")) % 24) * 60 + Number(v("minute")),
    day: Number(v("day")),
    monthLabel,
  };
}

class Mutex {
  private chain: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export class LiveBrokerBayClient implements BrokerBayClient {
  private context: BrowserContext | undefined;
  private browser: Browser | undefined;
  private page: Page | undefined;
  private readonly lock = new Mutex();
  private readonly sel: Selectors;
  private pendingCode = false;

  constructor(selectors?: Selectors) {
    this.sel = selectors ?? loadSelectors(config().BROKERBAY_SELECTORS_JSON);
  }

  // ---------- browser lifecycle ----------

  private async getPage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    const c = config();
    const { chromium } = await import("playwright-core");
    const profileDir = path.resolve(c.BROWSER_PROFILE_DIR);
    await fs.mkdir(path.join(profileDir, "debug"), { recursive: true });
    const executablePath = c.BROWSER_EXECUTABLE_PATH || undefined;
    this.context = await chromium.launchPersistentContext(profileDir, {
      headless: c.BROWSER_HEADLESS === "true",
      executablePath,
      viewport: { width: 1280, height: 900 },
      timezoneId: c.TZ,
      locale: "en-CA",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    this.page = this.context.pages()[0] ?? (await this.context.newPage());
    this.page.setDefaultTimeout(STEP_TIMEOUT_MS);
    this.page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
    return this.page;
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    this.context = undefined;
    this.page = undefined;
  }

  private async dump(step: string): Promise<string> {
    try {
      const page = await this.getPage();
      const dir = path.join(path.resolve(config().BROWSER_PROFILE_DIR), "debug");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const base = path.join(dir, `${stamp}-${step}`);
      await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
      await fs.writeFile(`${base}.html`, await page.content()).catch(() => {});
      return base;
    } catch {
      return "(no dump)";
    }
  }

  private async fail(step: string, message: string): Promise<never> {
    const where = await this.dump(step);
    throw new Error(`BrokerBay ${step}: ${message} (screenshot/html: ${where}.png)`);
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

  // ---------- login ----------

  async ensureLoggedIn(): Promise<LoginState> {
    return this.lock.run(() => this.ensureLoggedInUnlocked());
  }

  private async ensureLoggedInUnlocked(): Promise<LoginState> {
    const c = config();
    const page = await this.getPage();
    if (this.pendingCode) {
      return { status: "needs_code", prompt: "PropTx is still waiting for the authorization code sent to your phone." };
    }
    await page.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
    if (await this.visible(page, this.sel.bbLoggedInMarker, 6_000)) return { status: "ready" };

    if (!c.PROPTX_USER_ID || !c.PROPTX_PIN) {
      return { status: "error", message: "PROPTX_USER_ID / PROPTX_PIN are not set in .env." };
    }

    // Sign on to PropTx (Realm) first — BrokerBay uses it for SSO.
    await page.goto(c.PROPTX_LOGIN_URL, { waitUntil: "domcontentloaded" });
    const user = await this.visible(page, this.sel.proptxUser, 10_000);
    if (user) {
      await user.fill(c.PROPTX_USER_ID);
      const pin = await this.visible(page, this.sel.proptxPin);
      if (!pin) return this.fail("login", "could not find the PIN field on the PropTx sign-on page");
      await pin.fill(c.PROPTX_PIN);
      await page.locator(this.sel.proptxSubmit).first().click();
      await page.waitForLoadState("networkidle").catch(() => {});
    }

    if (await this.visible(page, this.sel.proptxCode, 5_000)) {
      this.pendingCode = true;
      return {
        status: "needs_code",
        prompt: "PropTx sent a one-time authorization code to your phone. Reply with the code to continue.",
      };
    }
    return this.finishSso(page);
  }

  async submitLoginCode(code: string): Promise<LoginState> {
    return this.lock.run(async () => {
      const page = await this.getPage();
      const input = await this.visible(page, this.sel.proptxCode, 5_000);
      if (!input) {
        this.pendingCode = false;
        return { status: "error", message: "The authorization-code screen is no longer open. Ask me to log in again." };
      }
      await input.fill(code.trim());
      await page.locator(this.sel.proptxCodeSubmit).first().click();
      await page.waitForLoadState("networkidle").catch(() => {});
      if (await this.visible(page, this.sel.proptxCode, 3_000)) {
        return { status: "error", message: "PropTx did not accept that code. Please send the newest one." };
      }
      this.pendingCode = false;
      return this.finishSso(page);
    });
  }

  private async finishSso(page: Page): Promise<LoginState> {
    const c = config();
    await page.goto(c.BROKERBAY_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
    if (await this.visible(page, this.sel.bbLoggedInMarker, 8_000)) return { status: "ready" };
    const sso = await this.visible(page, this.sel.bbSsoButton, 5_000);
    if (sso) {
      await sso.click();
      await page.waitForLoadState("networkidle").catch(() => {});
    }
    if (await this.visible(page, this.sel.bbLoggedInMarker, 15_000)) return { status: "ready" };
    const where = await this.dump("sso");
    return {
      status: "error",
      message: `Signed in to PropTx but could not reach the BrokerBay app (see ${where}.png). Run 'npm run brokerbay:probe' to calibrate selectors.`,
    };
  }

  private async requireLogin(): Promise<Page> {
    const state = await this.ensureLoggedInUnlocked();
    if (state.status !== "ready") {
      throw new Error(state.status === "needs_code" ? `LOGIN_CODE_REQUIRED: ${state.prompt}` : state.message);
    }
    return this.getPage();
  }

  // ---------- listings ----------

  async findListing(query: string): Promise<BrokerBayListing[]> {
    return this.lock.run(async () => {
      const page = await this.requireLogin();
      const search = await this.visible(page, this.sel.bbSearch, 8_000);
      if (!search) return this.fail("search", "universal search box not found");
      await search.click();
      await search.fill("");
      await search.type(query, { delay: 40 });
      await page.waitForTimeout(1_500);
      const results = page.locator(this.sel.bbSearchResult);
      const count = await results.count().catch(() => 0);
      if (count === 0) {
        await search.press("Enter").catch(() => {});
        await page.waitForLoadState("networkidle").catch(() => {});
      } else {
        await results.first().click();
        await page.waitForLoadState("networkidle").catch(() => {});
      }
      const listing = await this.readListingPage(page);
      if (!listing) return [];
      return [listing];
    });
  }

  private async readListingPage(page: Page): Promise<BrokerBayListing | null> {
    const text = async (selector: string) => {
      const loc = await this.visible(page, selector, 2_000);
      return loc ? (await loc.innerText().catch(() => "")).replace(/\s+/g, " ").trim() : "";
    };
    const address = await text(this.sel.bbListingAddress);
    if (!address) return null;
    const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
    const mls = body.match(/\b([A-Z]\d{7,8})\b/)?.[1] ?? null;
    const instructions = await text(this.sel.bbListingInstructions);
    const agent = await text(this.sel.bbListingAgent);
    return {
      ref: page.url(),
      address,
      mlsNumber: mls,
      status: body.match(/\b(Active|Sold|Suspended|Terminated|Expired|Leased)\b/)?.[1] ?? null,
      listingAgent: agent || null,
      listingOffice: null,
      showingInstructions: instructions || null,
      noticeMinutes: parseNoticeMinutes(instructions || body),
    };
  }

  // ---------- booking ----------

  private async openBooking(page: Page, listingRef: string): Promise<void> {
    if (/^https?:\/\//.test(listingRef)) {
      await page.goto(listingRef, { waitUntil: "domcontentloaded" });
    } else {
      const found = await this.findListingUnlocked(page, listingRef);
      if (!found) await this.fail("open", `listing ${listingRef} not found`);
    }
    const book = await this.visible(page, this.sel.bbBookButton, 8_000);
    if (!book) return this.fail("book-button", "no Book/Schedule Showing button on the listing page");
    await book.click();
    await page.waitForLoadState("networkidle").catch(() => {});
  }

  private async findListingUnlocked(page: Page, query: string): Promise<boolean> {
    const search = await this.visible(page, this.sel.bbSearch, 8_000);
    if (!search) return false;
    await search.click();
    await search.fill("");
    await search.type(query, { delay: 40 });
    await page.waitForTimeout(1_500);
    const results = page.locator(this.sel.bbSearchResult);
    if ((await results.count().catch(() => 0)) === 0) return false;
    await results.first().click();
    await page.waitForLoadState("networkidle").catch(() => {});
    return true;
  }

  private async pickDate(page: Page, target: Date): Promise<void> {
    const c = config();
    const { date, day, monthLabel } = wallDateParts(target, c.TZ);
    const input = await this.visible(page, this.sel.bbDateInput, 2_000);
    if (input) {
      await input.fill(date);
      await input.press("Enter").catch(() => {});
      await page.waitForTimeout(800);
      return;
    }
    // Month/week calendar: advance until the header shows the right month, then click the day.
    for (let i = 0; i < 6; i++) {
      const header = await this.visible(page, this.sel.bbCalendarHeader, 1_500);
      const headerText = header ? (await header.innerText().catch(() => "")).trim() : "";
      const monthOk = !headerText || headerText.toLowerCase().includes(monthLabel.split(" ")[0]!.toLowerCase());
      if (monthOk) {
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
      const label = (await loc.innerText().catch(() => "")).trim();
      const minutes = parseClockMinutes(label);
      if (minutes === null) continue;
      const [disabled, ariaDisabled, cls, ariaSel] = await Promise.all([
        loc.isDisabled().catch(() => false),
        loc.getAttribute("aria-disabled").catch(() => null),
        loc.getAttribute("class").catch(() => ""),
        loc.getAttribute("data-available").catch(() => null),
      ]);
      const available =
        !disabled && ariaDisabled !== "true" && ariaSel !== "false" && !re.test(cls ?? "");
      out.push({ minutes, available, loc });
    }
    return out;
  }

  async getAvailability(listingRef: string, date: string): Promise<DayAvailability> {
    return this.lock.run(async () => {
      const page = await this.requireLogin();
      const c = config();
      const [y, m, d] = date.split("-").map(Number);
      const noon = localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, 12, 0)), c.TZ);
      await this.openBooking(page, listingRef);
      await this.pickDate(page, noon);
      const slots = await this.readSlots(page);
      if (!slots.length) {
        const where = await this.dump("slots");
        return { date, open: [], blocked: [], autoConfirm: false, note: `No time slots were visible for ${date} (see ${where}.png).` };
      }
      const slotLen = inferSlotLength(slots.map((s) => s.minutes));
      const open = slotsToWindows(date, slots.filter((s) => s.available).map((s) => s.minutes), slotLen, c.TZ);
      const blocked = slotsToWindows(date, slots.filter((s) => !s.available).map((s) => s.minutes), slotLen, c.TZ);
      const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
      return {
        date,
        open,
        blocked,
        autoConfirm: /auto[- ]?confirm/i.test(body),
        note: null,
      };
    });
  }

  async requestShowing(input: ShowingRequestInput): Promise<ShowingRequestOutcome> {
    return this.lock.run(async () => {
      const page = await this.requireLogin();
      const c = config();
      await this.openBooking(page, input.listingRef);
      await this.pickDate(page, input.startsAt);
      const { minutes } = wallDateParts(input.startsAt, c.TZ);
      const slots = await this.readSlots(page);
      const slot = slots.find((s) => s.minutes === minutes);
      if (!slot) {
        return { ok: false, status: "requested", brokerbayRef: null, lockboxCode: null, instructions: null, message: "That start time is not offered on BrokerBay for this listing." };
      }
      if (!slot.available) {
        return { ok: false, status: "requested", brokerbayRef: null, lockboxCode: null, instructions: null, message: "That time slot is already taken or blocked on BrokerBay." };
      }
      await slot.loc.click();

      const duration = await this.visible(page, this.sel.bbDurationSelect, 1_500);
      if (duration) {
        await duration.selectOption({ label: `${input.durationMin} min` }).catch(async () => {
          await duration.selectOption({ label: `${input.durationMin} minutes` }).catch(() => {});
        });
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
      if (!submit) return this.fail("submit", "could not find the Request/Book button");
      await submit.click();
      await page.waitForLoadState("networkidle").catch(() => {});
      const confirmation = await this.visible(page, this.sel.bbConfirmation, 10_000);
      if (!confirmation) {
        const where = await this.dump("confirmation");
        return { ok: false, status: "requested", brokerbayRef: null, lockboxCode: null, instructions: null, message: `Submitted but no confirmation message appeared (see ${where}.png). Check BrokerBay before retrying.` };
      }
      const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
      const confirmed = /auto[- ]?confirmed|\bconfirmed\b/i.test(body) && !/pending|awaiting/i.test(body);
      const ref = body.match(/(?:confirmation|request|appointment|showing)\s*(?:#|id|number)\s*:?\s*([A-Z0-9-]{4,})/i)?.[1] ?? null;
      const lockbox = body.match(/lock\s*box(?:\s*(?:code|combo|#))?\s*[:\-]\s*([^\n]{1,40})/i)?.[1]?.trim() ?? null;
      return {
        ok: true,
        status: confirmed ? "confirmed" : "requested",
        brokerbayRef: ref ?? page.url(),
        lockboxCode: confirmed ? lockbox : null,
        instructions: null,
        message: confirmed ? "Auto-confirmed by BrokerBay." : "Request sent; waiting for the listing side to confirm.",
      };
    });
  }

  async cancelShowing(brokerbayRef: string, reason?: string): Promise<{ ok: boolean; message: string }> {
    return this.lock.run(async () => {
      const page = await this.requireLogin();
      if (/^https?:\/\//.test(brokerbayRef)) {
        await page.goto(brokerbayRef, { waitUntil: "domcontentloaded" });
      } else {
        return { ok: false, message: `I only have the reference "${brokerbayRef}" and no link to that appointment — please cancel it in BrokerBay.` };
      }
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

  /** Used by the probe CLI: dump the current page for selector calibration. */
  async probe(step: string): Promise<string> {
    return this.dump(step);
  }

  async currentPage(): Promise<Page> {
    return this.getPage();
  }
}
