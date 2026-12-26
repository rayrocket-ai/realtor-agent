import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { mapsClient } from "../channels/maps.js";
import {
  BROKERBAY_SECTIONS,
  brokerBayClient,
  listingWritesAvailable,
  requireOp,
  type BrokerBayListing,
  type BrokerBaySection,
  type DayAvailability,
  type ListingSettings,
  type ListingSettingsPatch,
  type SellerContact,
  type WeeklyAvailability,
} from "../channels/brokerbay/client.js";
import { BrokerBayNotDiscovered, BrokerBayNotVerified, BrokerBaySessionExpired } from "../channels/brokerbay/errors.js";
import { addressMatches } from "../feedback/engine.js";
import { routeForDay, listingSideForDay } from "./day.js";
import { sellerShowingsLink, syncIncoming } from "./listing-side.js";
import { findFreeSlots } from "../channels/gcal/client.js";
import { getShowingDetails, searchListingsByAddress } from "../listings/reso.js";
import {
  buildSchedule,
  clampDuration,
  nearestAllowedStarts,
  preferredStart,
  PREFERRED_OFFSETS_MIN,
  slotAllowed,
  type StopInput,
} from "../showings/scheduler.js";
import { renderTourSummaryHtml, renderTourSummaryText, escapeHtml } from "../showings/summary.js";
import type { BrokerbayListingRow, Listing, ShowingRequest } from "../db/schema.js";
import { crmTools } from "./crm-tools.js";
import { alertSessionExpired, clearSessionAlert } from "./alerts.js";
import { confirmAndExecute, decideAction, proposeAction } from "./actions.js";
import {
  activeListings,
  getListingShowing,
  listingShowingsBetween,
  updateListing,
  createShowingRequests,
  createTour,
  getAction,
  getTour,
  listingsByRefs,
  openActions,
  showingRequestsByIds,
  showingRequestsByTour,
  upcomingShowingRequests,
  upsertListing,
} from "./store.js";

export interface OperatorContext {
  chatKey: string;
  /** When Ray's message that started this turn arrived. Confirmations need a message newer than the proposal. */
  turnStartedAt: Date;
  /** Actions proposed during this turn; the caller attaches Confirm/Cancel buttons to them. */
  proposedActionIds: string[];
}

export interface OperatorTool {
  definition: Anthropic.Tool;
  handler: (ctx: OperatorContext, input: Record<string, unknown>) => Promise<string>;
}

function fmt(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: config().TZ,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

function fmtTime(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, hour: "numeric", minute: "2-digit" }).format(d);
}

