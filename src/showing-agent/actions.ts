/**
 * Confirm-before-anything, enforced in code. The model (or the planner) can
 * only PROPOSE an outward BrokerBay action; this file runs it, deterministically
 * and exactly once, after Ray confirms. Every action row is also the audit log:
 * what was proposed, who confirmed it and how, and what happened.
 */
import { config } from "../config.js";
import {
  brokerBayClient,
  requireOp,
  type ListingSettingsPatch,
  type ShowingRequestInput,
  type ShowingRequestOutcome,
} from "../channels/brokerbay/client.js";
import { BrokerBayNotDiscovered, BrokerBayNotVerified, BrokerBaySessionExpired } from "../channels/brokerbay/errors.js";
import { createEvent, deleteEvent, updateEvent } from "../channels/gcal/client.js";
import { nearestAllowedStarts } from "../showings/scheduler.js";
import { renderTourSummaryHtml, renderTourSummaryText } from "../showings/summary.js";
import type { PendingAction, ShowingRequest } from "../db/schema.js";
import { queueNoteForAction } from "./crm-notes.js";
import { alertSessionExpired, clearSessionAlert } from "./alerts.js";
import {
  createAction,
  getAction,
  getListingById,
  getListingShowing,
  updateListing,
  updateListingShowing,
  getTour,
  listingsByRefs,
  openActions,
  showingRequestsByIds,
  showingRequestsByTour,
  transitionAction,
  updateAction,
  updateShowingRequest,
  updateTour,
} from "./store.js";

export const ACTION_TTL_MS = 24 * 60 * 60 * 1000;

export type ActionKind = "book_tour" | "cancel_showing" | "reschedule_showing" | "respond_showing" | "update_listing_settings";
export type DecidedVia = "telegram_button" | "dashboard" | "cli" | "chat_reply" | "auto";

