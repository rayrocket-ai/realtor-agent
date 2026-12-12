/**
 * BrokerBay client contract.
 *   - MockBrokerBayClient (BROKERBAY_MODE=mock): in-memory and deterministic, for
 *     tests, local development, and trying the bot before going live.
 *   - HybridBrokerBayClient (BROKERBAY_MODE=live): BrokerBay's own JSON API where
 *     the discovery recording has mapped it (api.ts), the web UI otherwise (live.ts),
 *     both on one shared browser session signed in by hand (session.ts).
 *
 * Failures that need a human are typed (errors.ts): an expired session, an
 * unverified account, or an operation not mapped yet.
 */
import { config } from "../../config.js";
import type { TimeWindow } from "../../showings/scheduler.js";

export interface BrokerBayListing {
  ref: string; // BrokerBay listing id or URL
  address: string;
  mlsNumber: string | null;
  status: string | null; // Active, Sold, Suspended…
  listPrice: number | null;
  yearBuilt: number | null;
  approximateAge: string | null; // e.g. "6-15" when the year isn't published
  size: string | null; // e.g. "1500-2000 sqft"
  bedrooms: string | null;
  bathrooms: string | null;
  listingAgent: string | null;
  listingAgentPhone: string | null;
  listingOffice: string | null;
  /** Showing instructions as written on the listing. */
  showingInstructions: string | null;
  /** Access/lockbox instructions as written on the listing (never a generated code). */
  accessInstructions: string | null;
  /** Minimum notice in minutes when the listing states one. */
  noticeMinutes: number | null;
  /** Longest showing the listing allows, in minutes. */
  maxDurationMin: number | null;
  /** true = go-and-show / auto-confirm; false = needs approval; null = unknown. */
  autoConfirm: boolean | null;
  restrictions: string | null;
}

export interface DayAvailability {
  date: string; // YYYY-MM-DD in the office timezone
  /** Windows in which BrokerBay lets you request a showing. Empty = nothing open that day. */
  open: TimeWindow[];
  /** Explicitly taken/blocked periods (booked showings, seller blocks). */
  blocked: TimeWindow[];
  /** Whether requests inside `open` auto-confirm (go-and-show) or need the listing side's approval. */
  autoConfirm: boolean;
  note: string | null;
}

export type AppointmentType = "buyer_broker";

export interface ShowingRequestInput {
  listingRef: string;
  startsAt: Date;
  durationMin: number;
  appointmentType?: AppointmentType;
  /** How BrokerBay should notify about this booking; null keeps BrokerBay's default. */
  notify?: string | null;
  clientName?: string | null;
  note?: string | null;
}

export type ShowingStatus = "requested" | "confirmed" | "declined" | "cancelled";

export interface ShowingRequestOutcome {
  ok: boolean;
  status: ShowingStatus;
  brokerbayRef: string | null;
  lockboxCode: string | null;
  accessInstructions: string | null;
  message: string;
}

export interface TourOutcome {
  tourRef: string | null;
  stops: ShowingRequestOutcome[];
}

export interface MyShowing {
  brokerbayRef: string;
  listingRef: string | null;
  address: string;
  startsAt: Date;
  status: ShowingStatus;
  accessInstructions: string | null;
  lockboxCode: string | null;
}

/** BrokerBay screens, by the labels in its left menu (Brokerage, Dashboard, Lockboxes, My Activities, Showings, My Favorites, Analytics, Contacts). */
export const BROKERBAY_SECTIONS = [
  "dashboard",
  "brokerage",
  "open_houses",
  "haves_wants",
  "lockboxes",
  "activities",
  "showings_buyer",
  "showings_seller",
  "favorites",
  "analytics",
  "contacts",
  "notifications",
] as const;
export type BrokerBaySection = (typeof BROKERBAY_SECTIONS)[number];

export interface SectionRead {
  section: BrokerBaySection;
  url: string;
  /** Compact JSON digest of what the screen loaded. */
  digest: string;
  payloadCount: number;
}

/** A showing other agents booked on one of Ray's listings. */
export interface IncomingShowing {
  brokerbayRef: string | null;
  listingRef: string | null;
  mlsNumber: string | null;
  address: string;
  startsAt: Date;
  durationMin: number | null;
  status: ShowingStatus | null;
  agentName: string | null;
  agentBrokerage: string | null;
  agentPhone: string | null;
  agentEmail: string | null;
  note: string | null;
}

export interface MyListing {
  ref: string;
  address: string;
  mlsNumber: string | null;
  status: string | null;
  listPrice: number | null;
}

export interface SellerContact {
  name: string;
  phone: string | null;
  email: string | null;
  /** How BrokerBay notifies this person about bookings: "sms", "email". */
  notifyBy: string[];
  /** Can accept/deny requests themselves. */
  canApprove: boolean;
}

export interface WeeklyAvailability {
  days: number[]; // 0=Sun … 6=Sat
  start: string; // "HH:MM"
  end: string;
}

