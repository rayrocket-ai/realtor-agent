import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./store.js", () => import("./test-store.js"));

import { state } from "./test-store.js";
import { executeShowingTool, type OperatorContext } from "./tools.js";
import { setBrokerBayClient } from "../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../channels/brokerbay/mock.js";
import { setMapsClient } from "../channels/maps.js";
import { registerOperatorChannel, type OperatorMessage } from "../operator/channel.js";
import { futureDay, iso, label, at } from "./test-helpers.js";

const DAY = futureDay(7);
let bb: MockBrokerBayClient;
let sent: Array<{ to: string; msg: OperatorMessage }>;

function ctx(over: Partial<OperatorContext> = {}): OperatorContext {
  return { chatKey: "telegram:111", turnStartedAt: new Date(), proposedActionIds: [], ...over };
}

beforeEach(() => {
  state.reset();
  bb = new MockBrokerBayClient();
  setBrokerBayClient(bb);
  sent = [];
  registerOperatorChannel("telegram", {
    async send(to, msg) {
      sent.push({ to, msg });
      return { ref: String(sent.length) };
    },
    async clearButtons() {},
    async typing() {},
  });
  // office -> A 10, B 30, C 20; A<->C 5; B is 25 from both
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
  it("returns the listing facts and caches them", async () => {
    const { result, isError } = await executeShowingTool("lookup_listing", ctx(), { query: "N1234567" });
    expect(isError).toBe(false);
    expect(result).toContain("listing_ref: mock:n1234567");
    expect(result).toContain("$1,249,000");
    expect(result).toContain("Mock Agent · 416-555-0101");
    expect(result).toContain("access (as written): Lockbox on the front door railing.");
    expect(state.listings.get("mock:n1234567")?.yearBuilt).toBe(2004);
  });

  it("says when nothing is found", async () => {
    const { result } = await executeShowingTool("lookup_listing", ctx(), { query: "99 Sold Ave" });
    expect(result).toMatch(/No BrokerBay listing found/);
  });

  it("reports an expired login and alerts Ray once", async () => {
    bb.expired = true;
    const first = await executeShowingTool("lookup_listing", ctx(), { query: "N1234567" });
    await executeShowingTool("lookup_listing", ctx(), { query: "N1234567" });
    expect(first.result).toMatch(/^BROKERBAY SIGN-IN FAILED/);
    expect(sent.filter((s) => /couldn't sign back in to BrokerBay/.test(s.msg.text))).toHaveLength(1);
  });
});

describe("get_showing_availability", () => {
  it("checks the requested time, then +30, -30, +60, then the next open slot", async () => {
    const { result } = await executeShowingTool("get_showing_availability", ctx(), {
      listing_ref: "mock:12-busy-st",
      date: DAY,
      requested_time: iso(DAY, 14, 30),
    });
    expect(result).toContain(`taken/blocked: ${label(DAY, 14)}–${label(DAY, 16)}`);
    expect(result).toContain(`${label(DAY, 14, 30)} taken, ${label(DAY, 15)} taken, ${label(DAY, 14)} taken, ${label(DAY, 15, 30)} taken`);
    expect(result).toContain(`Best start by Ray's rule:`);
    expect(result).toContain(label(DAY, 16));
  });
});

describe("plan_showing_schedule", () => {
  const stops = [{ listing_ref: "mock:1-a-st" }, { listing_ref: "mock:2-b-st" }, { listing_ref: "mock:3-c-st" }];

  it("orders by drive time, starts at the requested time, and only proposes", async () => {
    const c = ctx();
    const { result, isError } = await executeShowingTool("plan_showing_schedule", c, {
      stops,
      window_start: iso(DAY, 13),
      client_name: "The Smiths",
    });
    expect(isError).toBe(false);
    expect(result).toMatch(/^PROPOSED \(action_id [0-9a-f-]{36}\), nothing sent yet\. 3 of 3 stops placed/);
    // A (10 from office) -> C (5) -> B (25)
    expect(result).toMatch(/1\. .* 1 a st[\s\S]*2\. .* 3 c st[\s\S]*3\. .* 2 b st/);
    expect(state.requests.map((r) => r.startsAt.getTime())[0]).toBe(at(DAY, 13).getTime());
    expect(state.requests.every((r) => r.status === "planned")).toBe(true);
    expect(bb.bookings).toHaveLength(0); // nothing went to BrokerBay
    expect(c.proposedActionIds).toHaveLength(1);
    const action = state.actions[0]!;
    expect(action.kind).toBe("book_tour");
    expect(action.summary).toContain("THE SMITHS");
    expect(action.summaryHtml).toContain("<b>THE SMITHS</b>");
    expect(state.tours[0]!.status).toBe("proposed");
  });

  it("chains with drive time plus the 5-minute buffer", async () => {
    await executeShowingTool("plan_showing_schedule", ctx(), { stops: stops.slice(0, 2), window_start: iso(DAY, 13), duration_min: 30 });
    const [first, second] = state.requests;
    const gap = (second!.startsAt.getTime() - first!.endsAt.getTime()) / 60_000;
    expect(gap).toBeGreaterThanOrEqual(second!.travelMinutesFromPrev! + 5);
  });

  it("caps the showing length at the listing's maximum", async () => {
    await executeShowingTool("plan_showing_schedule", ctx(), { stops: [{ listing_ref: "mock:9-short-rd" }], window_start: iso(DAY, 13), duration_min: 30 });
    const r = state.requests[0]!;
    expect((r.endsAt.getTime() - r.startsAt.getTime()) / 60_000).toBe(15);
  });

  it("works around a seller block and flags the move", async () => {
    const { result } = await executeShowingTool("plan_showing_schedule", ctx(), {
      stops: [{ listing_ref: "mock:12-busy-st" }],
      window_start: iso(DAY, 14, 30),
    });
    expect(state.requests[0]!.startsAt.getTime()).toBe(at(DAY, 16).getTime());
    expect(result).toContain("BrokerBay notes: 12 busy st: Seller unavailable 2–4 PM");
    expect(result).toMatch(/starts 90 min later/);
  });

  it("lists a stop that can't fit with its open times", async () => {
    const { result } = await executeShowingTool("plan_showing_schedule", ctx(), {
      stops: [{ listing_ref: "mock:5-morning-ave" }, { listing_ref: "mock:1-a-st" }],
      window_start: iso(DAY, 13),
      window_end: iso(DAY, 17),
    });
    expect(result).toContain("1 of 2 stops placed");
    expect(result).toMatch(/✗ 5 morning ave didn't fit; open: /);
  });

  it("replaces an older unconfirmed plan for the same day and listings", async () => {
    await executeShowingTool("plan_showing_schedule", ctx(), { stops, window_start: iso(DAY, 13) });
    await executeShowingTool("plan_showing_schedule", ctx(), { stops, window_start: iso(DAY, 14) });
    expect(state.actions.map((a) => a.status)).toEqual(["superseded", "proposed"]);
  });
});

describe("confirm_pending_action", () => {
  it("refuses to confirm without a newer message from Ray", async () => {
    const c = ctx({ turnStartedAt: new Date(Date.now() - 1000) });
    await executeShowingTool("plan_showing_schedule", c, { stops: [{ listing_ref: "mock:1-a-st" }], window_start: iso(DAY, 13) });
    const id = state.actions[0]!.id;
    const { result } = await executeShowingTool("confirm_pending_action", c, { action_id: id, decision: "confirm" });
    expect(result).toMatch(/^Not allowed/);
    expect(bb.bookings).toHaveLength(0);
  });

  it("books after Ray's typed yes, using BrokerBay's native tour", async () => {
    await executeShowingTool("plan_showing_schedule", ctx(), {
      stops: [{ listing_ref: "mock:1-a-st" }, { listing_ref: "mock:7-auto-cres" }],
      window_start: iso(DAY, 13),
      client_name: "Smith",
    });
    const id = state.actions[0]!.id;
    await new Promise((r) => setTimeout(r, 5));
    const { result } = await executeShowingTool("confirm_pending_action", ctx(), { action_id: id, decision: "confirm" });
    expect(result).toContain("Sent 2 of 2 to BrokerBay.");
    expect(result).toContain("CONFIRMED");
    expect(result).toContain("requested, waiting for the listing brokerage");
    expect(bb.bookings.map((b) => b.tourRef)).toEqual([expect.stringMatching(/^MOCK-TOUR/), expect.stringMatching(/^MOCK-TOUR/)]);
    expect(bb.bookings.every((b) => b.appointmentType === "buyer_broker" && b.clientName === "Smith")).toBe(true);
    expect(state.actions[0]!.status).toBe("done");
    expect(state.actions[0]!.decidedVia).toBe("chat_reply");
    expect(state.tours[0]!.status).toBe("booked");
  });

  it("cancels on a typed no", async () => {
    await executeShowingTool("plan_showing_schedule", ctx(), { stops: [{ listing_ref: "mock:1-a-st" }], window_start: iso(DAY, 13) });
    await new Promise((r) => setTimeout(r, 5));
    const { result } = await executeShowingTool("confirm_pending_action", ctx(), { action_id: state.actions[0]!.id, decision: "cancel" });
    expect(result).toMatch(/Cancelled/);
    expect(state.requests[0]!.status).toBe("cancelled");
  });
});

describe("reschedule and cancel", () => {
  it("are proposals too, and run only when confirmed", async () => {
    await executeShowingTool("plan_showing_schedule", ctx(), { stops: [{ listing_ref: "mock:1-a-st" }], window_start: iso(DAY, 13) });
    await new Promise((r) => setTimeout(r, 5));
    await executeShowingTool("confirm_pending_action", ctx(), { action_id: state.actions[0]!.id, decision: "confirm" });
    const row = state.requests[0]!;
    expect(row.status).toBe("requested");

    const c = ctx();
    const prop = await executeShowingTool("reschedule_showing_request", c, { request_id: row.id, new_starts_at: iso(DAY, 15) });
    expect(prop.result).toMatch(/^PROPOSED/);
    expect(row.startsAt.getTime()).toBe(at(DAY, 13).getTime());
    await new Promise((r) => setTimeout(r, 5));
    const moved = await executeShowingTool("confirm_pending_action", ctx(), { action_id: c.proposedActionIds[0]!, decision: "confirm" });
    expect(moved.result).toMatch(/moved to/);
    expect(row.startsAt.getTime()).toBe(at(DAY, 15).getTime());
    expect(bb.bookings.filter((b) => b.status === "cancelled")).toHaveLength(1);

    const c2 = ctx();
    await executeShowingTool("cancel_showing_request", c2, { request_id: row.id });
    await new Promise((r) => setTimeout(r, 5));
    const cancelled = await executeShowingTool("confirm_pending_action", ctx(), { action_id: c2.proposedActionIds[0]!, decision: "confirm" });
    expect(cancelled.result).toMatch(/Cancelled/);
    expect(row.status).toBe("cancelled");

    const list = await executeShowingTool("list_showing_requests", ctx(), {});
    expect(list.result).toMatch(/\[cancelled\] 1 a st/);
  });
});
