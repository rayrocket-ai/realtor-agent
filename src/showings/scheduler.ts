/**
 * Back-to-back showing scheduler — pure logic, no I/O.
 *
 * Given a set of listings, a drive-time matrix, the realtor's window, and each
 * listing's BrokerBay availability, it orders the stops by distance and assigns
 * quarter-hour start times so each showing begins after the previous one ends
 * plus the drive. Stops that cannot be placed at their natural position are
 * deferred to the end of the day once; anything still unplaceable comes back
 * with concrete alternative times so the agent can suggest them.
 */

export interface TimeWindow {
  start: Date;
  end: Date;
}

export interface StopInput {
  /** Stable key (MLS number, address, listing ref). */
  key: string;
  address: string;
  /** Minutes on site; falls back to ScheduleInput.durationMin. */
  durationMin?: number;
  /** Windows in which a showing may take place (e.g. from BrokerBay). Empty/undefined = any time. */
  available?: TimeWindow[];
  /** Times that are explicitly taken (other showings, seller blocks). */
  blocked?: TimeWindow[];
  /** Earliest permitted start (notice requirements such as "24h notice"). */
  earliestStart?: Date;
}

export interface ScheduleInput {
  stops: StopInput[];
  /** matrix[0] is the origin (office/home); stops[i] is matrix index i+1. Minutes or null. */
  matrixMinutes: Array<Array<number | null>>;
  windowStart: Date;
  /** Latest time the last showing may end. */
  windowEnd?: Date;
  durationMin: number;
  /** Buffer on top of drive time between stops (default 5). */
  padMin?: number;
  /** Nothing may start before this (e.g. now). */
  notBefore?: Date;
  /** Slot granularity in minutes (BrokerBay uses 15). */
  slotMin?: number;
}

export interface ScheduledStop {
  stop: StopInput;
  startsAt: Date;
  endsAt: Date;
  travelMinutesFromPrev: number;
  /**
   * Minutes between the earliest possible start and the chosen start. For the
   * first stop that is the requested time, so it can be negative (moved earlier).
   */
  waitMinutes: number;
  /** True when this stop was moved to the end of the day because its natural slot was unavailable. */
  deferred: boolean;
}

export interface UnplacedStop {
  stop: StopInput;
  reason: string;
  /** Best alternative start times for this listing (same day, nearest first). */
  alternatives: Date[];
}

export interface ScheduleResult {
  legs: ScheduledStop[];
  unplaced: UnplacedStop[];
  totalMinutes: number;
  totalDriveMinutes: number;
}

const DEFAULT_PAD_MIN = 5;
/** Order to try around a requested time when it is taken: as asked, +30, −30, +60 minutes. */
export const PREFERRED_OFFSETS_MIN = [0, 30, -30, 60];
const DEFAULT_SLOT_MIN = 15;
const FALLBACK_DRIVE_MIN = 25;
const MAX_LOOKAHEAD_HOURS = 14;
const EXHAUSTIVE_LIMIT = 6; // 6! = 720 permutations — cheap

function minutes(matrix: Array<Array<number | null>>, i: number, j: number): number {
  return matrix[i]?.[j] ?? FALLBACK_DRIVE_MIN;
}

export function ceilToSlot(d: Date, slotMin = DEFAULT_SLOT_MIN): Date {
  const ms = slotMin * 60_000;
  return new Date(Math.ceil(d.getTime() / ms) * ms);
}

function overlaps(a: TimeWindow, b: TimeWindow): boolean {
  return a.start.getTime() < b.end.getTime() && a.end.getTime() > b.start.getTime();
}

function contains(outer: TimeWindow, inner: TimeWindow): boolean {
  return outer.start.getTime() <= inner.start.getTime() && outer.end.getTime() >= inner.end.getTime();
}

/** Can a showing occupy [start, start+dur) at this listing? */
export function slotAllowed(stop: StopInput, start: Date, durationMin: number): boolean {
  const win = { start, end: new Date(start.getTime() + durationMin * 60_000) };
  if (stop.earliestStart && start.getTime() < stop.earliestStart.getTime()) return false;
  if (stop.available?.length && !stop.available.some((a) => contains(a, win))) return false;
  if (stop.blocked?.some((b) => overlaps(b, win))) return false;
  return true;
}

/**
 * First allowed start at or after `from` (quarter-hour aligned), or null when
 * nothing opens within the lookahead / before `notAfterEnd`.
 */