export interface ActionReport {
  ok: boolean;
  text: string;
  html?: string;
  /** The action can be run again later (e.g. after re-login). */
  retryable?: boolean;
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

async function calendarSafe<T>(fn: () => Promise<T>): Promise<T | null> {
  if (!config().gmailEnabled) return null;
  try {
    return await fn();
  } catch (err) {
    console.warn("[showing-agent] calendar update failed:", (err as Error).message);
    return null;
  }
}

// ---------- propose / decide ----------

export async function proposeAction(input: {
  chatKey: string;
  kind: ActionKind;
  payload: Record<string, unknown>;
  summary: string;
  summaryHtml?: string | null;
  supersedes?: string[]; // ids of earlier proposals this one replaces
}): Promise<PendingAction> {
  for (const id of input.supersedes ?? []) {
    await transitionAction(id, ["proposed"], { status: "superseded", decidedAt: new Date() });
  }
  return createAction({
    chatKey: input.chatKey,
    kind: input.kind,
    payload: input.payload,
    summary: input.summary,
    summaryHtml: input.summaryHtml ?? null,
    status: "proposed",
    expiresAt: new Date(Date.now() + ACTION_TTL_MS),
  });
}

function describeClosed(a: PendingAction): string {
  switch (a.status) {
    case "done":
      return "That was already done.";
    case "executing":
      return "That's already running.";
    case "cancelled":
      return "That was cancelled.";
    case "expired":
      return "That proposal expired (24h). Ask me to plan it again.";
    case "superseded":
      return "That plan was replaced by a newer one.";
    case "failed":
      return "That already ran and failed; ask me to re-plan it.";
    default:
      return `That action is ${a.status}.`;
  }
}

/** Record Ray's decision. Only a still-open, unexpired proposal can be decided. */
export async function decideAction(
  id: string,
  decision: "confirm" | "cancel",
  via: DecidedVia,
  by: string | null,
): Promise<{ ok: boolean; action: PendingAction | null; message: string }> {
  const current = await getAction(id);
  if (!current) return { ok: false, action: null, message: "I can't find that action." };
  if (current.status === "proposed" && current.expiresAt.getTime() < Date.now()) {
    await transitionAction(id, ["proposed"], { status: "expired" });
    return { ok: false, action: current, message: describeClosed({ ...current, status: "expired" }) };
  }
  const patch = { decidedAt: new Date(), decidedVia: via, decidedBy: by };
  if (decision === "cancel") {
    const row = await transitionAction(id, ["proposed", "confirmed"], { ...patch, status: "cancelled" });
    if (!row) return { ok: false, action: current, message: describeClosed(current) };
    if (row.kind === "book_tour") await cancelPlannedTour(String(row.payload.tourId));
    return { ok: true, action: row, message: "Cancelled. Nothing was sent to BrokerBay." };
  }
  const row = await transitionAction(id, ["proposed"], { ...patch, status: "confirmed" });
  if (row) return { ok: true, action: row, message: "Confirmed." };
  // Already confirmed (e.g. waiting for a re-login): allow it to run again.
  if (current.status === "confirmed") return { ok: true, action: current, message: "Already confirmed." };
  return { ok: false, action: current, message: describeClosed(current) };
}

async function cancelPlannedTour(tourId: string): Promise<void> {
  const rows = await showingRequestsByTour(tourId);
  for (const r of rows) if (r.status === "planned") await updateShowingRequest(r.id, { status: "cancelled" });
  await updateTour(tourId, { status: "cancelled" });
}

/** Confirm (if needed) and run. The single entry point for every confirmation path. */
export async function confirmAndExecute(id: string, via: DecidedVia, by: string | null): Promise<ActionReport> {
  const decided = await decideAction(id, "confirm", via, by);
  if (!decided.ok) return { ok: false, text: decided.message };
  return executeAction(id);
}

/** Run a confirmed action. Atomic claim, so a double tap never books twice. */
export async function executeAction(id: string): Promise<ActionReport> {
  const claimed = await transitionAction(id, ["confirmed"], { status: "executing" });
  if (!claimed) {
    const a = await getAction(id);
    return { ok: false, text: a ? describeClosed(a) : "I can't find that action." };
  }
  let report: ActionReport;
  try {
    report =
      claimed.kind === "book_tour"
        ? await runBookTour(claimed)
        : claimed.kind === "cancel_showing"
          ? await runCancel(claimed)
          : claimed.kind === "reschedule_showing"
            ? await runReschedule(claimed)
            : claimed.kind === "respond_showing"
              ? await runRespond(claimed)
              : claimed.kind === "update_listing_settings"
                ? await runUpdateSettings(claimed)
                : { ok: false, text: `Unknown action kind ${claimed.kind}` };
  } catch (err) {
    report = await handleRunError(err);
  }
  await updateAction(id, {
    status: report.retryable ? "confirmed" : report.ok ? "done" : "failed",
    executedAt: new Date(),
    result: report.text.slice(0, 4000),
    error: report.ok ? null : report.text.slice(0, 500),
  });
  await queueNoteForAction(claimed).catch((err) => console.error("[crm-notes]", (err as Error).message));
  return report;
}

async function handleRunError(err: unknown): Promise<ActionReport> {
  if (err instanceof BrokerBaySessionExpired) {
    await alertSessionExpired(err.message);
    return {
      ok: false,
      retryable: true,
      text: `I couldn't get into BrokerBay to finish this (${err.message}). Nothing was sent. Reply "retry" once it's sorted and I'll pick up where I stopped.`,
    };
  }
  if (err instanceof BrokerBayNotVerified) return { ok: false, text: err.message };
  if (err instanceof BrokerBayNotDiscovered) {
    return {
      ok: false,
      text: `I can't do that in BrokerBay from here yet: that screen hasn't been mapped (it needs the one-time discovery recording). Nothing was changed. You can do it in BrokerBay directly: ${config().BROKERBAY_URL}`,
    };
  }
  return { ok: false, text: `Something went wrong: ${(err as Error).message}` };
}

// ---------- book a tour ----------

function outcomeLine(r: ShowingRequest, o: ShowingRequestOutcome): string {
  return `✓ ${fmtTime(r.startsAt)} ${r.propertyAddress}: ${o.status === "confirmed" ? "CONFIRMED" : "requested, waiting for the listing brokerage"}`;
}

async function runBookTour(action: PendingAction): Promise<ActionReport> {
  const tourId = String(action.payload.tourId ?? "");
  const tour = await getTour(tourId);
  if (!tour) return { ok: false, text: "That tour no longer exists." };
  const all = await showingRequestsByTour(tourId);
  const todo = all.filter((r) => r.status === "planned");
  if (!todo.length) return { ok: true, text: "Every stop of that tour was already sent." };

  const bb = await brokerBayClient();
  const login = await bb.ensureLoggedIn();
  if (login.status !== "ready") {
    if (login.status === "needs_login") throw new BrokerBaySessionExpired(login.message);
    return { ok: false, retryable: true, text: `BrokerBay isn't reachable right now: ${login.message}` };
  }
  await clearSessionAlert();
  await updateTour(tourId, { status: "booking" });

  const c = config();
  const notify = c.BROKERBAY_NOTIFY || null;
  const input = (r: ShowingRequest): ShowingRequestInput => ({
    listingRef: r.listingRef ?? r.propertyAddress,
    startsAt: r.startsAt,
    durationMin: Math.round((r.endsAt.getTime() - r.startsAt.getTime()) / 60_000),
    appointmentType: "buyer_broker",
    notify,
    clientName: tour.clientName,
    note: r.note,
  });

  const lines: string[] = [];
  const outcomes = new Map<string, ShowingRequestOutcome>();
  let stopReason: string | null = null;

  // Native BrokerBay tour first, when there are several stops and it's available.
  if (todo.length > 1 && bb.bookTour) {
    try {
      const res = await bb.bookTour({ name: tour.clientName, stops: todo.map(input) });
      res.stops.forEach((o, i) => outcomes.set(todo[i]!.id, o));
      if (res.tourRef) await updateTour(tourId, { brokerbayTourRef: res.tourRef });
    } catch (err) {
      if (!(err instanceof BrokerBayNotDiscovered)) throw err;
    }
  }

  for (const r of todo) {
    let o = outcomes.get(r.id);
    if (!o) {
      try {
        o = await bb.requestShowing(input(r));
      } catch (err) {
        if (err instanceof BrokerBaySessionExpired) {
          await alertSessionExpired((err as Error).message);
          stopReason = "I lost the BrokerBay sign-in partway through and couldn't get back in. The stops marked planned were NOT sent. Reply \"retry\" to send them.";
          break;
        }
        if (err instanceof BrokerBayNotVerified) {
          stopReason = err.message;
          break;
        }
        await updateShowingRequest(r.id, { status: "failed", error: (err as Error).message.slice(0, 300) });
        lines.push(`✗ ${fmtTime(r.startsAt)} ${r.propertyAddress}: ${(err as Error).message}`);
        continue;
      }
    }
    if (!o.ok) {
      const durationMin = Math.round((r.endsAt.getTime() - r.startsAt.getTime()) / 60_000);
      const a = await bb.getAvailability(r.listingRef ?? r.propertyAddress, dayOf(r.startsAt)).catch(() => null);
      const alts = a
        ? nearestAllowedStarts({ key: r.id, address: r.propertyAddress, available: a.open, blocked: a.blocked }, r.startsAt, durationMin, {
            count: 3,
            notBefore: new Date(),
          })
        : [];
      await updateShowingRequest(r.id, { status: "failed", error: o.message });
      lines.push(`✗ ${fmtTime(r.startsAt)} ${r.propertyAddress}: ${o.message}${alts.length ? ` Open instead: ${alts.map(fmtTime).join(", ")}.` : ""}`);
      continue;
    }
    const gcalEventId = await calendarSafe(() =>
      createEvent({
        summary: `Showing: ${r.propertyAddress}${tour.clientName ? ` — ${tour.clientName}` : ""}`,
        description: `Requested in BrokerBay by ${c.REALTOR_NAME}'s showing bot.${o!.brokerbayRef ? `\nBrokerBay ref: ${o!.brokerbayRef}` : ""}`,
        location: r.propertyAddress,
        start: r.startsAt,
        end: r.endsAt,
      }),
    );
    await updateShowingRequest(r.id, {
      status: o.status,
      brokerbayRef: o.brokerbayRef,
      lockboxCode: o.lockboxCode,
      instructions: o.accessInstructions,
      gcalEventId,
      error: null,
    });
    lines.push(outcomeLine(r, o));
  }

  const after = await showingRequestsByTour(tourId);
  const sent = after.filter((r) => r.status === "requested" || r.status === "confirmed").length;
  const stillPlanned = after.filter((r) => r.status === "planned").length;
  await updateTour(tourId, {
    status: stillPlanned ? "planned" : sent === after.length ? "booked" : sent ? "partially_booked" : "failed",
  });

  const listings = await listingsByRefs(after.map((r) => r.listingRef).filter((x): x is string => Boolean(x)));
  const summaryInput = { tour, rows: after, listings, timeZone: c.TZ };
  const head = stopReason ? `${stopReason}\n\n` : "";
  const counts = `Sent ${sent} of ${after.length} to BrokerBay.`;
  const text = `${head}${counts}\n${lines.join("\n")}\n\n${renderTourSummaryText(summaryInput)}`;
  const html = `${head}${counts}\n${lines.map(escape).join("\n")}\n\n${renderTourSummaryHtml(summaryInput)}`;
  return { ok: sent > 0 && !stopReason, retryable: Boolean(stopReason) && stillPlanned > 0 && !/verified/i.test(stopReason ?? ""), text, html };
}

function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------- cancel / reschedule ----------

async function runCancel(action: PendingAction): Promise<ActionReport> {
  const [r] = await showingRequestsByIds([String(action.payload.requestId)]);
  if (!r) return { ok: false, text: "That showing no longer exists." };
  if (r.status === "cancelled") return { ok: true, text: "Already cancelled." };
  if (r.brokerbayRef && (r.status === "requested" || r.status === "confirmed")) {
    const bb = await brokerBayClient();
    const res = await bb.cancelShowing(r.brokerbayRef, action.payload.reason ? String(action.payload.reason) : undefined);
    if (!res.ok) return { ok: false, text: `BrokerBay didn't cancel it: ${res.message}` };
  }
  if (r.gcalEventId) await calendarSafe(() => deleteEvent(r.gcalEventId!));
  await updateShowingRequest(r.id, { status: "cancelled" });
  return { ok: true, text: `🚫 Cancelled ${r.propertyAddress} (${fmt(r.startsAt)}).` };
}

async function runReschedule(action: PendingAction): Promise<ActionReport> {
  const [r] = await showingRequestsByIds([String(action.payload.requestId)]);
  if (!r) return { ok: false, text: "That showing no longer exists." };
  const newStart = new Date(String(action.payload.newStartsAt));
  const durationMs = r.endsAt.getTime() - r.startsAt.getTime();
  const newEnd = new Date(newStart.getTime() + durationMs);
  const bb = await brokerBayClient();
  if (r.brokerbayRef && (r.status === "requested" || r.status === "confirmed")) {
    const cancelled = await bb.cancelShowing(r.brokerbayRef, "Rescheduling");
    if (!cancelled.ok) return { ok: false, text: `Couldn't cancel the old time in BrokerBay, so nothing changed: ${cancelled.message}` };
    await updateShowingRequest(r.id, { status: "cancelled", brokerbayRef: null });
  }
  const tour = r.tourId ? await getTour(r.tourId) : null;
  const o = await bb.requestShowing({
    listingRef: r.listingRef ?? r.propertyAddress,
    startsAt: newStart,
    durationMin: Math.round(durationMs / 60_000),
    appointmentType: "buyer_broker",
    notify: config().BROKERBAY_NOTIFY || null,
    clientName: tour?.clientName ?? r.clientName,
    note: r.note,
  });
  if (!o.ok) {
    await updateShowingRequest(r.id, { status: "failed", error: o.message, startsAt: newStart, endsAt: newEnd });
    return { ok: false, text: `✗ The old time was cancelled, but ${fmt(newStart)} was refused: ${o.message}` };
  }
  if (r.gcalEventId) await calendarSafe(() => updateEvent(r.gcalEventId!, { start: newStart, end: newEnd }));
  await updateShowingRequest(r.id, {
    startsAt: newStart,
    endsAt: newEnd,
    status: o.status,
    brokerbayRef: o.brokerbayRef,
    instructions: o.accessInstructions ?? r.instructions,
    error: null,
  });
  return { ok: true, text: `✓ ${r.propertyAddress} moved to ${fmt(newStart)}: ${o.status === "confirmed" ? "CONFIRMED" : "requested, waiting for the listing brokerage"}.` };
}

/** Expire stale proposals (called by the status-sync job). */
export async function expireStaleActions(): Promise<number> {
  let n = 0;
  for (const a of await openActions()) {
    if (a.status === "proposed" && a.expiresAt.getTime() < Date.now()) {
      if (await transitionAction(a.id, ["proposed"], { status: "expired" })) {
        if (a.kind === "book_tour") await cancelPlannedTour(String(a.payload.tourId));
        n++;
      }
    }
  }
  return n;
}

// ---------- listing side ----------

/** Turn the JSON-stored settings patch back into dates. */
export function revivePatch(raw: Record<string, unknown>): ListingSettingsPatch {
  const p = { ...raw } as ListingSettingsPatch & Record<string, unknown>;
  if (Array.isArray(raw.addBlocks)) {
    p.addBlocks = (raw.addBlocks as Array<{ start: string; end: string; reason: string | null }>).map((b) => ({
      start: new Date(b.start),
      end: new Date(b.end),
      reason: b.reason ?? null,
    }));
  }
  if (Array.isArray(raw.removeBlockStarts)) p.removeBlockStarts = (raw.removeBlockStarts as string[]).map((d) => new Date(d));
  return p;
}

async function runRespond(action: PendingAction): Promise<ActionReport> {
  const row = await getListingShowing(String(action.payload.listingShowingId));
  if (!row) return { ok: false, text: "That showing request no longer exists." };
  if (!row.brokerbayRef) return { ok: false, text: "I don't have BrokerBay's reference for that request, so it has to be answered in BrokerBay directly." };
  const listing = await getListingById(row.listingId);
  const decision = String(action.payload.decision ?? "approve");
  const bb = await brokerBayClient();
  const respond = await requireOp(bb, "respondToShowing");
  const message = action.payload.message ? String(action.payload.message) : null;
  const res =
    decision === "suggest"
      ? await respond(row.brokerbayRef, { kind: "suggest", startsAt: new Date(String(action.payload.suggestedStart)), message })
      : await respond(row.brokerbayRef, { kind: decision === "deny" ? "deny" : "approve", message });
  if (!res.ok) return { ok: false, text: `BrokerBay didn't accept that: ${res.message}` };
  if (decision === "approve") await updateListingShowing(row.id, { status: "confirmed" });
  if (decision === "deny") await updateListingShowing(row.id, { status: "declined" });
  const what = decision === "approve" ? "✅ Approved" : decision === "deny" ? "❌ Denied" : "🕓 Suggested a new time for";
  return { ok: true, text: `${what} ${row.agentName ?? "the"} showing on ${listing?.propertyAddress ?? "your listing"}${row.startsAt ? ` (${fmt(row.startsAt)})` : ""}. ${res.message}` };
}

async function runUpdateSettings(action: PendingAction): Promise<ActionReport> {
  const listingRef = String(action.payload.listingRef ?? "");
  const patch = revivePatch((action.payload.patch ?? {}) as Record<string, unknown>);
  const bb = await brokerBayClient();
  const update = await requireOp(bb, "updateListingSettings");
  const res = await update(listingRef, patch);
  if (!res.ok) return { ok: false, text: `BrokerBay didn't save it: ${res.message}` };
  if (action.payload.listingId) {
    const get = bb.getListingSettings?.bind(bb);
    const fresh = get ? await get(listingRef).catch(() => null) : null;
    if (fresh) await updateListing(String(action.payload.listingId), { showingSettings: fresh as unknown as Record<string, unknown>, settingsFetchedAt: new Date() });
  }
  return { ok: true, text: `✅ Showing settings updated on ${action.payload.address ?? listingRef}. ${res.message}` };
}
