import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueued: Array<{ type: string }> = [];
vi.mock("../jobs/queue.js", () => ({ enqueue: async (j: { type: string }) => void enqueued.push(j) }));
vi.mock("./store.js", () => import("./test-store.js"));

import { state } from "./test-store.js";
import { findStatusChanges } from "./status-sync.js";
import { brokerbayStatusSyncHandler } from "../jobs/handlers/brokerbay-status-sync.js";
import { confirmAndExecute } from "./actions.js";
import { executeShowingTool } from "./tools.js";
import { setBrokerBayClient } from "../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../channels/brokerbay/mock.js";
import { setMapsClient } from "../channels/maps.js";
import { registerOperatorChannel, type OperatorMessage } from "../operator/channel.js";
import type { ShowingRequest } from "../db/schema.js";
import { futureDay, iso, at } from "./test-helpers.js";

const DAY = futureDay(3);

describe("findStatusChanges", () => {
  const row = { id: "r1", brokerbayRef: "BB-1", listingRef: "x", propertyAddress: "12 Main St, Toronto", startsAt: at(DAY, 14), status: "requested", instructions: null } as ShowingRequest;

  it("matches by BrokerBay ref, else by address and time", () => {
    expect(findStatusChanges([row], [{ brokerbayRef: "BB-1", listingRef: null, address: "?", startsAt: at(DAY, 9), status: "confirmed", accessInstructions: null, lockboxCode: null }])).toHaveLength(1);
    const byAddress = findStatusChanges([{ ...row, brokerbayRef: null }], [
      { brokerbayRef: "BB-9", listingRef: null, address: "12 Main Street", startsAt: at(DAY, 14, 15), status: "declined", accessInstructions: null, lockboxCode: null },
    ]);
    expect(byAddress[0]).toMatchObject({ status: "declined", brokerbayRef: "BB-9" });
  });

  it("reports new access instructions even without a status change", () => {
    const ch = findStatusChanges([row], [{ brokerbayRef: "BB-1", listingRef: null, address: "", startsAt: at(DAY, 14), status: "requested", accessInstructions: "Lockbox on side door", lockboxCode: null }]);
    expect(ch[0]!.accessInstructions).toBe("Lockbox on side door");
  });

  it("ignores unchanged and unmatched showings", () => {
    expect(findStatusChanges([row], [{ brokerbayRef: "BB-1", listingRef: null, address: "", startsAt: at(DAY, 14), status: "requested", accessInstructions: null, lockboxCode: null }])).toEqual([]);
    expect(findStatusChanges([row], [])).toEqual([]);
  });
});

describe("brokerbay-status-sync job", () => {
  let bb: MockBrokerBayClient;
  let sent: OperatorMessage[];
  beforeEach(() => {
    state.reset();
    enqueued.length = 0;
    bb = new MockBrokerBayClient();
    setBrokerBayClient(bb);
    sent = [];
    registerOperatorChannel("telegram", {
      async send(_to, msg) {
        sent.push(msg);
        return { ref: null };
      },
      async clearButtons() {},
      async typing() {},
    });
    setMapsClient({ async driveMatrix(stops) { return stops.map((_, i) => stops.map((_, j) => (i === j ? 0 : 10))); } });
  });

  it("tells Ray when the listing brokerage accepts, and reschedules itself", async () => {
    const c = { chatKey: "telegram:111", turnStartedAt: new Date(), proposedActionIds: [] as string[] };
    await executeShowingTool("plan_showing_schedule", c, { stops: [{ listing_ref: "mock:1-a-st" }], window_start: iso(DAY, 13), client_name: "Patel" });
    await confirmAndExecute(c.proposedActionIds[0]!, "telegram_button", "111");
    const row = state.requests[0]!;
    expect(row.status).toBe("requested");

    bb.setStatus(row.brokerbayRef!, "confirmed");
    await brokerbayStatusSyncHandler({});
    expect(row.status).toBe("confirmed");
    expect(sent.at(-1)!.text).toMatch(/BrokerBay update\n1 a st: ✅ confirmed/);
    expect(sent.at(-1)!.html).toContain("<b>PATEL</b>");
    expect(enqueued.map((j) => j.type)).toEqual(["brokerbay-status-sync"]);

    sent.length = 0;
    await brokerbayStatusSyncHandler({});
    expect(sent).toHaveLength(0); // nothing new
  });
});
