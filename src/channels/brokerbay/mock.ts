/**
 * Deterministic in-memory BrokerBay for tests, development, and dry runs.
 * Behaviour comes from words in the address/ref so the same listing behaves the
 * same way every time:
 *   "busy"    seller block 2:00–4:00 PM          "morning"  open 9:00–12:00 only
 *   "notice"  needs 24h notice                   "auto"     go-and-show (auto-confirm)
 *   "short"   max showing 15 min                 "sold"     not found
 * Every other listing is open 9:00 AM–8:00 PM and needs approval.
 */
import { config } from "../../config.js";
import { localWallTimeToUtc } from "./parse.js";
import type { TimeWindow } from "../../showings/scheduler.js";
import { BrokerBayNotVerified, BrokerBaySessionExpired } from "./errors.js";
import {
  blankListing,
  type BrokerBayClient,
  type BrokerBayListing,
  type DayAvailability,
  type LoginState,
  type MyShowing,
  type ShowingRequestInput,
  type ShowingRequestOutcome,
  type ShowingStatus,
  type TourOutcome,
} from "./client.js";

function wall(date: string, hh: number, mm = 0): Date {
  const [y, m, d] = date.split("-").map(Number);
  return localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, hh, mm)), config().TZ);
}

function dayOf(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

interface MockBooking extends ShowingRequestInput {
  ref: string;
  status: ShowingStatus;
  tourRef: string | null;
}

export class MockBrokerBayClient implements BrokerBayClient {
  private counter = 0;
  readonly bookings: MockBooking[] = [];
  /** Simulate an expired login. */
  expired = false;
  /** Simulate an account BrokerBay hasn't verified for booking. */
  notVerified = false;
  /** Simulate BrokerBay having no native tours (forces stop-by-stop booking). */
  toursSupported = true;

  async ensureLoggedIn(): Promise<LoginState> {
    return this.expired
      ? { status: "needs_login", message: "BrokerBay sign-in expired. Run `npm run brokerbay:login` on the Mac." }
      : { status: "ready" };
  }

  private guard(): void {
    if (this.expired) throw new BrokerBaySessionExpired();
  }

  async findListing(query: string): Promise<BrokerBayListing[]> {
    this.guard();
    const q = query.trim();
    if (!q || /sold/i.test(q)) return [];
    const mls = q.match(/\b([A-Z]\d{7,8})\b/i)?.[1]?.toUpperCase() ?? null;
    const ref = q.startsWith("mock:") ? q : `mock:${(mls ?? q).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    const address = q.startsWith("mock:") ? q.slice(5).replace(/-/g, " ") : mls && !/\d+\s+\w/.test(q) ? `${mls} (mock listing)` : q;
    const notice = /notice/i.test(q) ? 24 * 60 : null;
    return [
      {
        ...blankListing(ref, address),
        mlsNumber: mls,
        status: "Active",
        listPrice: 1_249_000,
        yearBuilt: 2004,
        approximateAge: "16-30",
        size: "2000-2500 sqft",
        bedrooms: "4",
        bathrooms: "3",
        listingAgent: "Mock Agent",
        listingAgentPhone: "416-555-0101",
        listingOffice: "Mock Realty Inc.",
        showingInstructions: notice ? "24 hours notice. Please remove shoes." : "Please remove shoes.",
        accessInstructions: "Lockbox on the front door railing.",
        noticeMinutes: notice,
        maxDurationMin: /short/i.test(q) ? 15 : 60,
        autoConfirm: /auto/i.test(q),
      },
    ];
  }

  async getAvailability(listingRef: string, date: string): Promise<DayAvailability> {
    this.guard();
    const key = listingRef.toLowerCase();
    const open: TimeWindow[] = /morning/.test(key)
      ? [{ start: wall(date, 9), end: wall(date, 12) }]
      : [{ start: wall(date, 9), end: wall(date, 20) }];
    const blocked: TimeWindow[] = /busy/.test(key) ? [{ start: wall(date, 14), end: wall(date, 16) }] : [];
    for (const b of this.bookings) {
      if (b.listingRef !== listingRef || b.status === "cancelled" || b.status === "declined") continue;
      blocked.push({ start: b.startsAt, end: new Date(b.startsAt.getTime() + b.durationMin * 60_000) });
    }
    return { date, open, blocked, autoConfirm: /auto/.test(key), note: /busy/.test(key) ? "Seller unavailable 2–4 PM" : null };
  }

  async requestShowing(input: ShowingRequestInput, tourRef: string | null = null): Promise<ShowingRequestOutcome> {
    this.guard();
    if (this.notVerified) throw new BrokerBayNotVerified();
    const avail = await this.getAvailability(input.listingRef, dayOf(input.startsAt));
    const end = new Date(input.startsAt.getTime() + input.durationMin * 60_000);
    const inside = avail.open.some((w) => w.start <= input.startsAt && w.end >= end);
    const clash = avail.blocked.some((b) => b.start < end && b.end > input.startsAt);
    if (!inside || clash) {
      return { ok: false, status: "requested", brokerbayRef: null, lockboxCode: null, accessInstructions: null, message: "That time slot is not available on BrokerBay." };
    }
    const ref = `MOCK-${++this.counter}`;
    const status: ShowingStatus = avail.autoConfirm ? "confirmed" : "requested";
    this.bookings.push({ ...input, ref, status, tourRef });
    return {
      ok: true,
      status,
      brokerbayRef: ref,
      lockboxCode: null, // SentriLock one-day codes can't come through BrokerBay; access is reported as written
      accessInstructions: status === "confirmed" ? "Lockbox on the front door railing." : null,
      message: status === "confirmed" ? "Auto-confirmed (go-and-show)." : "Request sent; waiting for the listing brokerage to accept.",
    };
  }

  async bookTour(input: { name: string | null; stops: ShowingRequestInput[] }): Promise<TourOutcome> {
    if (!this.toursSupported) {
      const { BrokerBayNotDiscovered } = await import("./errors.js");
      throw new BrokerBayNotDiscovered("bookTour");
    }
    const tourRef = `MOCK-TOUR-${++this.counter}`;
    const stops: ShowingRequestOutcome[] = [];
    for (const s of input.stops) stops.push(await this.requestShowing(s, tourRef));
    return { tourRef, stops };
  }

  async cancelShowing(brokerbayRef: string): Promise<{ ok: boolean; message: string }> {
    this.guard();
    const b = this.bookings.find((x) => x.ref === brokerbayRef);
    if (!b) return { ok: false, message: "No such booking." };
    b.status = "cancelled";
    return { ok: true, message: "Cancelled." };
  }

  async listMyShowings(from: Date, to: Date): Promise<MyShowing[]> {
    this.guard();
    return this.bookings
      .filter((b) => b.startsAt >= from && b.startsAt <= to)
      .map((b) => ({
        brokerbayRef: b.ref,
        listingRef: b.listingRef,
        address: b.listingRef,
        startsAt: b.startsAt,
        status: b.status,
        accessInstructions: b.status === "confirmed" ? "Lockbox on the front door railing." : null,
        lockboxCode: null,
      }));
  }

  /** Test helper: the listing side accepts/denies a request. */
  setStatus(ref: string, status: ShowingStatus): void {
    const b = this.bookings.find((x) => x.ref === ref);
    if (b) b.status = status;
  }
}