/** Showing settings on one of Ray's listings. Listing facts (price, rooms, remarks) are NOT here: the MLS owns them. */
export interface ListingSettings {
  listingRef: string;
  approvalMode: "auto_confirm" | "approval_required" | null;
  maxDurationMin: number | null;
  allowOverlap: boolean | null;
  minNoticeMinutes: number | null;
  availability: WeeklyAvailability[];
  blocks: Array<{ start: Date; end: Date; reason: string | null }>;
  showingInstructions: string | null;
  accessInstructions: string | null;
  sellerContacts: SellerContact[];
  feedbackEnabled: boolean | null;
}

export interface ListingSettingsPatch {
  approvalMode?: "auto_confirm" | "approval_required";
  maxDurationMin?: number;
  allowOverlap?: boolean;
  minNoticeMinutes?: number;
  availability?: WeeklyAvailability[];
  addBlocks?: Array<{ start: Date; end: Date; reason: string | null }>;
  removeBlockStarts?: Date[];
  showingInstructions?: string;
  accessInstructions?: string;
  sellerContacts?: SellerContact[];
  feedbackEnabled?: boolean;
}

export type ShowingResponse =
  | { kind: "approve"; message?: string | null }
  | { kind: "deny"; message?: string | null }
  | { kind: "suggest"; startsAt: Date; message?: string | null };

export type LoginState =
  | { status: "ready" }
  | { status: "needs_login"; message: string }
  | { status: "error"; message: string };

export interface BrokerBayClient {
  /** Check the saved login still works. Never types credentials. */
  ensureLoggedIn(): Promise<LoginState>;
  /** Search by MLS number, address, or BrokerBay link. */
  findListing(query: string): Promise<BrokerBayListing[]>;
  /** Availability for one calendar day (office timezone). */
  getAvailability(listingRef: string, date: string): Promise<DayAvailability>;
  requestShowing(input: ShowingRequestInput): Promise<ShowingRequestOutcome>;
  cancelShowing(brokerbayRef: string, reason?: string): Promise<{ ok: boolean; message: string }>;
  /** Your bookings in a date range, with current status (for status tracking). */
  listMyShowings(from: Date, to: Date): Promise<MyShowing[]>;
  /** BrokerBay's native multi-listing tour, when available. */
  bookTour?(input: { name: string | null; stops: ShowingRequestInput[] }): Promise<TourOutcome>;

  // --- Anything else in BrokerBay (read-only) ---
  readSection?(section: BrokerBaySection): Promise<SectionRead>;

  // --- Ray's own listings (listing side) ---
  listIncomingShowings?(from: Date, to: Date): Promise<IncomingShowing[]>;
  listMyListings?(): Promise<MyListing[]>;
  getListingSettings?(listingRef: string): Promise<ListingSettings>;
  updateListingSettings?(listingRef: string, patch: ListingSettingsPatch): Promise<{ ok: boolean; message: string }>;
  respondToShowing?(brokerbayRef: string, response: ShowingResponse): Promise<{ ok: boolean; message: string }>;

  /** Which write operations work right now (live writes on the listing side need the discovery recording). */
  capabilities?(): { listingWrites: boolean };
}

/** Get an optional operation or throw BrokerBayNotDiscovered. */
export async function requireOp<K extends keyof BrokerBayClient>(client: BrokerBayClient, name: K): Promise<NonNullable<BrokerBayClient[K]>> {
  const fn = client[name];
  if (typeof fn !== "function") {
    const { BrokerBayNotDiscovered } = await import("./errors.js");
    throw new BrokerBayNotDiscovered(String(name));
  }
  return (fn as (...a: unknown[]) => unknown).bind(client) as NonNullable<BrokerBayClient[K]>;
}

export function listingWritesAvailable(client: BrokerBayClient): boolean {
  return client.capabilities?.().listingWrites ?? false;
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
      const mod = await import("./hybrid.js");
      live = mod.createHybridClient();
    }
    return live;
  }
  if (!mock) {
    const mod = await import("./mock.js");
    mock = new mod.MockBrokerBayClient();
  }
  return mock;
}

/** Parse "24 hours notice" / "2 hr notice" / "1 day advance" into minutes. */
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

/** Parse "max showing duration: 45 min" / "showings limited to 1 hour" into minutes. */
export function parseMaxDurationMinutes(text: string | null | undefined): number | null {
  if (!text) return null;
  const m =
    text.match(/max(?:imum)?\s*(?:showing\s*)?(?:duration|length|time)\s*(?:of|is|:)?\s*(\d+(?:\.\d+)?)\s*(hour|hr|h|minute|min)/i) ??
    text.match(/(?:showings?|visits?)\s*(?:are\s*)?limited\s*to\s*(\d+(?:\.\d+)?)\s*(hour|hr|h|minute|min)/i);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2]!.toLowerCase().startsWith("h") ? Math.round(n * 60) : Math.round(n);
}

/** An empty listing record with just the identity filled in. */
export function blankListing(ref: string, address: string): BrokerBayListing {
  return {
    ref,
    address,
    mlsNumber: null,
    status: null,
    listPrice: null,
    yearBuilt: null,
    approximateAge: null,
    size: null,
    bedrooms: null,
    bathrooms: null,
    listingAgent: null,
    listingAgentPhone: null,
    listingOffice: null,
    showingInstructions: null,
    accessInstructions: null,
    noticeMinutes: null,
    maxDurationMin: null,
    autoConfirm: null,
    restrictions: null,
  };
}
