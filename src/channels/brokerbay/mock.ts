/**
 * Deterministic in-memory BrokerBay used for tests, local development, and the
 * `npm run showing-agent` dry run. Availability is derived from the listing key
 * so the same address behaves the same way every run:
 *   - every listing is open 9:00–20:00 office time
 *   - addresses containing "busy" have a 2:00–4:00 PM seller block
 *   - addresses containing "morning" are only open 9:00–12:00
 *   - addresses containing "notice" require 24h notice
 *   - MLS numbers/addresses containing "sold" are not found
 */
import { config } from "../../config.js";
import type {
  BrokerBayClient,
  BrokerBayListing,
  DayAvailability,
  LoginState,
  ShowingRequestInput,
  ShowingRequestOutcome,
} from "./client.js";
import { localWallTimeToUtc } from "./parse.js";
import type { TimeWindow } from "../../showings/scheduler.js";

function wall(date: string, hh: number, mm = 0): Date {
  const [y, m, d] = date.split("-").map(Number);
  return localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, hh, mm)), config().TZ);
}

export class MockBrokerBayClient implements BrokerBayClient {
  private counter = 0;
  readonly requests: Array<ShowingRequestInput & { ref: string; cancelled?: boolean }> = [];
  private loggedIn = false;
  /** Set to true to simulate the PropTx authorization-code step once. */
  needsCodeOnce = false;

  async ensureLoggedIn(): Promise<LoginState> {
    if (this.loggedIn) return { status: "ready" };
    if (this.needsCodeOnce) {
      this.needsCodeOnce = false;
      return { status: "needs_code", prompt: "PropTx sent an authorization code to your phone." };
    }
    this.loggedIn = true;
    return { status: "ready" };
  }

  async submitLoginCode(code: string): Promise<LoginState> {
    if (!/^\d{4,8}$/.test(code.trim())) return { status: "error", message: "That code was rejected." };
    this.loggedIn = true;
    return { status: "ready" };
  }

  async findListing(query: string): Promise<BrokerBayListing[]> {
    const q = query.trim();
    if (!q || /sold/i.test(q)) return [];
    const mls = q.match(/\b([A-Z]\d{7,8})\b/i)?.[1]?.toUpperCase() ?? null;
    const address = mls ? `${mls} (mock listing)` : q;
    const notice = /notice/i.test(q) ? 24 * 60 : null;
    return [
      {
        ref: `mock:${(mls ?? q).toLowerCase().replace(/\s+/g, "-")}`,
        address: mls && !/\d+\s+\w/.test(q) ? address : q,
        mlsNumber: mls,
        status: "Active",
        listingAgent: "Mock Agent",
        listingOffice: "Mock Realty",
        showingInstructions: notice ? "24 hours notice. Lockbox on site." : "Lockbox on site. Please remove shoes.",
        noticeMinutes: notice,
      },
    ];
  }

  async getAvailability(listingRef: string, date: string): Promise<DayAvailability> {
    const key = listingRef.toLowerCase();
    const open: TimeWindow[] = /morning/.test(key)
      ? [{ start: wall(date, 9), end: wall(date, 12) }]
      : [{ start: wall(date, 9), end: wall(date, 20) }];
    const blocked: TimeWindow[] = /busy/.test(key) ? [{ start: wall(date, 14), end: wall(date, 16) }] : [];
    for (const r of this.requests) {
      if (r.listingRef !== listingRef || r.cancelled) continue;
      blocked.push({ start: r.startsAt, end: new Date(r.startsAt.getTime() + r.durationMin * 60_000) });
    }
    return {
      date,
      open,
      blocked,
      autoConfirm: /auto/.test(key),
      note: /busy/.test(key) ? "Seller unavailable 2–4 PM" : null,
    };
  }

  async requestShowing(input: ShowingRequestInput): Promise<ShowingRequestOutcome> {
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: config().TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(input.startsAt);
    const avail = await this.getAvailability(input.listingRef, day);
    const end = new Date(input.startsAt.getTime() + input.durationMin * 60_000);
    const inside = avail.open.some((w) => w.start <= input.startsAt && w.end >= end);
    const clash = avail.blocked.some((b) => b.start < end && b.end > input.startsAt);
    if (!inside || clash) {
      return {
        ok: false,
        status: "requested",
        brokerbayRef: null,
        lockboxCode: null,
        instructions: null,
        message: "That time slot is not available on BrokerBay.",
      };
    }
    const ref = `MOCK-${++this.counter}`;
    this.requests.push({ ...input, ref });
    const auto = avail.autoConfirm;
    return {
      ok: true,
      status: auto ? "confirmed" : "requested",
      brokerbayRef: ref,
      lockboxCode: auto ? "1234" : null,
      instructions: auto ? "Lockbox on the front door." : null,
      message: auto ? "Auto-confirmed." : "Request submitted; waiting for the listing side to confirm.",
    };
  }

  async cancelShowing(brokerbayRef: string): Promise<{ ok: boolean; message: string }> {
    const r = this.requests.find((x) => x.ref === brokerbayRef);
    if (!r) return { ok: false, message: "No such request." };
    r.cancelled = true;
    return { ok: true, message: "Cancelled." };
  }
}
