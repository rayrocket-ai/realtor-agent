import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueued: Array<{ type: string }> = [];
vi.mock("../queue.js", () => ({ enqueue: async (j: { type: string }) => void enqueued.push(j) }));
vi.mock("../../showing-agent/store.js", () => import("../../showing-agent/test-store.js"));
process.env.BROKERBAY_MODE = "live";

import { state } from "../../showing-agent/test-store.js";
import { brokerbayKeepaliveHandler } from "./brokerbay-keepalive.js";
import { setBrokerBayClient } from "../../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../../channels/brokerbay/mock.js";
import { registerOperatorChannel, type OperatorMessage } from "../../operator/channel.js";

describe("brokerbay-keepalive", () => {
  let bb: MockBrokerBayClient;
  let sent: OperatorMessage[];
  beforeEach(() => {
    state.reset();
    enqueued.length = 0;
    bb = new MockBrokerBayClient();
    setBrokerBayClient(bb);
    sent = [];
    registerOperatorChannel("telegram", { async send(_t, m) { sent.push(m); return { ref: null }; }, async clearButtons() {}, async typing() {} });
  });

  it("records health, stays quiet when signed in, and always reschedules itself", async () => {
    await brokerbayKeepaliveHandler({});
    expect(state.appState.get("brokerbay_health")).toMatchObject({ ok: true });
    expect(sent).toHaveLength(0);
    expect(enqueued.map((j) => j.type)).toEqual(["brokerbay-keepalive"]);
  });

  it("alerts Ray only when sign-in can't be fixed automatically", async () => {
    bb.expired = true;
    await brokerbayKeepaliveHandler({});
    expect(state.appState.get("brokerbay_health")).toMatchObject({ ok: false });
    expect(sent[0]!.text).toMatch(/couldn't sign back in to BrokerBay automatically/);
    await brokerbayKeepaliveHandler({});
    expect(sent).toHaveLength(1); // throttled
  });
});
