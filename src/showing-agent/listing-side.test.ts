import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueued: Array<{ type: string; payload?: Record<string, unknown> }> = [];
vi.mock("../jobs/queue.js", () => ({ enqueue: async (j: { type: string; payload?: Record<string, unknown> }) => void enqueued.push(j) }));
vi.mock("../jobs/worker.js", () => ({ kickWorker: () => {} }));
vi.mock("./store.js", () => import("./test-store.js"));

import { state } from "./test-store.js";
import { syncIncoming } from "./listing-side.js";
import { executeShowingTool } from "./tools.js";
import { buildDigest } from "./day.js";
import { setBrokerBayClient } from "../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../channels/brokerbay/mock.js";
import { setMapsClient } from "../channels/maps.js";
import { registerOperatorChannel, type OperatorMessage } from "../operator/channel.js";
import { handleOperatorInbound } from "../operator/inbound.js";
import { operatorActionHandler } from "../jobs/handlers/showing-agent.js";
import { at, futureDay, iso } from "./test-helpers.js";

const DAY = futureDay(2);
let bb: MockBrokerBayClient;
let sent: OperatorMessage[];
const ctx = () => ({ chatKey: "telegram:111", turnStartedAt: new Date(), proposedActionIds: [] as string[] });

async function runQueued(): Promise<void> {
  for (const j of enqueued.splice(0)) if (j.type === "operator-action") await operatorActionHandler(j.payload ?? {});
}

beforeEach(() => {
  state.reset();
  enqueued.length = 0;
  bb = new MockBrokerBayClient();
  setBrokerBayClient(bb);
  sent = [];
  registerOperatorChannel("telegram", {
    async send(_to, msg) {
      sent.push(msg);
      return { ref: String(sent.length) };
    },
    async clearButtons() {},
    async typing() {},
  });
  setMapsClient({ async driveMatrix(s) { return s.map((_, i) => s.map((_, j) => (i === j ? 0 : 12))); } });
});

describe("requests on Ray's listings", () => {
  it("stores a new request once, sends one card, and approves on a one-word reply", async () => {
    bb.addIncoming({ startsAt: at(DAY, 14) });
    const first = await syncIncoming();
    expect(first?.created).toBe(1);
    expect(state.myListings[0]).toMatchObject({ propertyAddress: "33 Valleyford Avenue, Richmond Hill", brokerbayRef: "mock:my-33-valleyford" });
    expect(state.listingShowings[0]).toMatchObject({ status: "requested", agentName: "Kirby Chan", agentBrokerage: "Homelife Realty" });
    const card = sent.at(-1)!;
    expect(card.text).toContain("📥 Showing request on 33 Valleyford Avenue");
    expect(card.text).toContain("Kirby Chan · Homelife Realty · 416-555-0199");
    expect(card.text).toContain("Reply APPROVE or DENY");

    await syncIncoming();
    expect(state.listingShowings).toHaveLength(1);
    expect(sent.filter((m) => m.text.includes("📥"))).toHaveLength(1);

    expect(await handleOperatorInbound({ chatKey: "telegram:111", userId: "111", name: null, kind: "text", text: "approve" })).toBe("action");
    await runQueued();
    expect(bb.incoming[0]!.status).toBe("confirmed");
    expect(state.listingShowings[0]!.status).toBe("confirmed");
    expect(sent.at(-1)!.text).toMatch(/^✅ Approved Kirby Chan showing on 33 Valleyford/);
  });

  it("DENY uses the same card's other answer", async () => {
    bb.addIncoming({ startsAt: at(DAY, 15) });
    await syncIncoming();
    await handleOperatorInbound({ chatKey: "telegram:111", userId: "111", name: null, kind: "text", text: "deny" });
    await runQueued();
    expect(bb.incoming[0]!.status).toBe("declined");
    expect(sent.at(-1)!.text).toMatch(/^❌ Denied/);
  });

  it("before discovery: no buttons, a BrokerBay link instead", async () => {
    bb.listingWritesEnabled = false;
    bb.addIncoming({ startsAt: at(DAY, 16) });
    await syncIncoming();
    expect(sent.at(-1)!.text).toContain("Approve or deny it in BrokerBay: https://edge.brokerbay.com/#/my_business/showings/seller");
    expect(state.actions).toHaveLength(0);
  });

  it("reports status changes made on BrokerBay's side", async () => {
    const r = bb.addIncoming({ startsAt: at(DAY, 17) });
    await syncIncoming();
    r.status = "cancelled";
    await syncIncoming();
    expect(sent.at(-1)!.text).toMatch(/🔔 33 Valleyford Avenue, Richmond Hill: Kirby Chan .* is now 🚫 cancelled/);
  });
});

