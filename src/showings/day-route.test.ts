import { describe, expect, it } from "vitest";
import { googleMapsDirectionsUrl, planDayRoute, renderDayRoute } from "./day-route.js";

const T = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 14, h, m));

describe("planDayRoute", () => {
  it("orders by time and flags gaps too short for the drive", () => {
    const legs = planDayRoute(
      [
        { address: "B", startsAt: T(19), endsAt: T(19, 30), status: "confirmed" },
        { address: "A", startsAt: T(18), endsAt: T(18, 30), status: "requested" },
      ],
      [
        [0, 10, 99],
        [10, 0, 25],
        [99, 25, 0],
      ],
      5,
    );
    expect(legs.map((l) => l.address)).toEqual(["A", "B"]);
    expect(legs[1]).toMatchObject({ gapMin: 30, driveMin: 25, tight: false });
    const tight = planDayRoute(
      [
        { address: "A", startsAt: T(18), endsAt: T(18, 30), status: "x" },
        { address: "B", startsAt: T(18, 45), endsAt: T(19, 15), status: "x" },
      ],
      [
        [0, 10, 99],
        [10, 0, 25],
        [99, 25, 0],
      ],
      5,
    );
    expect(tight[1]!.tight).toBe(true);
    expect(renderDayRoute(tight, { timeZone: "UTC", origin: "Office" })).toContain("⚠️ only 15 min after the last one ends");
  });
});

describe("googleMapsDirectionsUrl", () => {
  it("routes through every stop", () => {
    const url = new URL(googleMapsDirectionsUrl("8600 Keele St", ["12 Main St", "9 Bay St", "33 Valleyford Ave"])!);
    expect(url.searchParams.get("origin")).toBe("8600 Keele St");
    expect(url.searchParams.get("waypoints")).toBe("12 Main St|9 Bay St");
    expect(url.searchParams.get("destination")).toBe("33 Valleyford Ave");
    expect(googleMapsDirectionsUrl(null, [])).toBeNull();
  });
});
