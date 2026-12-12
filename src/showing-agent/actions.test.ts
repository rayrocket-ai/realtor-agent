import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./store.js", () => import("./test-store.js"));

import { state } from "./test-store.js";
import { confirmAndExecute, decideAction, expireStaleActions } from "./actions.js";
import { executeShowingTool } from "./tools.js";
import { setBrokerBayClient } from "../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../channels/brokerbay/mock.js";
import { setMapsClient } from "../channels/maps.js";
import { registerOperatorChannel, type OperatorMessage } from "../operator/channel.js";
import { futureDay, iso } from "./test-helpers.js";

const DAY = futureDay(5);
let bb: MockBrokerBayClient;
let sent: OperatorMessage[];

async function plan(refs: string[]): Promise<string> {
  const c = { chatKey: "telegram:111", turnStartedAt: new Date(), proposedActionIds: [] as string[] };
  await executeShowingTool("plan_showing_schedule", c, {
    stops: refs.map((r) => ({ listing_ref: r })),
    window_start: iso(DAY, 13),
    client_name: "Lee",
  });
  return c.proposedActionIds[0]!;
}

beforeEach(() => {
  state.reset();
  bb = new MockBrokerBayClient();
  setBrokerBayClient(bb);
  sent = [];
  registerOperatorChannel("telegram", {
    async send(_to, msg) {
      sent.push(msg);
      return { ref: "1" };
    },
    async clearButtons() {},
    async typing() {},
  });
  setMapsClient({ async driveMatrix(stops) { return stops.map((_, i) => stops.map((_, j) => (i === j ? 0 : 10))); } });
});

describe("pending actions", () => {
  it("books exactly once even if Confirm is tapped twice", async () => {
    const id = await plan(["mock:1-a-st", "mock:2-b-st"]);
    const first = await confirmAndExecute(id, "telegram_button", "111");
    const second = await confirmAndExecute(id, "telegram_button", "111");
    expect(first.ok).toBe(true);
    expect(second.text).toBe("That was already done.");
    expect(bb.bookings).toHaveLength(2);
  });

  it("won't confirm an expired proposal", async () => {
    const id = await plan(["mock:1-a-st"]);
    state.actions[0]!.expiresAt = new Date(Date.now() - 1000);
    const r = await confirmAndExecute(id, "telegram_button", "111");
    expect(r.text).toMatch(/expired/);
    expect(bb.bookings).toHaveLength(0);
  });

  it("expires stale proposals and releases their planned stops", async () => {
    await plan(["mock:1-a-st"]);
    state.actions[0]!.expiresAt = new Date(Date.now() - 1000);
    expect(await expireStaleActions()).toBe(1);
    expect(state.actions[0]!.status).toBe("expired");
    expect(state.requests[0]!.status).toBe("cancelled");
  });

  it("cancel sends nothing", async () => {
    const id = await plan(["mock:1-a-st"]);
    const r = await decideAction(id, "cancel", "telegram_button", "111");
    expect(r.message).toMatch(/Nothing was sent/);
    expect(state.tours[0]!.status).toBe("cancelled");
    expect(bb.bookings).toHaveLength(0);
  });

  it("keeps the action open and alerts Ray when the login has expired, then retries cleanly", async () => {
    const id = await plan(["mock:1-a-st", "mock:2-b-st"]);
    bb.expired = true;
    const r = await confirmAndExecute(id, "telegram_button", "111");
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/couldn't get into BrokerBay/);
    expect(state.actions[0]!.status).toBe("confirmed");
    expect(state.requests.every((x) => x.status === "planned")).toBe(true);
    expect(sent.some((m) => /couldn't sign back in to BrokerBay/.test(m.text))).toBe(true);

    bb.expired = false;
    const retry = await confirmAndExecute(id, "chat_reply", "111");
    expect(retry.ok).toBe(true);
    expect(state.actions[0]!.status).toBe("done");
    expect(bb.bookings).toHaveLength(2);
  });

  it("stops and says so when the account isn't verified", async () => {
    const id = await plan(["mock:1-a-st"]);
    bb.notVerified = true;
    bb.toursSupported = false;
    const r = await confirmAndExecute(id, "telegram_button", "111");
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/not verified/);
    expect(r.text).toMatch(/1-877-699-6787/);
    expect(state.actions[0]!.status).toBe("failed");
  });

  it("books stop by stop when native tours aren't available, and reports partial failures", async () => {
    const id = await plan(["mock:1-a-st", "mock:2-b-st", "mock:3-c-st"]);
    bb.toursSupported = false;
    // Someone else takes the second stop's slot before Ray confirms.
    const taken = state.requests[1]!;
    await bb.requestShowing({ listingRef: taken.listingRef!, startsAt: taken.startsAt, durationMin: 30 });
    const r = await confirmAndExecute(id, "telegram_button", "111");
    expect(r.text).toContain("Sent 2 of 3 to BrokerBay.");
    expect(r.text).toMatch(/✗ .*2 b st: That time slot is not available on BrokerBay\. Open instead:/);
    expect(r.text.match(/✓/g)).toHaveLength(2);
    expect(state.tours[0]!.status).toBe("partially_booked");
    expect(taken.status).toBe("failed");
  });
});
