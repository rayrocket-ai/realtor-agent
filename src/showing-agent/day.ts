/**
 * "What does my day look like in BrokerBay?": the showings Ray attends (buyer
 * side) as a drive route, the showings other agents booked on his listings,
 * and what's waiting on him. Used by the route_my_day tool and the daily digests.
 */
import { config } from "../config.js";
import { mapsClient } from "../channels/maps.js";
import { brokerBayClient } from "../channels/brokerbay/client.js";
import { localWallTimeToUtc } from "../channels/brokerbay/parse.js";
import { planDayRoute, renderDayRoute, type DayStop } from "../showings/day-route.js";
import { statusLabel } from "../showings/summary.js";
import { activeListings, getAppState, listingShowingsBetween, openActions, upcomingShowingRequests } from "./store.js";

export function dayBounds(date: string, tz = config().TZ): { start: Date; end: Date } {
  const [y, m, d] = date.split("-").map(Number);
  return {
    start: localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, 0, 0)), tz),
    end: localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, 23, 59)), tz),
  };
}

export function localDate(offsetDays = 0, tz = config().TZ): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + offsetDays * 86_400_000));
}

function fmtTime(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, hour: "numeric", minute: "2-digit" }).format(d);
}

/** Ray's own showings that day: the bot's records plus anything he booked directly in BrokerBay. */
export async function buyerStops(date: string): Promise<DayStop[]> {
  const { start, end } = dayBounds(date);
  const mine = (await upcomingShowingRequests(start, end)).filter((r) => r.status === "requested" || r.status === "confirmed");
  const stops: DayStop[] = mine.map((r) => ({ address: r.propertyAddress, startsAt: r.startsAt, endsAt: r.endsAt, status: r.status, clientName: r.clientName }));
  try {
    const bb = await brokerBayClient();
    for (const s of await bb.listMyShowings(start, end)) {
      if (s.status === "cancelled" || s.status === "declined") continue;
      const dup = stops.some((x) => Math.abs(x.startsAt.getTime() - s.startsAt.getTime()) < 15 * 60_000);
      if (!dup) stops.push({ address: s.address, startsAt: s.startsAt, endsAt: new Date(s.startsAt.getTime() + 30 * 60_000), status: s.status });
    }
  } catch {
    // BrokerBay unreadable right now: the bot's own records still give a route.
  }
  return stops.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

export async function routeForDay(date: string, origin = config().OFFICE_ADDRESS): Promise<string> {
  const stops = await buyerStops(date);
  if (!stops.length) return "No showings of yours that day.";
  let matrix: Array<Array<number | null>>;
  try {
    matrix = await mapsClient().driveMatrix([origin, ...stops.map((s) => s.address)]);
  } catch {
    matrix = [[0, ...stops.map(() => 25)], ...stops.map(() => [25, ...stops.map(() => 25)])];
  }
  const legs = planDayRoute(stops, matrix, config().SHOWING_BUFFER_MIN);
  return renderDayRoute(legs, { timeZone: config().TZ, origin });
}

export async function listingSideForDay(date: string): Promise<string[]> {
  const { start, end } = dayBounds(date);
  const rows = await listingShowingsBetween(start, end);
  if (!rows.length) return [];
  const byId = new Map((await activeListings()).map((l) => [l.id, l]));
  return rows.map(
    (r) =>
      `${r.startsAt ? fmtTime(r.startsAt) : "?"} ${byId.get(r.listingId)?.propertyAddress ?? "your listing"} · ${r.agentName ?? "agent"}${r.agentBrokerage ? ` (${r.agentBrokerage})` : ""} · ${statusLabel(r.status)}`,
  );
}

/** The daily BrokerBay digest. Returns null when there's nothing worth sending (evening preview only). */
export async function buildDigest(kind: "morning" | "evening"): Promise<string | null> {
  const date = localDate(kind === "morning" ? 0 : 1);
  const label = new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, weekday: "long", month: "short", day: "numeric" }).format(dayBounds(date).start);
  const route = await routeForDay(date);
  const listingSide = await listingSideForDay(date);
  const pendingOnListings = (await listingShowingsBetween(new Date(), new Date(Date.now() + 30 * 86_400_000))).filter((r) => r.status === "requested");
  const waiting = (await openActions()).filter((a) => a.status === "proposed");
  const health = await getAppState<{ ok: boolean; reason: string | null }>("brokerbay_health");

  const hasBuyer = !route.startsWith("No showings");
  if (kind === "evening" && !hasBuyer && !listingSide.length && !waiting.length && !pendingOnListings.length) return null;

  const lines = [kind === "morning" ? `☀️ BrokerBay today — ${label}` : `🌙 Tomorrow in BrokerBay — ${label}`, ""];
  lines.push("Your showings:", hasBuyer ? route : "None booked.", "");
  if (listingSide.length) lines.push("On your listings:", ...listingSide, "");
  if (pendingOnListings.length) lines.push(`⏳ ${pendingOnListings.length} request(s) on your listings waiting for approval.`);
  if (waiting.length) lines.push(`🕓 ${waiting.length} of my proposals waiting for your OK.`);
  if (health && !health.ok) lines.push(`🔐 BrokerBay connection problem: ${health.reason ?? "sign-in failing"}`);
  return lines.join("\n").trim();
}
