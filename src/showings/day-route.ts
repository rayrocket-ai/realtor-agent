/** A day's showings in time order with the drive between them; flags gaps too short to make it. Pure. */

export interface DayStop {
  address: string;
  startsAt: Date;
  endsAt: Date;
  status: string;
  clientName?: string | null;
}

export interface DayLeg extends DayStop {
  driveMin: number | null; // from the previous stop (or the start point)
  gapMin: number | null; // minutes between the previous showing's end and this start
  tight: boolean; // gap < drive + buffer
}

/** matrix[0] = start point; stops[i] = matrix index i+1 (stops already in time order). */
export function planDayRoute(stops: DayStop[], matrix: Array<Array<number | null>>, bufferMin: number): DayLeg[] {
  const sorted = [...stops].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return sorted.map((s, i) => {
    const drive = matrix[i]?.[i + 1] ?? null;
    if (i === 0) return { ...s, driveMin: drive, gapMin: null, tight: false };
    const prev = sorted[i - 1]!;
    const gap = Math.round((s.startsAt.getTime() - prev.endsAt.getTime()) / 60_000);
    return { ...s, driveMin: drive, gapMin: gap, tight: drive != null && gap < drive + bufferMin };
  });
}

/** Google Maps driving directions through every stop, in order. */
export function googleMapsDirectionsUrl(origin: string | null, addresses: string[]): string | null {
  if (!addresses.length) return null;
  const dest = addresses[addresses.length - 1]!;
  const waypoints = addresses.slice(0, -1);
  const params = new URLSearchParams({ api: "1", destination: dest, travelmode: "driving" });
  if (origin) params.set("origin", origin);
  if (waypoints.length) params.set("waypoints", waypoints.join("|"));
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function renderDayRoute(legs: DayLeg[], opts: { timeZone: string; origin: string | null }): string {
  const t = new Intl.DateTimeFormat("en-CA", { timeZone: opts.timeZone, hour: "numeric", minute: "2-digit" });
  const lines = legs.map((l, i) => {
    const drive = l.driveMin != null ? ` (${l.driveMin} min drive${i === 0 ? " from start" : ""})` : "";
    const warn = l.tight ? ` ⚠️ only ${l.gapMin} min after the last one ends` : "";
    return `${i + 1}) ${t.format(l.startsAt)}–${t.format(l.endsAt)} ${l.address}${l.clientName ? ` · ${l.clientName}` : ""} · ${l.status}${drive}${warn}`;
  });
  const url = googleMapsDirectionsUrl(opts.origin, legs.map((l) => l.address));
  if (url) lines.push(`Route: ${url}`);
  return lines.join("\n");
}
