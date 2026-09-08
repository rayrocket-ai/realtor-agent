import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./store.js", () => import("./test-store.js"));

import { state } from "./test-store.js";
import { executeShowingTool } from "./tools.js";
import { setBrokerBayClient } from "../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../channels/brokerbay/mock.js";
import { setMapsClient } from "../channels/maps.js";

const ctx = { chatKey: "cli" };
// Saturday 2026-09-12 13:00 Toronto (EDT) = 17:00Z
const SAT_1PM = "2026-09-12T13:00:00-04:00";

let bb: MockBrokerBayClient;

beforeEach(() => {
  state.reset();
  bb = new MockBrokerBayClient();
  setBrokerBayClient(bb);
  // office -> A 10, B 30, C 20; A<->C 5; B far from both
  setMapsClient({
    async driveMatrix(stops) {
      const base = [
        [0, 10, 30, 20],
        [10, 0, 25, 5],
        [30, 25, 0, 25],
        [20, 5, 25, 0],
      ];
      return stops.map((_, i) => stops.map((_, j) => base[i]?.[j] ?? 25));
    },
  });
});

describe("lookup_listing", () => {
  it("returns a listing_ref and instructions from BrokerBay", async () => {
    const { result, isError } = await executeShowingTool("lookup_listing", ctx, { query: "N1234567" });
    expect(isError).toBe(false);
    expect(result).toContain("listing_ref: mock:n1234567");
    expect(result).toContain("MLS N1234567");
  });

  it("says when nothing is found", async () => {
    const { result } = await executeShowingTool("lookup_listing", ctx, { query: "99 Sold Ave" });
    expect(result).toMatch(/No BrokerBay listing found/);
  });

  it("asks for the PropTx code when login needs it", async () => {
    bb.needsCodeOnce = true;
    const { result } = await executeShowingTool("lookup_listing", ctx, { query: "N1234567" });
    expect(result).toMatch(/^LOGIN CODE REQUIRED/);
    const code = await executeShowingTool("provide_login_code", ctx, { code: "123456" });
    expect(code.result).toMatch(/Signed in/);
    const again = await executeShowingTool("lookup_listing", ctx, { query: "N1234567" });
    expect(again.result).toContain("listing_ref");
  });
});

describe("get_showing_availability", () => {
  it("reports the seller block and nearest alternatives", async () => {
    const { result } = await executeShowingTool("get_showing_availability", ctx, {
      listing_ref: "mock:12-busy-st",
      date: "2026-09-12",
      requested_time: "2026-09-12T14:30:00-04:00",
    });
    expect(result).toContain("taken/blocked: 2:00 p.m.–4:00 p.m.");
    expect(result).toMatch(/NOT available/);
    expect(result).toMatch(/Nearest open starts: .*4:00 p\.m\./);
  });
});

