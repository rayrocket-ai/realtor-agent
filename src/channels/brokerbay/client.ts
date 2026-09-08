/**
 * BrokerBay client contract. Two implementations:
 *   - MockBrokerBayClient (BROKERBAY_MODE=mock): in-memory, deterministic — used
 *     by tests, local dev, and until the live selectors are calibrated.
 *   - LiveBrokerBayClient (BROKERBAY_MODE=live): Playwright session that signs
 *     in through PropTx/Realm and drives app.brokerbay.com.
 */
import { config } from "../../config.js";
import type { TimeWindow } from "../../showings/scheduler.js";

export interface BrokerBayListing {
  ref: string; // BrokerBay listing id or URL
  address: string;
  mlsNumber: string | null;
  status: string | null; // Active, Sold, Suspended…
  listingAgent: string | null;
  listingOffice: string | null;
  /** Free-text showing instructions/requirements shown on the listing. */
  showingInstructions: string | null;
  /** Minimum notice in minutes when the listing states one (e.g. "24 hours notice"). */
  noticeMinutes: number | null;
}

export interface DayAvailability {
  date: string; // YYYY-MM-DD in the office timezone
  /** Windows in which BrokerBay lets you request a showing. Empty = nothing open that day. */
  open: TimeWindow[];
  /** Explicitly taken/blocked periods (already-booked showings, seller blocks). */
  blocked: TimeWindow[];
  /** Whether requests inside `open` auto-confirm (green slots) or need the listing side's approval. */
  autoConfirm: boolean;
  note: string | null;
}

export interface ShowingRequestInput {
  listingRef: string;
  startsAt: Date;
  durationMin: number;
  clientName?: string | null;
  note?: string | null;
}

export interface ShowingRequestOutcome {
  ok: boolean;
  /** requested (awaiting listing side) | confirmed (auto-confirmed) */
  status: "requested" | "confirmed";
  brokerbayRef: string | null;
  lockboxCode: string | null;
  instructions: string | null;
  message: string;
}

export type LoginState =
  | { status: "ready" }
  | { status: "needs_code"; prompt: string }
  | { status: "error"; message: string };

export interface BrokerBayClient {
  /** Make sure we are signed in. May return needs_code when PropTx asks for the SMS/email authorization code. */
  ensureLoggedIn(): Promise<LoginState>;
  /** Continue a login that stopped at the authorization-code step. */
  submitLoginCode(code: string): Promise<LoginState>;
  /** Search by MLS number or address. */
  findListing(query: string): Promise<BrokerBayListing[]>;
  /** Availability for one calendar day (office timezone). */
  getAvailability(listingRef: string, date: string): Promise<DayAvailability>;
  requestShowing(input: ShowingRequestInput): Promise<ShowingRequestOutcome>;
  cancelShowing(brokerbayRef: string, reason?: string): Promise<{ ok: boolean; message: string }>;
}

let override: BrokerBayClient | undefined;

/** Test hook. */
export function setBrokerBayClient(client: BrokerBayClient | undefined): void {
  override = client;
}

let live: BrokerBayClient | undefined;
let mock: BrokerBayClient | undefined;

export async function brokerBayClient(): Promise<BrokerBayClient> {
  if (override) return override;
  if (config().brokerbayLive) {
    if (!live) {
      const mod = await import("./live.js");
      live = new mod.LiveBrokerBayClient();
    }
    return live;
  }
  if (!mock) {
    const mod = await import("./mock.js");
    mock = new mod.MockBrokerBayClient();
  }
  return mock;
}

/** Parse "24 hours notice" / "2 hr notice" / "same day" style text into minutes. */
export function parseNoticeMinutes(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.match(/(\d+(?:\.\d+)?)\s*(hour|hr|h|day|d|minute|min)\w*\s*(?:'?s'?\s*)?(?:notice|advance)/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (unit.startsWith("d")) return Math.round(n * 24 * 60);
  if (unit.startsWith("h")) return Math.round(n * 60);
  return Math.round(n);
}