function dayOf(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function parseDate(v: unknown, label: string): Date {
  const d = new Date(String(v ?? ""));
  if (Number.isNaN(d.getTime())) throw new Error(`${label} must be an ISO 8601 datetime with offset (e.g. 2026-11-28T14:00:00-05:00).`);
  return d;
}

function durationRules(listingMax?: number | null) {
  const c = config();
  return { defaultMin: c.SHOWING_DEFAULT_DURATION_MIN, minMin: c.SHOWING_MIN_DURATION_MIN, maxMin: c.SHOWING_MAX_DURATION_MIN, listingMaxMin: listingMax };
}

/** Run a BrokerBay step; turn an expired login into a clear message (and one alert to Ray). */
async function withBrokerBay<T>(fn: () => Promise<T>): Promise<T | string> {
  try {
    const out = await fn();
    await clearSessionAlert().catch(() => {});
    return out;
  } catch (err) {
    if (err instanceof BrokerBaySessionExpired) {
      await alertSessionExpired(err.message);
      return `BROKERBAY SIGN-IN FAILED (automatic sign-in couldn't fix it: ${err.message}). Tell Ray briefly; he has been alerted with details. Don't try other BrokerBay tools in this turn.`;
    }
    if (err instanceof BrokerBayNotVerified) return `NOT VERIFIED: ${err.message}`;
    if (err instanceof BrokerBayNotDiscovered) {
      return `NOT AVAILABLE YET: ${err.message} Tell Ray this part of BrokerBay hasn't been mapped yet (it needs the one-time discovery recording), and point him to BrokerBay for now. Try read_brokerbay for information.`;
    }
    throw err;
  }
}

function toRow(l: BrokerBayListing): Parameters<typeof upsertListing>[0] {
  return {
    ref: l.ref,
    mlsNumber: l.mlsNumber,
    address: l.address,
    listPrice: l.listPrice,
    yearBuilt: l.yearBuilt,
    approximateAge: l.approximateAge,
    size: l.size,
    bedrooms: l.bedrooms,
    bathrooms: l.bathrooms,
    listingAgent: l.listingAgent,
    listingAgentPhone: l.listingAgentPhone,
    listingOffice: l.listingOffice,
    showingInstructions: l.showingInstructions,
    accessInstructions: l.accessInstructions,
    noticeMinutes: l.noticeMinutes,
    maxDurationMin: l.maxDurationMin,
    autoConfirm: l.autoConfirm,
    restrictions: l.restrictions,
    raw: { status: l.status },
  };
}

/** Fill gaps in the BrokerBay listing from the licensed MLS feed (price, age, size, agent phone). */
async function enrichFromMls(l: BrokerBayListing): Promise<BrokerBayListing> {
  if (!config().mlsEnabled) return l;
  try {
    const details = l.mlsNumber ? await getShowingDetails(l.mlsNumber) : null;
    const mls = details?.listing ?? (await searchListingsByAddress(l.address)).listings[0] ?? null;
    if (!mls) return l;
    return {
      ...l,
      mlsNumber: l.mlsNumber ?? mls.mlsNumber,
      listPrice: l.listPrice ?? mls.listPrice,
      yearBuilt: l.yearBuilt ?? mls.yearBuilt,
      approximateAge: l.approximateAge ?? mls.approximateAge,
      size: l.size ?? details?.size ?? null,
      bedrooms: l.bedrooms ?? (mls.bedrooms != null ? String(mls.bedrooms) : null),
      bathrooms: l.bathrooms ?? (mls.bathrooms != null ? String(mls.bathrooms) : null),
      listingAgent: l.listingAgent ?? mls.listingAgent,
      listingAgentPhone: l.listingAgentPhone ?? details?.agentPhone ?? null,
      listingOffice: l.listingOffice ?? mls.listingOffice,
      showingInstructions: l.showingInstructions ?? mls.showingRequirements, // showing workflow: allowed by field policy
    };
  } catch (err) {
    console.warn("[showing-agent] MLS enrichment failed:", (err as Error).message);
    return l;
  }
}

function describeListing(l: BrokerbayListingRow | BrokerBayListing): string {
  const age = l.yearBuilt ? `built ${l.yearBuilt}` : l.approximateAge ? `age ${l.approximateAge} yrs` : null;
  return [
    `- ${l.address}${l.mlsNumber ? ` (MLS ${l.mlsNumber})` : ""}`,
    `  listing_ref: ${l.ref}`,
    [l.listPrice ? `$${l.listPrice.toLocaleString("en-CA")}` : null, age, l.size, l.bedrooms ? `${l.bedrooms} bd` : null].filter(Boolean).join(" · ") || null,
    l.listingAgent ? `  listing agent: ${l.listingAgent}${l.listingAgentPhone ? ` · ${l.listingAgentPhone}` : ""}` : null,
    l.showingInstructions ? `  showing instructions: ${l.showingInstructions}` : null,
    l.accessInstructions ? `  access (as written): ${l.accessInstructions}` : null,
    l.noticeMinutes ? `  notice required: ${l.noticeMinutes >= 60 ? `${Math.round(l.noticeMinutes / 60)}h` : `${l.noticeMinutes} min`}` : null,
    l.maxDurationMin ? `  max showing length: ${l.maxDurationMin} min` : null,
    l.autoConfirm === true ? "  go-and-show (auto-confirm)" : l.autoConfirm === false ? "  needs listing brokerage approval" : null,
  ]
    .filter(Boolean)
    .map((x) => (x!.startsWith("  ") || x!.startsWith("-") ? x! : `  ${x}`))
    .join("\n");
}

function describeAvailability(a: DayAvailability): string {
  const win = (w: { start: Date; end: Date }) => `${fmtTime(w.start)}–${fmtTime(w.end)}`;
  return [
    `Availability on ${a.date}:`,
    `  open: ${a.open.length ? a.open.map(win).join(", ") : "nothing open"}`,
    a.blocked.length ? `  taken/blocked: ${a.blocked.map(win).join(", ")}` : null,
    a.autoConfirm ? "  open slots auto-confirm (go-and-show)" : "  requests need the listing brokerage's approval",
    a.note ? `  note: ${a.note}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function describeRequest(r: ShowingRequest): string {
  return `- [${r.status}] ${r.propertyAddress}${r.mlsNumber ? ` (MLS ${r.mlsNumber})` : ""} ${fmt(r.startsAt)}–${fmtTime(r.endsAt)} (request_id: ${r.id}${r.brokerbayRef ? `, BrokerBay ref ${r.brokerbayRef}` : ""}${r.error ? `, problem: ${r.error}` : ""})`;
}

async function cachedOrFetch(refs: string[]): Promise<Map<string, BrokerbayListingRow>> {
  const cached = await listingsByRefs(refs);
  const bb = await brokerBayClient();
  for (const ref of refs) {
    if (cached.has(ref)) continue;
    const found = (await bb.findListing(ref))[0];
    if (found) {
      const enriched = await enrichFromMls(found);
      await upsertListing({ ...toRow(enriched), ref });
    }
  }
  return listingsByRefs(refs);
}

export const showingAgentTools: OperatorTool[] = [
  {
    definition: {
      name: "lookup_listing",
      description:
        "Find a listing by MLS number, street address, or BrokerBay/Realm link. Returns the listing_ref for the other tools, price, age, size, listing agent and phone, showing/access instructions as written, notice, max showing length, and whether it auto-confirms. Call once per listing.",
      input_schema: {
        type: "object",
        properties: { query: { type: "string", description: "MLS number (e.g. N1234567), address, or URL" } },
        required: ["query"],
      },
    },
    handler: async (_ctx, input) => {
      const query = String(input.query ?? "").trim();
      if (!query) return "Give me an MLS number, address, or link.";
      const res = await withBrokerBay(async () => {
        const bb = await brokerBayClient();
        const listings = await bb.findListing(query);
        const out: string[] = [];
        for (const l of listings.slice(0, 3)) {
          const enriched = await enrichFromMls(l);
          await upsertListing(toRow(enriched));
          out.push(describeListing(enriched));
        }
        return out.length ? out.join("\n") : `No BrokerBay listing found for "${query}". It may be sold, off the market, or typed differently.`;
      });
      return res;
    },
  },
  {
    definition: {
      name: "get_showing_availability",
      description:
        "BrokerBay availability for one listing on one day: open (light green) windows, taken/blocked periods, and auto-confirm. With requested_time it also checks that time, then +30, −30 and +60 minutes, in that order.",
      input_schema: {
        type: "object",
        properties: {
          listing_ref: { type: "string", description: "listing_ref from lookup_listing" },
          date: { type: "string", description: "YYYY-MM-DD, Toronto time" },
          requested_time: { type: "string", description: "Optional ISO 8601 time Ray asked for" },
          duration_min: { type: "integer" },
        },
        required: ["listing_ref", "date"],
      },
    },
    handler: async (_ctx, input) => {
      const date = String(input.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "date must be YYYY-MM-DD.";
      const ref = String(input.listing_ref);
      return withBrokerBay(async () => {
        const bb = await brokerBayClient();
        const a = await bb.getAvailability(ref, date);
        const lines = [describeAvailability(a)];
        if (input.requested_time) {
          const requested = parseDate(input.requested_time, "requested_time");
          const listing = (await listingsByRefs([ref])).get(ref);
          const dur = clampDuration(Number(input.duration_min) || null, durationRules(listing?.maxDurationMin));
          const stop: StopInput = { key: ref, address: ref, available: a.open, blocked: a.blocked };
          const tried = PREFERRED_OFFSETS_MIN.map((off) => {
            const t = new Date(requested.getTime() + off * 60_000);
            const ok = t.getTime() >= Date.now() && slotAllowed(stop, t, dur);
            return `${fmtTime(t)} ${ok ? "open" : "taken"}`;
          });
          const pick = preferredStart(stop, requested, dur, { notBefore: new Date() });
          lines.push(`Checked (${dur} min): ${tried.join(", ")}.`);
          lines.push(pick ? `Best start by Ray's rule: ${fmt(pick)}.` : "Nothing open that day.");
          if (!pick || pick.getTime() !== requested.getTime()) {
            const alts = nearestAllowedStarts(stop, requested, dur, { count: 4, notBefore: new Date() });
            if (alts.length) lines.push(`Other open starts: ${alts.map(fmtTime).join(", ")}.`);
          }
        }
        return lines.join("\n");
      });
    },
  },
  {
    definition: {
      name: "plan_showing_schedule",
      description:
        "Plan showings for one or more listings on one day and PROPOSE booking them. Reads each listing's availability, orders the stops by real driving time from the start point, puts the first showing at the requested time (or +30/−30/+60), and chains the rest back to back (showing length + drive + buffer). It books nothing: Ray gets the itinerary with Confirm/Cancel buttons, and only his confirmation sends anything to BrokerBay.",
      input_schema: {
        type: "object",
        properties: {
          stops: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: { listing_ref: { type: "string" }, address: { type: "string" } },
              required: ["listing_ref"],
            },
          },
          window_start: { type: "string", description: "ISO 8601 time of the FIRST showing (Ray's requested start)" },
          window_end: { type: "string", description: "ISO 8601 latest end (optional)" },
          duration_min: { type: "integer", description: "Minutes per showing (15–30, default 30; capped by each listing's maximum)" },
          origin: { type: "string", description: "Start address if not the office" },
          client_name: { type: "string", description: "The buyer client this tour is for" },
        },
        required: ["stops", "window_start"],
      },
    },
    handler: async (ctx, input) => {
      const c = config();
      const rawStops = Array.isArray(input.stops) ? (input.stops as Array<Record<string, unknown>>) : [];
      if (!rawStops.length || rawStops.length > 8) return "Give 1–8 stops.";
      const windowStart = parseDate(input.window_start, "window_start");
      const windowEnd = input.window_end ? parseDate(input.window_end, "window_end") : undefined;
      const origin = String(input.origin ?? "").trim() || c.OFFICE_ADDRESS;
      const clientName = input.client_name ? String(input.client_name).trim() : null;
      const date = dayOf(windowStart);
      const refs = rawStops.map((s) => String(s.listing_ref));

      const planned = await withBrokerBay(async () => {
        const bb = await brokerBayClient();
        const listings = await cachedOrFetch(refs);
        const stops: StopInput[] = [];
        const notes: string[] = [];
        for (const [i, ref] of refs.entries()) {
          const l = listings.get(ref);
          const address = l?.address ?? String(rawStops[i]!.address ?? ref);
          const a = await bb.getAvailability(ref, date);
          stops.push({
            key: ref,
            address,
            durationMin: clampDuration(Number(input.duration_min) || null, durationRules(l?.maxDurationMin)),
            available: a.open,
            blocked: a.blocked,
            earliestStart: l?.noticeMinutes ? new Date(Date.now() + l.noticeMinutes * 60_000) : undefined,
          });
          if (a.note) notes.push(`${address}: ${a.note}`);
        }
        return { stops, notes, listings };
      });
      if (typeof planned === "string") return planned;
      const { stops, notes, listings } = planned;

      let matrix: Array<Array<number | null>>;
      let matrixNote = "";
      try {
        matrix = await mapsClient().driveMatrix([origin, ...stops.map((s) => s.address)]);
      } catch (err) {
        matrixNote = ` (drive times unavailable: ${(err as Error).message}; used 25-min estimates)`;
        matrix = [[0, ...stops.map(() => 25)], ...stops.map(() => [25, ...stops.map(() => 25)])];
      }
      const plan = buildSchedule({
        stops,
        matrixMinutes: matrix,
        windowStart,
        windowEnd,
        durationMin: c.SHOWING_DEFAULT_DURATION_MIN,
        padMin: c.SHOWING_BUFFER_MIN,
        notBefore: new Date(),
      });
      if (!plan.legs.length) {
        return [
          "None of the stops fit that window.",
          ...plan.unplaced.map((u) => `✗ ${u.stop.address}: open ${u.alternatives.length ? u.alternatives.map(fmtTime).join(", ") : "nothing that day"}`),
        ].join("\n");
      }

      const tour = await createTour({ chatKey: ctx.chatKey, clientName, tourDate: date, origin, windowStart, windowEnd, totalDriveMinutes: plan.totalDriveMinutes, status: "proposed" });
      const rows = await createShowingRequests(
        plan.legs.map((leg, i) => ({
          chatKey: ctx.chatKey,
          tourId: tour.id,
          stopIndex: i,
          propertyAddress: leg.stop.address,
          mlsNumber: listings.get(leg.stop.key)?.mlsNumber ?? null,
          listingRef: leg.stop.key,
          clientName,
          startsAt: leg.startsAt,
          endsAt: leg.endsAt,
          travelMinutesFromPrev: leg.travelMinutesFromPrev,
          status: "planned",
        })),
      );

      // A new plan for the same day and listings replaces an older unconfirmed one.
      const supersedes: string[] = [];
      for (const a of await openActions(ctx.chatKey)) {
        if (a.kind !== "book_tour" || a.status !== "proposed") continue;
        const old = await getTour(String(a.payload.tourId));
        if (!old || old.tourDate !== date) continue;
        const oldRefs = (await showingRequestsByTour(old.id)).map((r) => r.listingRef);
        if (oldRefs.some((r) => r && refs.includes(r))) supersedes.push(a.id);
      }

      const summaryInput = { tour, rows, listings, timeZone: c.TZ };
      const unplacedText = plan.unplaced.map(
        (u) => `✗ ${u.stop.address} didn't fit${u.alternatives.length ? `; open: ${u.alternatives.map(fmtTime).join(", ")}` : "; nothing open that day"}.`,
      );
      const moved = plan.legs.filter((l) => l.waitMinutes !== 0).map((l) =>
        l.waitMinutes < 0 ? `${l.stop.address} starts ${-l.waitMinutes} min earlier (asked-for time taken)` : `${l.stop.address} starts ${l.waitMinutes} min later (earlier slots taken)`,
      );
      const footer = [...unplacedText, ...(moved.length ? [`Note: ${moved.join("; ")}.`] : []), ...(notes.length ? [`BrokerBay notes: ${notes.join(" | ")}`] : [])];
      const action = await proposeAction({
        chatKey: ctx.chatKey,
        kind: "book_tour",
        payload: { tourId: tour.id },
        summary: [renderTourSummaryText(summaryInput), ...footer, "", "Book these in BrokerBay?"].join("\n"),
        summaryHtml: [renderTourSummaryHtml(summaryInput), ...footer.map(escapeHtml), "", "<b>Book these in BrokerBay?</b>"].join("\n"),
        supersedes,
      });

      if (c.SHOWING_AGENT_BOOKING === "auto") {
        const report = await confirmAndExecute(action.id, "auto", null);
        return `AUTO MODE: booked without asking.\n${report.text}`;
      }
      ctx.proposedActionIds.push(action.id);
      return [
        `PROPOSED (action_id ${action.id}), nothing sent yet. ${rows.length} of ${stops.length} stops placed${matrixNote}.`,
        ...rows.map((r, i) => `${i + 1}. ${fmtTime(r.startsAt)}–${fmtTime(r.endsAt)} ${r.propertyAddress} (${r.travelMinutesFromPrev} min drive) request_id ${r.id}`),
        ...footer,
        "The full itinerary card with Confirm/Cancel buttons is sent to Ray automatically right after your reply. Keep your reply short, mention anything that didn't fit or moved, and don't say anything is booked.",
      ].join("\n");
    },
  },
  {
    definition: {
      name: "confirm_pending_action",
      description:
        "Act on Ray's typed answer to a proposal (e.g. he replied \"yes\", \"book it\", \"retry\", or \"no, cancel\"). Only works when Ray's message in this turn came after the proposal. Never call it on your own initiative.",
      input_schema: {
        type: "object",
        properties: {
          action_id: { type: "string" },
          decision: { type: "string", enum: ["confirm", "cancel"] },
        },
        required: ["action_id", "decision"],
      },
    },
    handler: async (ctx, input) => {
      const id = String(input.action_id ?? "");
      const a = await getAction(id);
      if (!a || a.chatKey !== ctx.chatKey) return "No such action in this chat.";
      // Enforced: a confirmation must come from a message Ray sent after seeing the proposal.
      if (a.proposedAt.getTime() >= ctx.turnStartedAt.getTime()) {
        return "Not allowed: Ray hasn't answered this proposal yet. Wait for his reply or his button tap.";
      }
      if (input.decision === "cancel") return (await decideAction(id, "cancel", "chat_reply", ctx.chatKey)).message;
      const report = await confirmAndExecute(id, "chat_reply", ctx.chatKey);
      return report.text;
    },
  },
  {
    definition: {
      name: "reschedule_showing_request",
      description: "Propose moving one of the bot's showings to a new start time. Ray confirms before anything changes in BrokerBay.",
      input_schema: {
        type: "object",
        properties: { request_id: { type: "string" }, new_starts_at: { type: "string", description: "ISO 8601" } },
        required: ["request_id", "new_starts_at"],
      },
    },
    handler: async (ctx, input) => {
      const [r] = await showingRequestsByIds([String(input.request_id)]);
      if (!r) return "No such request id.";
      const newStart = parseDate(input.new_starts_at, "new_starts_at");
      const action = await proposeAction({
        chatKey: ctx.chatKey,
        kind: "reschedule_showing",
        payload: { requestId: r.id, newStartsAt: newStart.toISOString() },
        summary: `Move ${r.propertyAddress} from ${fmt(r.startsAt)} to ${fmt(newStart)}? The current BrokerBay request is cancelled and the new time requested.`,
      });
      ctx.proposedActionIds.push(action.id);
      return `PROPOSED (action_id ${action.id}); Ray will get Confirm/Cancel buttons. Nothing changed yet.`;
    },
  },
  {
    definition: {
      name: "cancel_showing_request",
      description: "Propose cancelling one of the bot's showings. Ray confirms before BrokerBay is touched.",
      input_schema: {
        type: "object",
        properties: { request_id: { type: "string" }, reason: { type: "string" } },
        required: ["request_id"],
      },
    },
    handler: async (ctx, input) => {
      const [r] = await showingRequestsByIds([String(input.request_id)]);
      if (!r) return "No such request id.";
      if (r.status === "cancelled") return "Already cancelled.";
      const action = await proposeAction({
        chatKey: ctx.chatKey,
        kind: "cancel_showing",
        payload: { requestId: r.id, reason: input.reason ? String(input.reason) : null },
        summary: `Cancel ${r.propertyAddress} on ${fmt(r.startsAt)} (${r.status})?`,
      });
      ctx.proposedActionIds.push(action.id);
      return `PROPOSED (action_id ${action.id}); Ray will get Confirm/Cancel buttons. Nothing changed yet.`;
    },
  },
  {
    definition: {
      name: "list_showing_requests",
      description: "The bot's showings in a date range (default: now to 14 days out) with statuses and ids, plus proposals still waiting for Ray.",
      input_schema: {
        type: "object",
        properties: { from: { type: "string" }, to: { type: "string" } },
      },
    },
    handler: async (ctx, input) => {
      const from = input.from ? parseDate(input.from, "from") : new Date(Date.now() - 6 * 3_600_000);
      const to = input.to ? parseDate(input.to, "to") : new Date(Date.now() + 14 * 86_400_000);
      const rows = (await upcomingShowingRequests(from, to)).filter((r) => r.status !== "planned");
      const open = await openActions(ctx.chatKey);
      return [
        rows.length ? rows.map(describeRequest).join("\n") : "No showings sent to BrokerBay in that range.",
        open.length ? `Waiting for Ray:\n${open.map((a) => `- action_id ${a.id} [${a.status}] ${a.summary.split("\n")[0]}`).join("\n")}` : null,
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  {
    definition: {
      name: "check_my_calendar",
      description: "Free slots on Ray's own Google Calendar within working hours (to avoid double-booking).",
      input_schema: {
        type: "object",
        properties: { range_start: { type: "string" }, range_end: { type: "string" }, duration_min: { type: "integer" } },
        required: ["range_start", "range_end"],
      },
    },
    handler: async (_ctx, input) => {
      if (!config().gmailEnabled) return "Google Calendar isn't connected; skip the calendar check.";
      const slots = await findFreeSlots(
        parseDate(input.range_start, "range_start"),
        parseDate(input.range_end, "range_end"),
        Number(input.duration_min ?? config().SHOWING_DEFAULT_DURATION_MIN),
      );
      return slots.length ? "Free (Toronto time):\n" + slots.slice(0, 12).map((s) => `- ${fmt(s.start)}`).join("\n") : "No free slots in that window.";
    },
  },
];


// ---------- listing side + anything in BrokerBay ----------

async function resolveMyListing(query: string): Promise<{ listing: Listing | null; ref: string | null }> {
  const q = query.trim();
  const mine = await activeListings();
  const hit =
    mine.find((l) => l.id === q || l.brokerbayRef === q || (l.mlsNumber && l.mlsNumber.toUpperCase() === q.toUpperCase())) ??
    mine.find((l) => addressMatches(l.propertyAddress, q));
  if (hit) return { listing: hit, ref: hit.brokerbayRef };
  try {
    const bb = await brokerBayClient();
    const list = await requireOp(bb, "listMyListings");
    const found = (await list()).find((l) => l.ref === q || l.mlsNumber === q.toUpperCase() || addressMatches(l.address, q));
    if (found) return { listing: null, ref: found.ref };
  } catch {
    /* not readable */
  }
  return { listing: null, ref: q.startsWith("mock:") || /^https?:\/\//.test(q) ? q : null };
}

function describeSettings(s: ListingSettings): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return [
    `approval: ${s.approvalMode === "auto_confirm" ? "auto-confirm (go and show)" : s.approvalMode === "approval_required" ? "needs approval" : "unknown"}`,
    s.maxDurationMin ? `max showing: ${s.maxDurationMin} min` : null,
    s.allowOverlap != null ? `overlapping showings: ${s.allowOverlap ? "allowed" : "not allowed"}` : null,
    s.minNoticeMinutes ? `notice: ${s.minNoticeMinutes >= 60 ? `${s.minNoticeMinutes / 60}h` : `${s.minNoticeMinutes} min`}` : null,
    s.availability.length ? `available: ${s.availability.map((a) => `${a.days.map((d) => days[d]).join("/")} ${a.start}–${a.end}`).join("; ")}` : null,
    s.blocks.length ? `blocked: ${s.blocks.map((b) => `${fmt(b.start)}–${fmtTime(b.end)}${b.reason ? ` (${b.reason})` : ""}`).join("; ")}` : null,
    s.showingInstructions ? `showing instructions: ${s.showingInstructions}` : null,
    s.accessInstructions ? `access: ${s.accessInstructions}` : null,
    s.sellerContacts.length
      ? `seller contacts: ${s.sellerContacts.map((c) => `${c.name} (${[c.phone, c.email].filter(Boolean).join(", ")}; notified by ${c.notifyBy.join("+") || "nothing"}${c.canApprove ? "; can approve" : ""})`).join("; ")}`
      : "seller contacts: none",
    s.feedbackEnabled != null ? `feedback requests: ${s.feedbackEnabled ? "on" : "off"}` : null,
  ]
    .filter(Boolean)
    .map((x) => `  ${x}`)
    .join("\n");
}

function parsePatch(input: Record<string, unknown>): { patch: ListingSettingsPatch; lines: string[] } {
  const patch: ListingSettingsPatch = {};
  const lines: string[] = [];
  if (input.approval_mode === "auto_confirm" || input.approval_mode === "approval_required") {
    patch.approvalMode = input.approval_mode;
    lines.push(`approval → ${input.approval_mode === "auto_confirm" ? "auto-confirm (go and show)" : "needs approval"}`);
  }
  if (typeof input.max_duration_min === "number") {
    patch.maxDurationMin = input.max_duration_min;
    lines.push(`max showing → ${input.max_duration_min} min`);
  }
  if (typeof input.allow_overlap === "boolean") {
    patch.allowOverlap = input.allow_overlap;
    lines.push(`overlapping showings → ${input.allow_overlap ? "allowed" : "not allowed"}`);
  }
  if (typeof input.min_notice_minutes === "number") {
    patch.minNoticeMinutes = input.min_notice_minutes;
    lines.push(`notice → ${input.min_notice_minutes} min`);
  }
  if (Array.isArray(input.availability)) {
    patch.availability = input.availability as WeeklyAvailability[];
    lines.push(`weekly availability → ${JSON.stringify(input.availability)}`);
  }
  if (Array.isArray(input.add_blocks)) {
    patch.addBlocks = (input.add_blocks as Array<Record<string, unknown>>).map((b) => ({
      start: parseDate(b.start, "add_blocks.start"),
      end: parseDate(b.end, "add_blocks.end"),
      reason: b.reason ? String(b.reason) : null,
    }));
    for (const b of patch.addBlocks) lines.push(`block ${fmt(b.start)}–${fmtTime(b.end)}${b.reason ? ` (${b.reason})` : ""}`);
  }
  if (Array.isArray(input.remove_block_starts)) {
    patch.removeBlockStarts = (input.remove_block_starts as unknown[]).map((d) => parseDate(d, "remove_block_starts"));
    for (const d of patch.removeBlockStarts) lines.push(`remove the block starting ${fmt(d)}`);
  }
  if (typeof input.showing_instructions === "string") {
    patch.showingInstructions = input.showing_instructions;
    lines.push(`showing instructions → "${input.showing_instructions}"`);
  }
  if (typeof input.access_instructions === "string") {
    patch.accessInstructions = input.access_instructions;
    lines.push(`access instructions → "${input.access_instructions}"`);
  }
  if (Array.isArray(input.seller_contacts)) {
    patch.sellerContacts = (input.seller_contacts as Array<Record<string, unknown>>).map((c) => ({
      name: String(c.name ?? ""),
      phone: c.phone ? String(c.phone) : null,
      email: c.email ? String(c.email) : null,
      notifyBy: Array.isArray(c.notify_by) ? (c.notify_by as unknown[]).map(String) : [],
      canApprove: Boolean(c.can_approve),
    })) as SellerContact[];
    lines.push(`seller contacts → ${patch.sellerContacts.map((c) => `${c.name} (notified by ${c.notifyBy.join("+") || "nothing"})`).join(", ")}`);
  }
  if (typeof input.feedback_enabled === "boolean") {
    patch.feedbackEnabled = input.feedback_enabled;
    lines.push(`feedback requests → ${input.feedback_enabled ? "on" : "off"}`);
  }
  return { patch, lines };
}

export const brokerbayKnowledgeTools: OperatorTool[] = [
  {
    definition: {
      name: "read_brokerbay",
      description: `Read any part of BrokerBay to answer Ray's questions (read-only). Sections, as named in BrokerBay's left menu: ${BROKERBAY_SECTIONS.join(", ")}. Returns a compact digest of the data that screen loads (showings, lockboxes, activity, contacts, analytics, notifications…). Answer only from what it returns.`,
      input_schema: {
        type: "object",
        properties: { section: { type: "string", enum: [...BROKERBAY_SECTIONS] } },
        required: ["section"],
      },
    },
    handler: async (_ctx, input) =>
      withBrokerBay(async () => {
        const bb = await brokerBayClient();
        const read = await requireOp(bb, "readSection");
        const r = await read(String(input.section) as BrokerBaySection);
        return `BrokerBay ${r.section} (${r.payloadCount} data source(s)):\n${r.digest}`;
      }),
  },
  {
    definition: {
      name: "list_my_listings",
      description: "Ray's own listings in BrokerBay with upcoming showing requests on each.",
      input_schema: { type: "object", properties: {} },
    },
    handler: async () => {
      const upcoming = await listingShowingsBetween(new Date(), new Date(Date.now() + 14 * 86_400_000));
      let rows: Array<{ ref: string | null; address: string; mls: string | null; id: string | null }> = [];
      try {
        const bb = await brokerBayClient();
        const list = await requireOp(bb, "listMyListings");
        rows = (await list()).map((l) => ({ ref: l.ref, address: l.address, mls: l.mlsNumber, id: null }));
      } catch {
        rows = (await activeListings()).map((l) => ({ ref: l.brokerbayRef, address: l.propertyAddress, mls: l.mlsNumber, id: l.id }));
      }
      if (!rows.length) return "No listings known yet. They appear as soon as a showing request comes in, or Ray can add them on the dashboard (My Listings).";
      const mine = await activeListings();
      return rows
        .map((r) => {
          const local = mine.find((l) => (r.ref && l.brokerbayRef === r.ref) || addressMatches(l.propertyAddress, r.address));
          const n = local ? upcoming.filter((u) => u.listingId === local.id) : [];
          const pending = n.filter((u) => u.status === "requested").length;
          return `- ${r.address}${r.mls ? ` (MLS ${r.mls})` : ""} listing_ref: ${r.ref ?? local?.id ?? "?"} · ${n.length} showing(s) next 2 weeks${pending ? `, ${pending} waiting for approval` : ""}`;
        })
        .join("\n");
    },
  },
  {
    definition: {
      name: "get_listing_settings",
      description: "Showing settings on one of Ray's listings: approval mode (auto-confirm vs approval), max showing length, overlapping showings, notice, weekly availability and blocked times, showing and access instructions, seller contacts and how they're notified, feedback requests.",
      input_schema: { type: "object", properties: { listing: { type: "string", description: "listing_ref, MLS number, or address" } }, required: ["listing"] },
    },
    handler: async (_ctx, input) => {
      const { listing, ref } = await resolveMyListing(String(input.listing ?? ""));
      if (!ref && !listing) return "I don't know that listing. Try list_my_listings.";
      return withBrokerBay(async () => {
        const bb = await brokerBayClient();
        try {
          const get = await requireOp(bb, "getListingSettings");
          const settings = await get(ref ?? listing!.id);
          if (listing) await updateListing(listing.id, { showingSettings: settings as unknown as Record<string, unknown>, settingsFetchedAt: new Date() });
          return `Showing settings for ${listing?.propertyAddress ?? ref}:\n${describeSettings(settings)}`;
        } catch (err) {
          if (err instanceof BrokerBayNotDiscovered && listing?.showingSettings) {
            return `Last known settings for ${listing.propertyAddress} (as of ${listing.settingsFetchedAt ? fmt(listing.settingsFetchedAt) : "?"}):\n${JSON.stringify(listing.showingSettings)}`;
          }
          throw err;
        }
      });
    },
  },
  {
    definition: {
      name: "change_listing_settings",
      description:
        "PROPOSE changes to a listing's showing settings (Ray confirms before BrokerBay is changed): approval mode, max length, overlap, notice, weekly availability, blocked times, showing/access instructions, seller contacts and how they're notified, feedback requests. Never price, rooms, remarks or other listing facts: those belong to the MLS.",
      input_schema: {
        type: "object",
        properties: {
          listing: { type: "string", description: "listing_ref, MLS number, or address" },
          approval_mode: { type: "string", enum: ["auto_confirm", "approval_required"] },
          max_duration_min: { type: "integer" },
          allow_overlap: { type: "boolean" },
          min_notice_minutes: { type: "integer" },
          availability: {
            type: "array",
            items: { type: "object", properties: { days: { type: "array", items: { type: "integer" } }, start: { type: "string" }, end: { type: "string" } } },
            description: "Weekly windows; days 0=Sun…6=Sat, times HH:MM",
          },
          add_blocks: { type: "array", items: { type: "object", properties: { start: { type: "string" }, end: { type: "string" }, reason: { type: "string" } } } },
          remove_block_starts: { type: "array", items: { type: "string" } },
          showing_instructions: { type: "string" },
          access_instructions: { type: "string" },
          seller_contacts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                phone: { type: "string" },
                email: { type: "string" },
                notify_by: { type: "array", items: { type: "string", enum: ["sms", "email"] } },
                can_approve: { type: "boolean" },
              },
            },
          },
          feedback_enabled: { type: "boolean" },
        },
        required: ["listing"],
      },
    },
    handler: async (ctx, input) => {
      const { listing, ref } = await resolveMyListing(String(input.listing ?? ""));
      if (!ref && !listing) return "I don't know that listing. Try list_my_listings.";
      const { patch, lines } = parsePatch(input);
      if (!lines.length) return "No changes given.";
      const address = listing?.propertyAddress ?? ref!;
      const bb = await brokerBayClient();
      if (!listingWritesAvailable(bb)) {
        return `NOT AVAILABLE YET: changing listing settings from here needs the BrokerBay discovery recording. Give Ray the exact changes to make in BrokerBay himself:\n${lines.map((l) => `- ${l}`).join("\n")}`;
      }
      const action = await proposeAction({
        chatKey: ctx.chatKey,
        kind: "update_listing_settings",
        payload: { listingRef: ref ?? listing!.id, listingId: listing?.id ?? null, address, patch: JSON.parse(JSON.stringify(patch)) },
        summary: `Change showing settings on ${address}:\n${lines.map((l) => `• ${l}`).join("\n")}`,
        summaryHtml: `<b>Change showing settings on ${escapeHtml(address)}:</b>\n${lines.map((l) => `• ${escapeHtml(l)}`).join("\n")}`,
      });
      ctx.proposedActionIds.push(action.id);
      return `PROPOSED (action_id ${action.id}); Ray gets the change list to confirm. Nothing changed yet.`;
    },
  },
  {
    definition: {
      name: "list_showing_requests_on_my_listings",
      description: "Showings other agents booked or requested on Ray's listings (default: next 14 days), with agent, brokerage, phone, status, and request ids.",
      input_schema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } } },
    },
    handler: async (_ctx, input) => {
      await syncIncoming().catch(() => null); // freshest data when BrokerBay is readable
      const from = input.from ? parseDate(input.from, "from") : new Date(Date.now() - 3_600_000);
      const to = input.to ? parseDate(input.to, "to") : new Date(Date.now() + 14 * 86_400_000);
      const rows = await listingShowingsBetween(from, to);
      if (!rows.length) return "No showings on your listings in that range.";
      const byId = new Map((await activeListings()).map((l) => [l.id, l]));
      return rows
        .map(
          (r) =>
            `- [${r.status}] ${byId.get(r.listingId)?.propertyAddress ?? "listing"} ${r.startsAt ? fmt(r.startsAt) : "?"}${r.durationMin ? ` (${r.durationMin} min)` : ""} · ${[r.agentName, r.agentBrokerage, r.agentPhone].filter(Boolean).join(" · ") || "agent unknown"} (request_id ${r.id})`,
        )
        .join("\n");
    },
  },
  {
    definition: {
      name: "respond_to_showing_request",
      description: "PROPOSE answering a showing request on one of Ray's listings: approve, deny, or suggest another time (with an optional message to the showing agent). Ray confirms before BrokerBay is touched.",
      input_schema: {
        type: "object",
        properties: {
          request_id: { type: "string" },
          decision: { type: "string", enum: ["approve", "deny", "suggest"] },
          suggested_start: { type: "string", description: "ISO 8601, for suggest" },
          message: { type: "string" },
        },
        required: ["request_id", "decision"],
      },
    },
    handler: async (ctx, input) => {
      const row = await getListingShowing(String(input.request_id ?? ""));
      if (!row) return "No such request id. Use list_showing_requests_on_my_listings.";
      const bb = await brokerBayClient();
      if (!listingWritesAvailable(bb) || !row.brokerbayRef) {
        return `NOT AVAILABLE YET: answering requests from here needs the BrokerBay discovery recording. Ray can ${input.decision} it in BrokerBay: ${sellerShowingsLink()}`;
      }
      const decision = String(input.decision);
      const suggested = decision === "suggest" ? parseDate(input.suggested_start, "suggested_start") : null;
      const what = decision === "approve" ? "Approve" : decision === "deny" ? "Deny" : `Suggest ${fmt(suggested!)} instead of`;
      const action = await proposeAction({
        chatKey: ctx.chatKey,
        kind: "respond_showing",
        payload: { listingShowingId: row.id, decision, suggestedStart: suggested?.toISOString() ?? null, message: input.message ? String(input.message) : null },
        summary: `${what} ${row.agentName ?? "the"} showing${row.startsAt ? ` on ${fmt(row.startsAt)}` : ""}?${input.message ? `\nMessage: ${input.message}` : ""}`,
      });
      ctx.proposedActionIds.push(action.id);
      return `PROPOSED (action_id ${action.id}); Ray confirms before anything is sent.`;
    },
  },
  {
    definition: {
      name: "route_my_day",
      description: "Ray's showings for a day (the bot's bookings plus anything booked directly in BrokerBay) in time order, with drive times, too-tight gaps flagged, a Google Maps route link, and the showings other agents have on his listings that day.",
      input_schema: {
        type: "object",
        properties: { date: { type: "string", description: "YYYY-MM-DD (default today)" }, origin: { type: "string" } },
      },
    },
    handler: async (_ctx, input) => {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(input.date ?? "")) ? String(input.date) : dayOf(new Date());
      const route = await routeForDay(date, String(input.origin ?? "").trim() || config().OFFICE_ADDRESS);
      const theirs = await listingSideForDay(date);
      return [`Your showings ${date}:`, route, theirs.length ? `\nOn your listings:\n${theirs.join("\n")}` : ""].join("\n").trim();
    },
  },
];

function allOperatorTools(): OperatorTool[] {
  return [...showingAgentTools, ...brokerbayKnowledgeTools, ...(config().highLevelEnabled ? crmTools : [])];
}

export function showingToolDefinitions(): Anthropic.Tool[] {
  return allOperatorTools().map((t) => t.definition);
}

export async function executeShowingTool(
  name: string,
  ctx: OperatorContext,
  input: Record<string, unknown>,
): Promise<{ result: string; isError: boolean }> {
  const tool = allOperatorTools().find((t) => t.definition.name === name);
  if (!tool) return { result: `Unknown tool: ${name}`, isError: true };
  try {
    return { result: await tool.handler(ctx, input), isError: false };
  } catch (err) {
    return { result: `Tool error: ${(err as Error).message}`, isError: true };
  }
}