describe("plan_showing_schedule + request_showings", () => {
  const stops = [
    { listing_ref: "mock:1-a-st", address: "1 A St" },
    { listing_ref: "mock:2-b-st", address: "2 B St" },
    { listing_ref: "mock:3-c-st", address: "3 C St" },
  ];

  it("orders by drive time, chains times, and books on request", async () => {
    const plan = await executeShowingTool("plan_showing_schedule", ctx, { stops, window_start: SAT_1PM, duration_min: 30 });
    expect(plan.isError).toBe(false);
    // A (10 from office) -> C (5) -> B (25) is the shortest route
    expect(plan.result).toMatch(/1\. 1 A St[\s\S]*2\. 3 C St[\s\S]*3\. 2 B St/);
    expect(plan.result).toContain("3 of 3 stops placed");
    const batchId = plan.result.match(/batch_id: ([0-9a-f-]{36})/)![1]!;
    expect(state.requests).toHaveLength(3);
    expect(state.requests.every((r) => r.status === "planned")).toBe(true);

    const booked = await executeShowingTool("request_showings", ctx, { batch_id: batchId, client_name: "The Smiths" });
    expect(booked.result.split("\n").filter((l) => l.startsWith("✓"))).toHaveLength(3);
    expect(state.requests.every((r) => r.status === "requested" && r.brokerbayRef)).toBe(true);
    expect(bb.requests.map((r) => r.clientName)).toEqual(["The Smiths", "The Smiths", "The Smiths"]);

    // Second call is a no-op with a clear message.
    const again = await executeShowingTool("request_showings", ctx, { batch_id: batchId });
    expect(again.result).toMatch(/already submitted/);
  });

  it("works around a seller block and flags the wait", async () => {
    const busy = [
      { listing_ref: "mock:12-busy-st", address: "12 Busy St" }, // blocked 2-4pm, index A (10 min)
      { listing_ref: "mock:2-b-st", address: "2 B St" },
    ];
    const plan = await executeShowingTool("plan_showing_schedule", ctx, { stops: busy, window_start: "2026-09-12T14:00:00-04:00", duration_min: 30 });
    const busyRow = state.requests.find((r) => r.propertyAddress === "12 Busy St")!;
    // Must start at/after 4pm Toronto = 20:00Z
    expect(busyRow.startsAt.getTime()).toBeGreaterThanOrEqual(Date.parse("2026-09-12T20:00:00Z"));
    expect(plan.result).toContain("BrokerBay notes: 12 Busy St: Seller unavailable 2–4 PM");
  });

  it("reports alternatives for a single stop at a taken time", async () => {
    const plan = await executeShowingTool("plan_showing_schedule", ctx, {
      stops: [{ listing_ref: "mock:12-busy-st", address: "12 Busy St" }],
      window_start: "2026-09-12T14:30:00-04:00",
    });
    expect(plan.result).toMatch(/Requested .* is not open; nearest open starts:/);
  });

  it("lists a morning-only listing as unplaced with its open times", async () => {
    const plan = await executeShowingTool("plan_showing_schedule", ctx, {
      stops: [{ listing_ref: "mock:5-morning-ave", address: "5 Morning Ave" }, { listing_ref: "mock:1-a-st", address: "1 A St" }],
      window_start: SAT_1PM,
      window_end: "2026-09-12T17:00:00-04:00",
    });
    expect(plan.result).toContain("1 of 2 stops placed");
    // nearest open times first (the morning window ends at noon)
    expect(plan.result).toMatch(/✗ 5 Morning Ave[^\n]*Open times: 11:30 a\.m\., 11:15 a\.m\./);
  });

  it("marks a request failed with alternatives when the slot was taken meanwhile", async () => {
    await executeShowingTool("plan_showing_schedule", ctx, {
      stops: [{ listing_ref: "mock:1-a-st", address: "1 A St" }],
      window_start: SAT_1PM,
    });
    const row = state.requests[0]!;
    // Someone else books the exact slot before we submit.
    await bb.requestShowing({ listingRef: "mock:1-a-st", startsAt: row.startsAt, durationMin: 30 });
    const res = await executeShowingTool("request_showings", ctx, { request_ids: [row.id] });
    expect(res.result).toMatch(/^✗ 1 A St/);
    expect(res.result).toMatch(/Nearest open:/);
    expect(row.status).toBe("failed");

    const moved = await executeShowingTool("reschedule_showing_request", ctx, { request_id: row.id, new_starts_at: "2026-09-12T15:00:00-04:00" });
    expect(moved.result).toMatch(/moved to .* requested/);
    expect(row.status).toBe("requested");

    const cancelled = await executeShowingTool("cancel_showing_request", ctx, { request_id: row.id });
    expect(cancelled.result).toMatch(/^Cancelled/);
    expect(row.status).toBe("cancelled");
  });

  it("auto-confirm listings come back confirmed with lockbox", async () => {
    await executeShowingTool("plan_showing_schedule", ctx, {
      stops: [{ listing_ref: "mock:7-auto-cres", address: "7 Auto Cres" }],
      window_start: SAT_1PM,
    });
    const res = await executeShowingTool("request_showings", ctx, { request_ids: [state.requests[0]!.id] });
    expect(res.result).toMatch(/CONFIRMED \(lockbox 1234\)/);
    const list = await executeShowingTool("list_showing_requests", ctx, { from: "2026-09-01T00:00:00Z", to: "2026-09-30T00:00:00Z" });
    expect(list.result).toMatch(/\[confirmed\] 7 Auto Cres/);
  });
});