describe("listing settings tools", () => {
  it("reads settings and changes them only after confirmation", async () => {
    await syncIncoming(); // nothing yet, but listing lookup works by ref
    const read = await executeShowingTool("get_listing_settings", ctx(), { listing: "mock:my-33-valleyford" });
    expect(read.result).toContain("approval: needs approval");
    expect(read.result).toContain("Seller (mock) (416-555-0110; notified by sms)");

    const c = ctx();
    const prop = await executeShowingTool("change_listing_settings", c, {
      listing: "mock:my-33-valleyford",
      approval_mode: "auto_confirm",
      add_blocks: [{ start: iso(DAY, 12), end: iso(DAY, 14), reason: "Seller home" }],
      seller_contacts: [{ name: "Mrs. Lee", phone: "416-555-0123", notify_by: ["sms", "email"] }],
    });
    expect(prop.result).toMatch(/^PROPOSED/);
    expect(bb.settings.get("mock:my-33-valleyford")!.approvalMode).toBe("approval_required");
    expect(state.actions[0]!.summary).toContain("approval → auto-confirm");
    expect(state.actions[0]!.summary).toContain("(Seller home)");

    await handleOperatorInbound({ chatKey: "telegram:111", userId: "111", name: null, kind: "text", text: "yes" });
    await runQueued();
    const after = bb.settings.get("mock:my-33-valleyford")!;
    expect(after.approvalMode).toBe("auto_confirm");
    expect(after.blocks[0]!.start.getTime()).toBe(at(DAY, 12).getTime());
    expect(after.sellerContacts[0]).toMatchObject({ name: "Mrs. Lee", notifyBy: ["sms", "email"] });
    expect(sent.at(-1)!.text).toMatch(/^✅ Showing settings updated/);
  });

  it("before discovery, gives Ray the exact changes to make himself", async () => {
    bb.listingWritesEnabled = false;
    const r = await executeShowingTool("change_listing_settings", ctx(), { listing: "mock:my-33-valleyford", max_duration_min: 45 });
    expect(r.result).toMatch(/^NOT AVAILABLE YET/);
    expect(r.result).toContain("max showing → 45 min");
    expect(state.actions).toHaveLength(0);
  });

  it("proposes suggesting another time on a request", async () => {
    bb.addIncoming({ startsAt: at(DAY, 14) });
    await syncIncoming();
    state.actions.length = 0;
    const c = ctx();
    const r = await executeShowingTool("respond_to_showing_request", c, {
      request_id: state.listingShowings[0]!.id,
      decision: "suggest",
      suggested_start: iso(DAY, 16),
      message: "Seller is home until 3",
    });
    expect(r.result).toMatch(/^PROPOSED/);
    expect(state.actions[0]!.summary).toMatch(/^Suggest .* instead of Kirby Chan showing/);
  });
});

describe("reading BrokerBay and the day", () => {
  it("answers from any section", async () => {
    const r = await executeShowingTool("read_brokerbay", ctx(), { section: "lockboxes" });
    expect(r.result).toContain("SUPRA-MOCK-1");
  });

  it("routes the day and builds the morning digest", async () => {
    const c = ctx();
    await executeShowingTool("plan_showing_schedule", c, { stops: [{ listing_ref: "mock:1-a-st" }, { listing_ref: "mock:2-b-st" }], window_start: iso(DAY, 13), client_name: "Patel" });
    await handleOperatorInbound({ chatKey: "telegram:111", userId: "111", name: null, kind: "text", text: "yes" });
    await runQueued();
    bb.addIncoming({ startsAt: at(DAY, 11) });
    await syncIncoming();

    const route = await executeShowingTool("route_my_day", ctx(), { date: DAY });
    expect(route.result).toMatch(/1\) .* · Patel · requested/);
    expect(route.result).toContain("https://www.google.com/maps/dir/?");
    expect(route.result).toMatch(/On your listings:\n.* 33 Valleyford Avenue, Richmond Hill · Kirby Chan \(Homelife Realty\)/);
  });

  it("evening digest stays quiet when there is nothing", async () => {
    expect(await buildDigest("evening")).toBeNull();
    const morning = await buildDigest("morning");
    expect(morning).toMatch(/^☀️ BrokerBay today/);
    expect(morning).toContain("None booked.");
  });
});
