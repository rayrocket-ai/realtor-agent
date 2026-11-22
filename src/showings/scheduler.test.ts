import { describe, expect, it } from "vitest";
import {
  buildSchedule,
  clampDuration,
  nearestAllowedStarts,
  nextAllowedStart,
  renderSchedule,
  slotAllowed,
  type StopInput,
} from "./scheduler.js";

const T = (h: number, m = 0) => new Date(Date.UTC(2026, 8, 12, h, m)); // 2026-09-12 UTC

// index 0 = office; 1..3 = A, B, C
const matrix = [
  [0, 30, 10, 20],
  [30, 0, 25, 5],
  [10, 25, 0, 15],
  [20, 5, 15, 0],
];

const stops: StopInput[] = [
  { key: "A", address: "A" },
  { key: "B", address: "B" },
  { key: "C", address: "C" },
];

describe("buildSchedule", () => {
  it("orders stops by driving distance and chains them back to back", () => {
    const r = buildSchedule({ stops, matrixMinutes: matrix, windowStart: T(14), durationMin: 30 });
    expect(r.unplaced).toEqual([]);
    // office->B (10), B->C (15), C->A (5) = 30 min driving, the cheapest route
    expect(r.legs.map((l) => l.stop.key)).toEqual(["B", "C", "A"]);
    expect(r.totalDriveMinutes).toBe(30);
    for (let i = 1; i < r.legs.length; i++) {
      const gap = (r.legs[i]!.startsAt.getTime() - r.legs[i - 1]!.endsAt.getTime()) / 60_000;
      expect(gap).toBeGreaterThanOrEqual(r.legs[i]!.travelMinutesFromPrev);
      expect(r.legs[i]!.startsAt.getUTCMinutes() % 15).toBe(0);
    }
  });

  it("respects a listing's availability by waiting or reordering", () => {
    // B is only open from 16:00 — the cheapest route (B first) is no longer best.
    const constrained: StopInput[] = [
      stops[0]!,
      { key: "B", address: "B", available: [{ start: T(16), end: T(19) }] },
      stops[2]!,
    ];
    const r = buildSchedule({
      stops: constrained,
      matrixMinutes: matrix,
      windowStart: T(14),
      durationMin: 30,
    });
    expect(r.unplaced).toEqual([]);
    const b = r.legs.find((l) => l.stop.key === "B")!;
    expect(b.startsAt.getTime()).toBeGreaterThanOrEqual(T(16).getTime());
    // B should not be first anymore: A and C get done while waiting for B.
    expect(r.legs[0]!.stop.key).not.toBe("B");
  });

  it("skips blocked slots and reports alternatives for stops that cannot fit", () => {
    const blockedAllDay: StopInput = {
      key: "C",
      address: "C",
      available: [{ start: T(9), end: T(12) }], // morning only
    };
    const r = buildSchedule({
      stops: [stops[0]!, stops[1]!, blockedAllDay],
      matrixMinutes: matrix,
      windowStart: T(14),
      windowEnd: T(18),
      durationMin: 30,
    });
    expect(r.legs.map((l) => l.stop.key).sort()).toEqual(["A", "B"]);
    expect(r.unplaced).toHaveLength(1);
    expect(r.unplaced[0]!.stop.key).toBe("C");
    // Alternatives point at the morning window.
    expect(r.unplaced[0]!.alternatives.length).toBeGreaterThan(0);
    for (const alt of r.unplaced[0]!.alternatives) {
      expect(alt.getTime()).toBeGreaterThanOrEqual(T(9).getTime());
      expect(alt.getTime()).toBeLessThanOrEqual(T(11, 30).getTime());
    }
  });

  it("moves a stop later in the day when its natural slot is taken", () => {
    // B is booked 13:30-15:30 by someone else, so it can't open the tour at 14:00 (or ±30).
    const busyB: StopInput = { key: "B", address: "B", blocked: [{ start: T(13, 30), end: T(15, 30) }] };
    const r = buildSchedule({
      stops: [stops[0]!, busyB, stops[2]!],
      matrixMinutes: matrix,
      windowStart: T(14),
      durationMin: 30,
    });
    expect(r.unplaced).toEqual([]);
    const b = r.legs.find((l) => l.stop.key === "B")!;
    expect(b.startsAt.getTime()).toBeGreaterThanOrEqual(T(15, 30).getTime());
  });

  it("starts the first showing at the requested time, not after the drive", () => {
    const r = buildSchedule({ stops: [stops[0]!], matrixMinutes: matrix, windowStart: T(14), durationMin: 30 });
    expect(r.legs[0]!.startsAt.getTime()).toBe(T(14).getTime());
  });

  it("tries +30, then -30, then +60 around a taken requested time", () => {
    const one = (blocked: Array<[number, number, number, number]>) =>
      buildSchedule({
        stops: [{ key: "X", address: "X", blocked: blocked.map(([h1, m1, h2, m2]) => ({ start: T(h1, m1), end: T(h2, m2) })) }],
        matrixMinutes: [
          [0, 10],
          [10, 0],
        ],
        windowStart: T(14),
        durationMin: 30,
      }).legs[0]!.startsAt.toISOString().slice(11, 16);
    expect(one([[14, 0, 14, 30]])).toBe("14:30"); // +30
    expect(one([[14, 0, 15, 0]])).toBe("13:30"); // -30
    expect(one([[13, 30, 15, 0]])).toBe("15:00"); // +60
    expect(one([[13, 0, 15, 15]])).toBe("15:15"); // then the next open slot
  });

  it("never schedules before notBefore", () => {
    const r = buildSchedule({
      stops: [{ key: "X", address: "X", blocked: [{ start: T(14), end: T(15) }] }],
      matrixMinutes: [
        [0, 10],
        [10, 0],
      ],
      windowStart: T(14),
      durationMin: 30,
      notBefore: T(14),
    });
    expect(r.legs[0]!.startsAt.toISOString().slice(11, 16)).toBe("15:00");
  });

  it("honours per-stop notice requirements", () => {
    const r = buildSchedule({
      stops: [{ key: "A", address: "A", earliestStart: T(17) }],
      matrixMinutes: [
        [0, 10],
        [10, 0],
      ],
      windowStart: T(14),
      durationMin: 30,
    });
    expect(r.legs[0]!.startsAt.getTime()).toBe(T(17).getTime());
  });

  it("falls back to nearest-neighbor for large sets", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ key: `S${i}`, address: `S${i}` }));
    const m = Array.from({ length: 9 }, (_, i) =>
      Array.from({ length: 9 }, (_, j) => (i === j ? 0 : Math.abs(i - j) * 5)),
    );
    const r = buildSchedule({ stops: many, matrixMinutes: m, windowStart: T(9), durationMin: 20 });
    expect(r.legs).toHaveLength(8);
    expect(r.legs.map((l) => l.stop.key)).toEqual(many.map((s) => s.key));
  });
});

