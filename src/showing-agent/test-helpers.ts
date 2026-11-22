/** Dates relative to today, in the office timezone, so tests never go stale. */
import { localWallTimeToUtc } from "../channels/brokerbay/parse.js";

export function futureDay(daysAhead = 7): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** Toronto wall time on `day` (YYYY-MM-DD) as a Date. */
export function at(day: string, hh: number, mm = 0): Date {
  const [y, m, d] = day.split("-").map(Number);
  return localWallTimeToUtc(new Date(Date.UTC(y!, m! - 1, d!, hh, mm)), "America/Toronto");
}

export const iso = (day: string, hh: number, mm = 0) => at(day, hh, mm).toISOString();

/** "1:15 p.m." style label used in tool output (en-CA). */
export function label(day: string, hh: number, mm = 0): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit" }).format(at(day, hh, mm));
}
