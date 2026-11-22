import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { mapsClient } from "../channels/maps.js";
import { brokerBayClient, type BrokerBayListing, type DayAvailability } from "../channels/brokerbay/client.js";
import { BrokerBayNotVerified, BrokerBaySessionExpired } from "../channels/brokerbay/errors.js";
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
import type { BrokerbayListingRow, ShowingRequest } from "../db/schema.js";
import { alertSessionExpired, clearSessionAlert } from "./alerts.js";
import { confirmAndExecute, decideAction, proposeAction } from "./actions.js";
import {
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
      await alertSessionExpired();
      return "BROKERBAY LOGIN EXPIRED: tell Ray to run `npm run brokerbay:login` on his Mac and reply \"retry\". Don't try other BrokerBay tools until then.";
    }
    if (err instanceof BrokerBayNotVerified) return `NOT VERIFIED: ${err.message}`;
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

export function showingToolDefinitions(): Anthropic.Tool[] {
  return showingAgentTools.map((t) => t.definition);
}

export async function executeShowingTool(
  name: string,
  ctx: OperatorContext,
  input: Record<string, unknown>,
): Promise<{ result: string; isError: boolean }> {
  const tool = showingAgentTools.find((t) => t.definition.name === name);
  if (!tool) return { result: `Unknown tool: ${name}`, isError: true };
  try {
    return { result: await tool.handler(ctx, input), isError: false };
  } catch (err) {
    return { result: `Tool error: ${(err as Error).message}`, isError: true };
  }
}
