import type Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import { config } from "../config.js";
import { mapsClient } from "../channels/maps.js";
import {
  brokerBayClient,
  type BrokerBayListing,
  type DayAvailability,
} from "../channels/brokerbay/client.js";
import {
  createEvent,
  deleteEvent,
  findFreeSlots,
  updateEvent,
} from "../channels/gcal/client.js";
import { getListingByMls, searchListingsByAddress } from "../listings/reso.js";
import {
  buildSchedule,
  nearestAllowedStarts,
  renderSchedule,
  type StopInput,
} from "../showings/scheduler.js";
import {
  createShowingRequests,
  showingRequestsByBatch,
  showingRequestsByIds,
  upcomingShowingRequests,
  updateShowingRequest,
} from "./store.js";
import type { ShowingRequest } from "../db/schema.js";

export interface OperatorContext {
  chatKey: string;
}

export interface OperatorTool {
  definition: Anthropic.Tool;
  handler: (
    ctx: OperatorContext,
    input: Record<string, unknown>,
  ) => Promise<string>;
}

const LOGIN_PREFIX = "LOGIN CODE REQUIRED";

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
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: config().TZ,
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

function dayOf(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: config().TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function parseDate(v: unknown, label: string): Date {
  const d = new Date(String(v ?? ""));
  if (Number.isNaN(d.getTime()))
    throw new Error(
      `${label} must be an ISO 8601 datetime (e.g. 2026-09-12T14:00:00-04:00).`,
    );
  return d;
}

/** Ensure the BrokerBay session is usable; returns a tool-facing message when it is not. */
async function loginGate(): Promise<string | null> {
  const bb = await brokerBayClient();
  const state = await bb.ensureLoggedIn();
  if (state.status === "ready") return null;
  if (state.status === "needs_code")
    return `${LOGIN_PREFIX}: ${state.prompt} Ask ${config().REALTOR_NAME} for the code, then call provide_login_code.`;
  return `BrokerBay login failed: ${state.message}`;
}

function describeListing(l: BrokerBayListing): string {
  return [
    `- ${l.address}${l.mlsNumber ? ` (MLS ${l.mlsNumber})` : ""} — ${l.status ?? "status unknown"}`,
    `  listing_ref: ${l.ref}`,
    l.listingAgent
      ? `  listing agent: ${l.listingAgent}${l.listingOffice ? `, ${l.listingOffice}` : ""}`
      : null,
    l.showingInstructions
      ? `  showing instructions: ${l.showingInstructions}`
      : null,
    l.noticeMinutes
      ? `  notice required: ${l.noticeMinutes >= 60 ? `${Math.round(l.noticeMinutes / 60)}h` : `${l.noticeMinutes}min`}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function describeAvailability(a: DayAvailability): string {
  const win = (w: { start: Date; end: Date }) =>
    `${fmtTime(w.start)}–${fmtTime(w.end)}`;
  return [
    `Availability on ${a.date}:`,
    `  open: ${a.open.length ? a.open.map(win).join(", ") : "nothing open"}`,
    a.blocked.length
      ? `  taken/blocked: ${a.blocked.map(win).join(", ")}`
      : null,
    a.autoConfirm
      ? "  requests in open slots auto-confirm"
      : "  requests need the listing side's approval",
    a.note ? `  note: ${a.note}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function toStop(
  key: string,
  address: string,
  a: DayAvailability,
  noticeMinutes: number | null,
): StopInput {
  return {
    key,
    address,
    available: a.open,
    blocked: a.blocked,
    earliestStart: noticeMinutes
      ? new Date(Date.now() + noticeMinutes * 60_000)
      : undefined,
  };
}

function describeRequest(r: ShowingRequest): string {
  return `- [${r.status}] ${r.propertyAddress}${r.mlsNumber ? ` (MLS ${r.mlsNumber})` : ""} ${fmt(r.startsAt)}–${fmtTime(r.endsAt)} (id: ${r.id}${r.brokerbayRef ? `, BrokerBay ref ${r.brokerbayRef}` : ""}${r.lockboxCode ? `, lockbox ${r.lockboxCode}` : ""}${r.error ? `, error: ${r.error}` : ""})`;
}

async function calendarSafe<T>(fn: () => Promise<T>): Promise<T | null> {
  if (!config().gmailEnabled) return null;
  try {
    return await fn();
  } catch (err) {
    console.warn(
      "[showing-agent] calendar update failed:",
      (err as Error).message,
    );
    return null;
  }
}

export const showingAgentTools: OperatorTool[] = [
  {
    definition: {
      name: "lookup_listing",
      description:
        "Resolve an MLS number, street address, or Realm/BrokerBay link to a listing. Returns the listing_ref to use with the other tools, plus status and showing instructions (notice requirements). Call once per listing.",
      input_schema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "MLS number (e.g. N1234567), address, or URL",
          },
        },
        required: ["query"],
      },
    },
    handler: async (_ctx, input) => {
      const query = String(input.query ?? "").trim();
      if (!query) return "Provide an MLS number, address, or link.";
      const c = config();
      const notes: string[] = [];

      // Licensed MLS feed first (fast, no browser) — gives the canonical address for BrokerBay search.
      let canonical = query;
      if (c.mlsEnabled) {
        try {
          const mls = query.match(/\b([A-Z]\d{7,8})\b/i)?.[1]?.toUpperCase();
          const hit = mls
            ? await getListingByMls(mls)
            : ((await searchListingsByAddress(query)).listings[0] ?? null);
          if (hit?.address) {
            canonical = `${hit.address}${hit.city ? `, ${hit.city}` : ""}`;
            notes.push(
              `MLS feed: ${canonical} — ${hit.mlsStatus ?? hit.status ?? "?"}, $${hit.listPrice?.toLocaleString("en-CA") ?? "?"}${hit.showingRequirements ? `, showing requirements: ${hit.showingRequirements}` : ""}`,
            );
          }
        } catch (err) {
          notes.push(`(MLS feed lookup failed: ${(err as Error).message})`);
        }
      }

      const gate = await loginGate();
      if (gate) return [gate, ...notes].join("\n");
      const bb = await brokerBayClient();
      const listings = await bb.findListing(
        /^https?:\/\//.test(query) ? query : canonical,
      );
      if (!listings.length && canonical !== query) {
        listings.push(...(await bb.findListing(query)));
      }
      if (!listings.length)
        return [`No BrokerBay listing found for "${query}".`, ...notes].join(
          "\n",
        );
      return [...listings.slice(0, 3).map(describeListing), ...notes].join(
        "\n",
      );
    },
  },
  {
    definition: {
      name: "get_showing_availability",
      description:
        "Read BrokerBay's showing availability for one listing on one day: open windows, taken/blocked periods, and whether requests auto-confirm. Use it to suggest alternative times when a requested slot is not free.",
      input_schema: {
        type: "object",
        properties: {
          listing_ref: {
            type: "string",
            description: "listing_ref from lookup_listing",
          },
          date: { type: "string", description: "YYYY-MM-DD in Toronto time" },
          requested_time: {
            type: "string",
            description:
              "Optional ISO 8601 time the realtor asked for; nearest open alternatives are returned relative to it",
          },
          duration_min: { type: "integer" },
        },
        required: ["listing_ref", "date"],
      },
    },
    handler: async (_ctx, input) => {
      const gate = await loginGate();
      if (gate) return gate;
      const date = String(input.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return "date must be YYYY-MM-DD.";
      const bb = await brokerBayClient();
      const a = await bb.getAvailability(String(input.listing_ref), date);
      const lines = [describeAvailability(a)];
      if (input.requested_time) {
        const requested = parseDate(input.requested_time, "requested_time");
        const dur = Number(
          input.duration_min ?? config().SHOWING_DEFAULT_DURATION_MIN,
        );
        const stop = toStop("x", "x", a, null);
        const alts = nearestAllowedStarts(stop, requested, dur, {
          count: 4,
          notBefore: new Date(),
        });
        const exact = alts.some((d) => d.getTime() === requested.getTime());
        lines.push(
          exact
            ? `Requested time ${fmt(requested)} is OPEN.`
            : `Requested time ${fmt(requested)} is NOT available. Nearest open starts: ${alts.length ? alts.map(fmt).join(", ") : "none that day"}.`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    definition: {
      name: "plan_showing_schedule",
      description:
        "Build a back-to-back showing plan for one or more listings on one day: checks BrokerBay availability for every stop, orders stops by real driving time from the office (or a given origin), and assigns start times after each drive. Saves the plan (status 'planned') and returns a batch_id plus each stop's request id. Nothing is submitted to BrokerBay until request_showings is called.",
      input_schema: {
        type: "object",
        properties: {
          stops: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                listing_ref: { type: "string" },
                address: { type: "string" },
                mls_number: { type: "string" },
              },
              required: ["listing_ref", "address"],
            },
          },
          window_start: {
            type: "string",
            description:
              "ISO 8601 earliest start (the requested time for a single stop)",
          },
          window_end: {
            type: "string",
            description: "ISO 8601 latest end (optional)",
          },
          duration_min: {
            type: "integer",
            description: `Minutes per showing (default ${config().SHOWING_DEFAULT_DURATION_MIN})`,
          },
          origin: {
            type: "string",
            description: "Start address if not the office",
          },
          client_name: { type: "string" },
        },
        required: ["stops", "window_start"],
      },
    },
    handler: async (ctx, input) => {
      const gate = await loginGate();
      if (gate) return gate;
      const c = config();
      const rawStops = Array.isArray(input.stops)
        ? (input.stops as Array<Record<string, unknown>>)
        : [];
      if (!rawStops.length || rawStops.length > 8) return "Provide 1–8 stops.";
      const windowStart = parseDate(input.window_start, "window_start");
      const windowEnd = input.window_end
        ? parseDate(input.window_end, "window_end")
        : undefined;
      const duration = Number(
        input.duration_min ?? c.SHOWING_DEFAULT_DURATION_MIN,
      );
      const origin = String(input.origin ?? "").trim() || c.OFFICE_ADDRESS;
      const date = dayOf(windowStart);

      const bb = await brokerBayClient();
      const stops: StopInput[] = [];
      const availabilityNotes: string[] = [];
      for (const s of rawStops) {
        const ref = String(s.listing_ref);
        const address = String(s.address);
        const a = await bb.getAvailability(ref, date);
        const listing = (await bb.findListing(ref).catch(() => []))[0];
        stops.push(toStop(ref, address, a, listing?.noticeMinutes ?? null));
        if (a.note) availabilityNotes.push(`${address}: ${a.note}`);
      }

      let matrix: Array<Array<number | null>>;
      let matrixNote = "";
      try {
        matrix = await mapsClient().driveMatrix([
          origin,
          ...stops.map((s) => s.address),
        ]);
      } catch (err) {
        matrixNote = `(drive times unavailable: ${(err as Error).message}; using flat 25-min estimates)`;
        matrix = [
          [0, ...stops.map(() => 25)],
          ...stops.map(() => [25, ...stops.map(() => 25)]),
        ];
      }

      const plan = buildSchedule({
        stops,
        matrixMinutes: matrix,
        windowStart,
        windowEnd,
        durationMin: duration,
      });
      const batchId = crypto.randomUUID();
      const rows = await createShowingRequests(
        plan.legs.map((leg, i) => {
          const src = rawStops.find(
            (s) => String(s.listing_ref) === leg.stop.key,
          );
          return {
            chatKey: ctx.chatKey,
            batchId,
            stopIndex: i,
            propertyAddress: leg.stop.address,
            mlsNumber: src?.mls_number ? String(src.mls_number) : null,
            listingRef: leg.stop.key,
            clientName: input.client_name ? String(input.client_name) : null,
            startsAt: leg.startsAt,
            endsAt: leg.endsAt,
            travelMinutesFromPrev: leg.travelMinutesFromPrev,
            status: "planned",
          };
        }),
      );

      const lines = [
        `Plan batch_id: ${batchId} (${rows.length} of ${stops.length} stops placed)${matrixNote ? ` ${matrixNote}` : ""}`,
        renderSchedule(plan, c.TZ, {
          originLabel: origin === c.OFFICE_ADDRESS ? "office" : origin,
        }),
        ...rows.map(
          (r, i) =>
            `  stop ${i + 1} request_id: ${r.id} starts_at: ${r.startsAt.toISOString()}`,
        ),
      ];
      const shifted = plan.legs.filter((l) => l.waitMinutes >= 15);
      if (shifted.length) {
        lines.push(
          `Note: ${shifted.map((l) => `${l.stop.address} starts ${l.waitMinutes} min later than the earliest arrival because earlier slots are taken`).join("; ")}.`,
        );
      }
      if (
        stops.length === 1 &&
        plan.legs[0] &&
        plan.legs[0].startsAt.getTime() !== windowStart.getTime()
      ) {
        const alts = nearestAllowedStarts(stops[0]!, windowStart, duration, {
          count: 3,
          notBefore: new Date(),
        });
        lines.push(
          `Requested ${fmt(windowStart)} is not open; nearest open starts: ${alts.map(fmt).join(", ")}.`,
        );
      }
      if (availabilityNotes.length)
        lines.push(`BrokerBay notes: ${availabilityNotes.join(" | ")}`);
      lines.push(
        c.SHOWING_AGENT_BOOKING === "auto"
          ? "Call request_showings with this batch_id to submit."
          : `Show this plan to ${c.REALTOR_NAME}; call request_showings with the batch_id once they confirm (or immediately if they already said to just book it).`,
      );
      return lines.join("\n");
    },
  },
  {
    definition: {
      name: "request_showings",
      description:
        "Submit planned showing requests to BrokerBay (by batch_id or specific request ids). Each becomes 'requested' (awaiting the listing side) or 'confirmed' (auto-confirm), and is added to the realtor's Google Calendar when connected. Stops whose slot got taken in the meantime come back with alternatives instead of being booked.",
      input_schema: {
        type: "object",
        properties: {
          batch_id: { type: "string" },
          request_ids: { type: "array", items: { type: "string" } },
          client_name: {
            type: "string",
            description: "Buyer name to put on the request (optional)",
          },
          note: {
            type: "string",
            description: "Note to the listing agent (optional)",
          },
        },
      },
    },
    handler: async (_ctx, input) => {
      const gate = await loginGate();
      if (gate) return gate;
      const ids = Array.isArray(input.request_ids)
        ? input.request_ids.map(String)
        : [];
      const rows = input.batch_id
        ? await showingRequestsByBatch(String(input.batch_id))
        : await showingRequestsByIds(ids);
      const pending = rows.filter(
        (r) => r.status === "planned" || r.status === "failed",
      );
      if (!pending.length)
        return rows.length
          ? "Those requests were already submitted:\n" +
              rows.map(describeRequest).join("\n")
          : "No planned requests found for that batch/ids.";

      const c = config();
      const bb = await brokerBayClient();
      const out: string[] = [];
      for (const r of pending) {
        const durationMin = Math.round(
          (r.endsAt.getTime() - r.startsAt.getTime()) / 60_000,
        );
        const clientName = input.client_name
          ? String(input.client_name)
          : r.clientName;
        let result;
        try {
          result = await bb.requestShowing({
            listingRef: r.listingRef ?? r.propertyAddress,
            startsAt: r.startsAt,
            durationMin,
            clientName,
            note: input.note ? String(input.note) : r.note,
          });
        } catch (err) {
          const message = (err as Error).message;
          if (message.startsWith("LOGIN_CODE_REQUIRED")) {
            out.push(
              `${LOGIN_PREFIX}: ${message.replace("LOGIN_CODE_REQUIRED: ", "")} Ask for the code, call provide_login_code, then call request_showings again for the remaining stops.`,
            );
            break;
          }
          await updateShowingRequest(r.id, {
            status: "failed",
            error: message.slice(0, 500),
          });
          out.push(`✗ ${r.propertyAddress} ${fmt(r.startsAt)}: ${message}`);
          continue;
        }
        if (!result.ok) {
          const a = await bb
            .getAvailability(
              r.listingRef ?? r.propertyAddress,
              dayOf(r.startsAt),
            )
            .catch(() => null);
          const alts = a
            ? nearestAllowedStarts(
                toStop("x", r.propertyAddress, a, null),
                r.startsAt,
                durationMin,
                { count: 3, notBefore: new Date() },
              )
            : [];
          await updateShowingRequest(r.id, {
            status: "failed",
            error: result.message,
          });
          out.push(
            `✗ ${r.propertyAddress} ${fmt(r.startsAt)}: ${result.message}${alts.length ? ` Nearest open: ${alts.map(fmtTime).join(", ")}.` : ""} (request_id ${r.id} — reschedule_showing_request to move it)`,
          );
          continue;
        }
        const gcalEventId = await calendarSafe(() =>
          createEvent({
            summary: `Showing: ${r.propertyAddress}${r.mlsNumber ? ` (MLS ${r.mlsNumber})` : ""}${clientName ? ` — ${clientName}` : ""}`,
            description: `Requested via BrokerBay by ${c.REALTOR_NAME}'s showing assistant.${result.brokerbayRef ? `\nBrokerBay ref: ${result.brokerbayRef}` : ""}`,
            location: r.propertyAddress,
            start: r.startsAt,
            end: r.endsAt,
          }),
        );
        await updateShowingRequest(r.id, {
          status: result.status,
          brokerbayRef: result.brokerbayRef,
          lockboxCode: result.lockboxCode,
          instructions: result.instructions,
          clientName,
          note: input.note ? String(input.note) : r.note,
          gcalEventId: gcalEventId ?? null,
          error: null,
        });
        out.push(
          `✓ ${r.propertyAddress} ${fmt(r.startsAt)}–${fmtTime(r.endsAt)}: ${result.status === "confirmed" ? "CONFIRMED" : "requested, waiting for the listing agent"}${result.lockboxCode ? ` (lockbox ${result.lockboxCode})` : ""}${result.instructions ? ` — ${result.instructions}` : ""}${gcalEventId ? " · on your calendar" : ""}`,
        );
      }
      return out.join("\n");
    },
  },
  {
    definition: {
      name: "reschedule_showing_request",
      description:
        "Move one of this assistant's showing requests to a new start time (cancels the old BrokerBay request when it was already submitted and requests the new time).",
      input_schema: {
        type: "object",
        properties: {
          request_id: { type: "string" },
          new_starts_at: { type: "string", description: "ISO 8601" },
        },
        required: ["request_id", "new_starts_at"],
      },
    },
    handler: async (_ctx, input) => {
      const gate = await loginGate();
      if (gate) return gate;
      const [r] = await showingRequestsByIds([String(input.request_id)]);
      if (!r) return "No such request id.";
      const newStart = parseDate(input.new_starts_at, "new_starts_at");
      const durationMs = r.endsAt.getTime() - r.startsAt.getTime();
      const newEnd = new Date(newStart.getTime() + durationMs);
      const bb = await brokerBayClient();
      if (
        r.brokerbayRef &&
        (r.status === "requested" || r.status === "confirmed")
      ) {
        const cancelled = await bb.cancelShowing(
          r.brokerbayRef,
          "Rescheduling",
        );
        if (!cancelled.ok)
          return `Could not cancel the existing BrokerBay request: ${cancelled.message}`;
      }
      const result = await bb.requestShowing({
        listingRef: r.listingRef ?? r.propertyAddress,
        startsAt: newStart,
        durationMin: Math.round(durationMs / 60_000),
        clientName: r.clientName,
        note: r.note,
      });
      if (!result.ok) {
        await updateShowingRequest(r.id, {
          status: "failed",
          error: result.message,
          startsAt: newStart,
          endsAt: newEnd,
          brokerbayRef: null,
        });
        return `✗ ${r.propertyAddress}: ${result.message}`;
      }
      if (r.gcalEventId)
        await calendarSafe(() =>
          updateEvent(r.gcalEventId!, { start: newStart, end: newEnd }),
        );
      await updateShowingRequest(r.id, {
        startsAt: newStart,
        endsAt: newEnd,
        status: result.status,
        brokerbayRef: result.brokerbayRef,
        lockboxCode: result.lockboxCode,
        error: null,
      });
      return `✓ ${r.propertyAddress} moved to ${fmt(newStart)}: ${result.status === "confirmed" ? "CONFIRMED" : "requested, waiting for the listing agent"}.`;
    },
  },
  {
    definition: {
      name: "cancel_showing_request",
      description:
        "Cancel one of this assistant's showing requests in BrokerBay and on the calendar.",
      input_schema: {
        type: "object",
        properties: {
          request_id: { type: "string" },
          reason: { type: "string" },
        },
        required: ["request_id"],
      },
    },
    handler: async (_ctx, input) => {
      const [r] = await showingRequestsByIds([String(input.request_id)]);
      if (!r) return "No such request id.";
      if (r.status === "cancelled") return "Already cancelled.";
      if (
        r.brokerbayRef &&
        (r.status === "requested" || r.status === "confirmed")
      ) {
        const gate = await loginGate();
        if (gate) return gate;
        const bb = await brokerBayClient();
        const res = await bb.cancelShowing(
          r.brokerbayRef,
          input.reason ? String(input.reason) : undefined,
        );
        if (!res.ok) return `Could not cancel in BrokerBay: ${res.message}`;
      }
      if (r.gcalEventId) await calendarSafe(() => deleteEvent(r.gcalEventId!));
      await updateShowingRequest(r.id, { status: "cancelled" });
      return `Cancelled ${r.propertyAddress} ${fmt(r.startsAt)}.`;
    },
  },
  {
    definition: {
      name: "list_showing_requests",
      description:
        "List showings this assistant planned/requested in a date range (default: today through 14 days out), with ids and statuses.",
      input_schema: {
        type: "object",
        properties: {
          from: { type: "string", description: "ISO 8601" },
          to: { type: "string", description: "ISO 8601" },
        },
      },
    },
    handler: async (_ctx, input) => {
      const from = input.from
        ? parseDate(input.from, "from")
        : new Date(Date.now() - 6 * 3_600_000);
      const to = input.to
        ? parseDate(input.to, "to")
        : new Date(Date.now() + 14 * 86_400_000);
      const rows = await upcomingShowingRequests(from, to);
      return rows.length
        ? rows.map(describeRequest).join("\n")
        : "No showing requests in that range.";
    },
  },
  {
    definition: {
      name: "check_my_calendar",
      description:
        "Free slots on the realtor's own Google Calendar within working hours (to avoid double-booking).",
      input_schema: {
        type: "object",
        properties: {
          range_start: { type: "string" },
          range_end: { type: "string" },
          duration_min: { type: "integer" },
        },
        required: ["range_start", "range_end"],
      },
    },
    handler: async (_ctx, input) => {
      if (!config().gmailEnabled)
        return "Google Calendar is not connected; skip the calendar check.";
      const start = parseDate(input.range_start, "range_start");
      const end = parseDate(input.range_end, "range_end");
      const slots = await findFreeSlots(
        start,
        end,
        Number(input.duration_min ?? config().SHOWING_DEFAULT_DURATION_MIN),
      );
      return slots.length
        ? "Free (Toronto time):\n" +
            slots
              .slice(0, 12)
              .map((s) => `- ${fmt(s.start)}`)
              .join("\n")
        : "No free slots in that window.";
    },
  },
  {
    definition: {
      name: "provide_login_code",
      description:
        "Submit the one-time PropTx/Realm authorization code the realtor received, to finish signing in to BrokerBay.",
      input_schema: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
      },
    },
    handler: async (_ctx, input) => {
      const bb = await brokerBayClient();
      const state = await bb.submitLoginCode(String(input.code ?? ""));
      if (state.status === "ready")
        return "Signed in to BrokerBay. Continue with the previous request.";
      if (state.status === "needs_code")
        return `${LOGIN_PREFIX}: ${state.prompt}`;
      return `Login failed: ${state.message}`;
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
