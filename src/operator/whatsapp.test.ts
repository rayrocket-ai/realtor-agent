import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueued: Array<{ type: string; payload?: Record<string, unknown> }> = [];
vi.mock("../jobs/queue.js", () => ({ enqueue: async (j: { type: string; payload?: Record<string, unknown> }) => void enqueued.push(j) }));
vi.mock("../jobs/worker.js", () => ({ kickWorker: () => {} }));
vi.mock("../showing-agent/store.js", () => import("../showing-agent/test-store.js"));

process.env.BOOSEND_API_KEY = "test-key";
process.env.ALLOWED_WHATSAPP_NUMBERS = "+1 (416) 555-0000";

import { state } from "../showing-agent/test-store.js";
import { isAllowedWhatsappNumber, rememberWhatsappConversation, whatsappOperatorChannel } from "./whatsapp.js";
import { handleOperatorInbound, quickDecision } from "./inbound.js";
import { notifyOperators, registerOperatorChannel, rememberWhatsappChat, type OperatorMessage } from "./channel.js";
import { proposeAction } from "../showing-agent/actions.js";
import { setAppState } from "../showing-agent/store.js";

beforeEach(() => {
  state.reset();
  enqueued.length = 0;
});

describe("isAllowedWhatsappNumber", () => {
  it("matches Ray's number however it's formatted", () => {
    expect(isAllowedWhatsappNumber("14165550000")).toBe(true);
    expect(isAllowedWhatsappNumber("+1 416-555-0000")).toBe(true);
    expect(isAllowedWhatsappNumber("4165550000")).toBe(true);
    expect(isAllowedWhatsappNumber("4165559999")).toBe(false);
    expect(isAllowedWhatsappNumber(null)).toBe(false);
  });
});

describe("WhatsApp channel (Boosend)", () => {
  it("sends text in the stored conversation and throws on failure", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const realFetch = globalThis.fetch;
    let fail = false;
    globalThis.fetch = (async (_u: string, init: { body: string }) => {
      calls.push(JSON.parse(init.body));
      return fail ? new Response("outside 24h window", { status: 400 }) : new Response(JSON.stringify({ id: "m1" }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await rememberWhatsappConversation("c1", "conv9");
      const ch = whatsappOperatorChannel();
      expect(ch.supportsButtons).toBe(false);
      expect((await ch.send("c1", { text: "hi" })).ref).toBe("m1");
      expect(calls[0]).toMatchObject({ channel: "whatsapp", contact_id: "c1", conversation_id: "conv9", text: "hi" });
      fail = true;
      await expect(ch.send("c1", { text: "hi" })).rejects.toThrow(/Boosend send failed/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("falls back to Telegram, then email, when WhatsApp can't deliver", async () => {
    const tg: OperatorMessage[] = [];
    registerOperatorChannel("whatsapp", { async send() { throw new Error("24h window"); }, async clearButtons() {}, async typing() {} });
    registerOperatorChannel("telegram", { async send(_t, m) { tg.push(m); return { ref: null }; }, async clearButtons() {}, async typing() {} });
    await rememberWhatsappChat("whatsapp:c1");
    await notifyOperators("Kirby Chan's showing is confirmed");
    expect(tg.map((m) => m.text)).toEqual(["Kirby Chan's showing is confirmed"]);

    registerOperatorChannel("telegram", { async send() { throw new Error("down"); }, async clearButtons() {}, async typing() {} });
    await notifyOperators("second");
    expect(enqueued.at(-1)).toMatchObject({ type: "notify-realtor" });
    registerOperatorChannel("whatsapp", undefined);
    registerOperatorChannel("telegram", undefined);
  });
});

describe("one-word replies", () => {
  const chat = "whatsapp:c1";
  async function propose(kind: "book_tour" | "respond_showing") {
    return proposeAction({ chatKey: chat, kind, payload: { tourId: "t", listingShowingId: "x" }, summary: "s" });
  }

  it("YES / NO / DENY act on the single open proposal", async () => {
    const a = await propose("book_tour");
    expect(await quickDecision(chat, "Yes!")).toEqual({ actionId: a.id, decision: "confirm" });
    expect(await quickDecision(chat, "no")).toEqual({ actionId: a.id, decision: "cancel" });
    expect(await quickDecision(chat, "deny")).toBeNull(); // deny only means something on a request
    expect(await quickDecision(chat, "yes but at 3pm")).toBeNull();
    await propose("respond_showing");
    expect(await quickDecision(chat, "yes")).toBeNull(); // two open: let the agent ask which
  });

  it("routes Ray's WhatsApp message: a code while signing in, a quick answer, or an agent turn", async () => {
    registerOperatorChannel("whatsapp", { async send() { return { ref: null }; }, async clearButtons() {}, async typing() {} });
    const msg = (text: string) => ({ chatKey: chat, userId: "wa:14165550000", name: "Ray", kind: "text" as const, text, messageRef: String(Math.random()) });

    await setAppState("brokerbay_awaiting_code", new Date().toISOString());
    expect(await handleOperatorInbound(msg("482913"))).toBe("command");
    expect(state.appState.get("brokerbay_login_code")).toMatchObject({ code: "482913" });
    await setAppState("brokerbay_awaiting_code", null);

    const a = await propose("book_tour");
    expect(await handleOperatorInbound(msg("yes"))).toBe("action");
    expect(enqueued.at(-1)).toMatchObject({ type: "operator-action", payload: { actionId: a.id, decision: "confirm", via: "chat_reply" } });

    expect(await handleOperatorInbound(msg("what's on my listings tomorrow?"))).toBe("turn");
    expect(await handleOperatorInbound({ ...msg("hi"), userId: "wa:16475550000" })).toBe("ignored");
    registerOperatorChannel("whatsapp", undefined);
  });
});