export function nextAllowedStart(
  stop: StopInput,
  from: Date,
  durationMin: number,
  opts: { slotMin?: number; notAfterEnd?: Date; lookaheadHours?: number } = {},
): Date | null {
  const slotMin = opts.slotMin ?? DEFAULT_SLOT_MIN;
  const limit = from.getTime() + (opts.lookaheadHours ?? MAX_LOOKAHEAD_HOURS) * 3_600_000;
  for (let t = ceilToSlot(from, slotMin).getTime(); t <= limit; t += slotMin * 60_000) {
    const start = new Date(t);
    if (opts.notAfterEnd && t + durationMin * 60_000 > opts.notAfterEnd.getTime()) return null;
    if (slotAllowed(stop, start, durationMin)) return start;
  }
  return null;
}

/** Up to `count` allowed starts nearest to `around`, searching both directions. */
export function nearestAllowedStarts(
  stop: StopInput,
  around: Date,
  durationMin: number,
  opts: { count?: number; slotMin?: number; searchHours?: number; notBefore?: Date } = {},
): Date[] {
  const slotMin = opts.slotMin ?? DEFAULT_SLOT_MIN;
  const count = opts.count ?? 4;
  const span = (opts.searchHours ?? 8) * 3_600_000;
  const anchor = ceilToSlot(around, slotMin).getTime();
  const out: Array<{ t: number; delta: number }> = [];
  for (let t = anchor - span; t <= anchor + span; t += slotMin * 60_000) {
    if (opts.notBefore && t < opts.notBefore.getTime()) continue;
    if (slotAllowed(stop, new Date(t), durationMin)) out.push({ t, delta: Math.abs(t - anchor) });
  }
  out.sort((a, b) => a.delta - b.delta || a.t - b.t);
  return out.slice(0, count).map((o) => new Date(o.t));
}

function laterOf(a?: Date, b?: Date): Date | undefined {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

/**
 * Start for a requested time: try it as asked, then +30, −30, +60 minutes
 * (Ray's rule), then the next open slot after the requested time.
 */
export function preferredStart(
  stop: StopInput,
  requested: Date,
  durationMin: number,
  opts: { slotMin?: number; notBefore?: Date; notAfterEnd?: Date } = {},
): Date | null {
  for (const off of PREFERRED_OFFSETS_MIN) {
    const cand = new Date(requested.getTime() + off * 60_000);
    if (opts.notBefore && cand.getTime() < opts.notBefore.getTime()) continue;
    if (opts.notAfterEnd && cand.getTime() + durationMin * 60_000 > opts.notAfterEnd.getTime()) continue;
    if (slotAllowed(stop, cand, durationMin)) return cand;
  }
  const from = opts.notBefore && opts.notBefore.getTime() > requested.getTime() ? opts.notBefore : requested;
  return nextAllowedStart(stop, from, durationMin, { slotMin: opts.slotMin, notAfterEnd: opts.notAfterEnd });
}

/** Clamp a showing length to 15–30 min (configurable) and to the listing's own maximum. */
export function clampDuration(
  requested: number | null | undefined,
  rules: { defaultMin: number; minMin: number; maxMin: number; listingMaxMin?: number | null },
): number {
  const want = requested && requested > 0 ? requested : rules.defaultMin;
  const cap = Math.min(rules.maxMin, rules.listingMaxMin ?? rules.maxMin);
  return Math.max(Math.min(want, cap), Math.min(rules.minMin, cap));
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  items.forEach((item, i) => {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const p of permutations(rest)) out.push([item, ...p]);
  });
  return out;
}

function nearestNeighborOrder(matrix: Array<Array<number | null>>, n: number): number[] {
  const unvisited = new Set<number>(Array.from({ length: n }, (_, i) => i + 1));
  const order: number[] = [];
  let current = 0;
  while (unvisited.size) {
    let best = -1;
    let bestMin = Infinity;
    for (const idx of unvisited) {
      const m = minutes(matrix, current, idx);
      if (m < bestMin) {
        bestMin = m;
        best = idx;
      }
    }
    order.push(best);
    unvisited.delete(best);
    current = best;
  }
  return order;
}

