/**
 * Tour summaries rendered by code from stored data, never by the model, so the
 * facts Ray reads (price, age, size, access, agent phone) are exactly what the
 * MLS feed and BrokerBay said. Access instructions are reported as written:
 * SentriLock one-day codes can't come through BrokerBay.
 */
import type { BrokerbayListingRow, ShowingRequest, ShowingTour } from "../db/schema.js";
import { googleMapsDirectionsUrl } from "./day-route.js";

export const STATUS_LABEL: Record<string, { icon: string; text: string }> = {
  planned: { icon: "🕓", text: "planned (not sent yet)" },
  requested: { icon: "⏳", text: "pending approval" },
  confirmed: { icon: "✅", text: "confirmed" },
  declined: { icon: "❌", text: "denied" },
  cancelled: { icon: "🚫", text: "cancelled" },
  failed: { icon: "⚠️", text: "not booked" },
};

export function statusLabel(status: string): string {
  const s = STATUS_LABEL[status] ?? { icon: "•", text: status };
  return `${s.icon} ${s.text}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function ageText(l: Pick<BrokerbayListingRow, "yearBuilt" | "approximateAge"> | undefined, now = new Date()): string | null {
  if (!l) return null;
  if (l.yearBuilt) return `built ${l.yearBuilt} (${Math.max(0, now.getFullYear() - l.yearBuilt)} yrs)`;
  if (l.approximateAge) return `age ${l.approximateAge} yrs`;
  return null;
}

function money(n: number | null | undefined): string | null {
  return n ? `$${n.toLocaleString("en-CA")}` : null;
}

function timeFmt(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, hour: "numeric", minute: "2-digit" });
}

function dateFmt(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, weekday: "short", month: "short", day: "numeric" });
}

export interface SummaryInput {
  tour: Pick<ShowingTour, "clientName" | "windowStart" | "origin" | "totalDriveMinutes">;
  rows: ShowingRequest[];
  listings: Map<string, BrokerbayListingRow>;
  timeZone: string;
  now?: Date;
}

function stopLines(r: ShowingRequest, i: number, l: BrokerbayListingRow | undefined, input: SummaryInput, html: boolean): string[] {
  const t = timeFmt(input.timeZone);
  const e = (s: string) => (html ? escapeHtml(s) : s);
  const head = `${i + 1}) ${t.format(r.startsAt)}–${t.format(r.endsAt)} · ${r.propertyAddress}${r.mlsNumber ? ` (${r.mlsNumber})` : ""}`;
  const facts = [money(l?.listPrice), ageText(l, input.now), l?.size, l?.bedrooms ? `${l.bedrooms} bd` : null, l?.bathrooms ? `${l.bathrooms} ba` : null]
    .filter(Boolean)
    .join(" · ");
  const access = r.instructions ?? l?.accessInstructions ?? l?.showingInstructions;
  const agent = [l?.listingAgent, l?.listingAgentPhone].filter(Boolean).join(" · ");
  const drive = r.travelMinutesFromPrev != null ? `${r.travelMinutesFromPrev} min drive ${i === 0 ? "from start" : "from previous"}` : null;
  return [
    html ? `<b>${e(head)}</b>` : head,
    facts ? `   ${e(facts)}` : null,
    access ? `   Access: ${e(access)}` : `   Access: (not on the listing yet)`,
    agent ? `   Listing agent: ${e(agent)}` : null,
    drive ? `   ${e(drive)}` : null,
    `   ${statusLabel(r.status)}${r.error && r.status === "failed" ? ` — ${e(r.error)}` : ""}`,
  ].filter((x): x is string => Boolean(x));
}

/** Telegram HTML version (client name bolded and upper-cased at the top). */
export function renderTourSummaryHtml(input: SummaryInput): string {
  return render(input, true);
}

export function renderTourSummaryText(input: SummaryInput): string {
  return render(input, false);
}

function render(input: SummaryInput, html: boolean): string {
  const client = (input.tour.clientName ?? "no client name").toUpperCase();
  const e = (s: string) => (html ? escapeHtml(s) : s);
  const rows = [...input.rows].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const first = rows[0];
  const last = rows[rows.length - 1];
  const span = first && last ? Math.round((last.endsAt.getTime() - first.startsAt.getTime()) / 60_000) : 0;
  const header = `🏠 ${html ? `<b>${e(client)}</b>` : client} — ${dateFmt(input.timeZone).format(input.tour.windowStart)}`;
  const sub = [
    input.tour.origin ? `Start: ${input.tour.origin}` : null,
    `${rows.length} showing${rows.length === 1 ? "" : "s"}`,
    span ? `${Math.floor(span / 60)}h${String(span % 60).padStart(2, "0")} on site + between` : null,
    input.tour.totalDriveMinutes != null ? `${input.tour.totalDriveMinutes} min driving` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const body = rows.flatMap((r, i) => [...stopLines(r, i, r.listingRef ? input.listings.get(r.listingRef) : undefined, input, html), ""]);
  const live = rows.filter((r) => r.status !== "cancelled" && r.status !== "failed" && r.status !== "declined");
  const url = googleMapsDirectionsUrl(input.tour.origin, live.map((r) => r.propertyAddress));
  const route = url ? [html ? `🗺 <a href="${e(url)}">Route in Google Maps</a>` : `🗺 Route: ${url}`] : [];
  return [header, e(sub), "", ...body, ...route].join("\n").trim();
}