describe("slot helpers", () => {
  const stop: StopInput = {
    key: "X",
    address: "X",
    available: [{ start: T(13), end: T(17) }],
    blocked: [{ start: T(14), end: T(15) }],
  };

  it("slotAllowed checks windows and blocks", () => {
    expect(slotAllowed(stop, T(13), 30)).toBe(true);
    expect(slotAllowed(stop, T(14, 15), 30)).toBe(false);
    expect(slotAllowed(stop, T(16, 45), 30)).toBe(false); // would end after 17:00
    expect(slotAllowed(stop, T(12), 30)).toBe(false);
  });

  it("nextAllowedStart jumps over a block", () => {
    expect(nextAllowedStart(stop, T(14, 5), 30)!.getTime()).toBe(T(15).getTime());
    expect(nextAllowedStart(stop, T(16, 45), 30)).toBeNull();
  });

  it("nearestAllowedStarts suggests times closest to the request", () => {
    const alts = nearestAllowedStarts(stop, T(14, 30), 30, { count: 3 });
    // 14:30 itself is blocked; nearest open starts by distance from the request.
    expect(alts.map((d) => d.toISOString().slice(11, 16))).toEqual(["15:00", "15:15", "13:30"]);
  });
});

describe("renderSchedule", () => {
  it("prints an itinerary with alternatives", () => {
    const r = buildSchedule({
      stops: [stops[0]!, { key: "Z", address: "Z", available: [{ start: T(9), end: T(10) }] }],
      matrixMinutes: [
        [0, 10, 10],
        [10, 0, 10],
        [10, 10, 0],
      ],
      windowStart: T(14),
      windowEnd: T(16),
      durationMin: 30,
    });
    const text = renderSchedule(r, "UTC");
    expect(text).toContain("1. A");
    expect(text).toContain("✗ Z");
    expect(text).toContain("Open times:");
  });
});

describe("clampDuration", () => {
  const rules = { defaultMin: 30, minMin: 15, maxMin: 30 };
  it("keeps 15-30 minutes and respects the listing maximum", () => {
    expect(clampDuration(undefined, rules)).toBe(30);
    expect(clampDuration(45, rules)).toBe(30);
    expect(clampDuration(10, rules)).toBe(15);
    expect(clampDuration(30, { ...rules, listingMaxMin: 20 })).toBe(20);
    expect(clampDuration(30, { ...rules, listingMaxMin: 10 })).toBe(10);
  });
});