/** Assign times to stops in a fixed order (matrix indices), deferring misfits once. */
function assignTimes(input: ScheduleInput, order: number[]): ScheduleResult {
  const pad = input.padMin ?? DEFAULT_PAD_MIN;
  const slotMin = input.slotMin ?? DEFAULT_SLOT_MIN;
  const legs: ScheduledStop[] = [];
  const unplaced: UnplacedStop[] = [];
  let cursor = ceilToSlot(input.windowStart, slotMin);
  let prev = 0;
  let drive = 0;

  const tryPlace = (idx: number, deferred: boolean): boolean => {
    const stop = input.stops[idx - 1]!;
    const dur = stop.durationMin ?? input.durationMin;
    const travel = minutes(input.matrixMinutes, prev, idx);
    let earliest: Date;
    let start: Date | null;
    if (legs.length === 0) {
      // The first showing is at the requested time (driving there happens before it).
      earliest = ceilToSlot(input.windowStart, slotMin);
      start = preferredStart(stop, earliest, dur, { slotMin, notBefore: input.notBefore, notAfterEnd: input.windowEnd });
    } else {
      const arrive = new Date(cursor.getTime() + (travel + pad) * 60_000);
      earliest = ceilToSlot(arrive, slotMin);
      start = nextAllowedStart(stop, earliest, dur, { slotMin, notAfterEnd: input.windowEnd });
    }
    if (!start) return false;
    const endsAt = new Date(start.getTime() + dur * 60_000);
    legs.push({
      stop,
      startsAt: start,
      endsAt,
      travelMinutesFromPrev: travel,
      waitMinutes: Math.round((start.getTime() - earliest.getTime()) / 60_000),
      deferred,
    });
    cursor = endsAt;
    prev = idx;
    drive += travel;
    return true;
  };

  const deferredQueue: number[] = [];
  for (const idx of order) if (!tryPlace(idx, false)) deferredQueue.push(idx);
  for (const idx of deferredQueue) {
    if (tryPlace(idx, true)) continue;
    const stop = input.stops[idx - 1]!;
    const dur = stop.durationMin ?? input.durationMin;
    const anchor = legs.length ? cursor : input.windowStart;
    unplaced.push({
      stop,
      reason: input.windowEnd
        ? `no open slot between ${anchor.toISOString()} and the end of your window`
        : `no open slot after ${anchor.toISOString()}`,
      alternatives: nearestAllowedStarts(stop, anchor, dur, {
        slotMin,
        notBefore: laterOf(stop.earliestStart, input.notBefore),
      }),
    });
  }

  const totalMinutes = legs.length
    ? Math.round((legs[legs.length - 1]!.endsAt.getTime() - input.windowStart.getTime()) / 60_000)
    : 0;
  return { legs, unplaced, totalMinutes, totalDriveMinutes: drive };
}

function score(r: ScheduleResult): number[] {
  const end = r.legs.length ? r.legs[r.legs.length - 1]!.endsAt.getTime() : 0;
  return [r.unplaced.length, end, r.totalDriveMinutes];
}

function better(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]!;
  }
  return false;
}

/**
 * Build the schedule. Small sets are solved exhaustively (fewest unplaced, then
 * earliest finish, then least driving); larger sets use nearest-neighbor
 * ordering with the same time assignment.
 */
export function buildSchedule(input: ScheduleInput): ScheduleResult {
  const n = input.stops.length;
  if (n === 0) return { legs: [], unplaced: [], totalMinutes: 0, totalDriveMinutes: 0 };

  if (n <= EXHAUSTIVE_LIMIT) {
    let best: ScheduleResult | undefined;
    let bestScore: number[] | undefined;
    for (const order of permutations(Array.from({ length: n }, (_, i) => i + 1))) {
      const r = assignTimes(input, order);
      const s = score(r);
      if (!best || better(s, bestScore!)) {
        best = r;
        bestScore = s;
      }
    }
    return best!;
  }
  return assignTimes(input, nearestNeighborOrder(input.matrixMinutes, n));
}

/** Compact, realtor-readable rendering of a schedule. */
export function renderSchedule(
  r: ScheduleResult,
  timeZone: string,
  opts: { originLabel?: string } = {},
): string {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, hour: "numeric", minute: "2-digit" });
  const lines: string[] = [];
  r.legs.forEach((leg, i) => {
    const from = i === 0 ? `from ${opts.originLabel ?? "office"}` : "drive";
    const extra = [
      leg.waitMinutes >= 15 ? `${i === 0 ? "starts" : "waits"} ${leg.waitMinutes} min later for an open slot` : null,
      leg.waitMinutes < 0 ? `starts ${-leg.waitMinutes} min earlier than asked (that time was taken)` : null,
      leg.deferred ? "moved to end (earlier slot was taken)" : null,
    ]
      .filter(Boolean)
      .join("; ");
    lines.push(
      `${i + 1}. ${leg.stop.address} — ${fmt.format(leg.startsAt)}–${fmt.format(leg.endsAt)} (${leg.travelMinutesFromPrev} min ${from})${extra ? ` [${extra}]` : ""}`,
    );
  });
  for (const u of r.unplaced) {
    const alts = u.alternatives.length ? u.alternatives.map((d) => fmt.format(d)).join(", ") : "none today";
    lines.push(`✗ ${u.stop.address} — could not fit (${u.reason}). Open times: ${alts}`);
  }
  if (r.legs.length) {
    lines.push(`Total: ~${r.totalMinutes} min door to door, ${r.totalDriveMinutes} min driving.`);
  }
  return lines.join("\n");
}
