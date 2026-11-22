import { beforeEach, describe, expect, it, vi } from "vitest";

const enqueued: Array<{ type: string; payload?: Record<string, unknown> }> = [];
vi.mock("../jobs/queue.js", () => ({ enqueue: async (j: { type: string; payload?: Record<string, unknown> }) => void enqueued.push(j) }));
vi.mock("../jobs/worker.js", () => ({ kickWorker: () => {} }));
vi.mock("../showing-agent/store.js", () => import("../showing-agent/test-store.js"));

import { actionButtons, parseActionData, registerOperatorChannel, type OperatorMessage } from "./channel.js";
import { handleOperatorInbound } from "./inbound.js";
import { normalizeShowingBotUpdate, telegramShowingBot } from "./telegram.js";

const ID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
// config() is read lazily and cached, so this applies to the whole file.
process.env.SHOWING_BOT_TOKEN = "123:abc";

describe("normalizeShowingBotUpdate", () => {
  it("reads private text messages and button taps", () => {
    expect(
      normalizeShowingBotUpdate({ update_id: 1, message: { message_id: 5, text: "hi", chat: { id: 111, type: "private" }, from: { id: 111, first_name: "Ray" } } }),
    ).toMatchObject({ chatKey: "telegram:111", userId: "111", kind: "text", text: "hi", messageRef: "5" });
    expect(
      normalizeShowingBotUpdate({
        update_id: 2,
        callback_query: { id: "cb1", data: `a:${ID}:c`, from: { id: 111 }, message: { message_id: 9, chat: { id: 111, type: "private" } } },
      }),
    ).toMatchObject({ kind: "action", actionId: ID, decision: "confirm", callbackId: "cb1", messageRef: "9" });
  });

  it("ignores groups, bots, and unknown buttons", () => {
    expect(normalizeShowingBotUpdate({ message: { text: "x", chat: { id: -5, type: "group" }, from: { id: 1 } } })).toBeNull();
    expect(normalizeShowingBotUpdate({ message: { text: "x", chat: { id: 1, type: "private" }, from: { id: 1, is_bot: true } } })).toBeNull();
    expect(normalizeShowingBotUpdate({ callback_query: { data: "nope", from: { id: 1 }, message: { chat: { id: 1, type: "private" } } } })).toBeNull();
  });
});

describe("action buttons", () => {
  it("round-trip through callback data within Telegram's 64-byte limit", () => {
    const [[ok, no]] = actionButtons(ID, "✅ Book") as [[{ data: string }, { data: string }]];
    expect(Buffer.byteLength(ok.data)).toBeLessThanOrEqual(64);
    expect(parseActionData(ok.data)).toEqual({ actionId: ID, decision: "confirm" });
    expect(parseActionData(no.data)).toEqual({ actionId: ID, decision: "cancel" });
  });
});

describe("handleOperatorInbound", () => {
  let sent: Array<{ to: string; msg: OperatorMessage }>;
  let acks: string[];
  beforeEach(() => {
    enqueued.length = 0;
    sent = [];
    acks = [];
    registerOperatorChannel("telegram", {
      async send(to, msg) {
        sent.push({ to, msg });
        return { ref: null };
      },
      async clearButtons() {},
      async typing() {},
      async ackAction(_id, text) {
        acks.push(text);
      },
    });
  });

  const text = (userId: string, t: string) => ({ chatKey: `telegram:${userId}`, userId, name: null, kind: "text" as const, text: t, messageRef: "1" });

  it("tells anyone their id, ignores strangers otherwise", async () => {
    expect(await handleOperatorInbound(text("999", "/whoami"))).toBe("command");
    expect(sent[0]!.msg.text).toContain("999");
    expect(await handleOperatorInbound(text("999", "book N1234567"))).toBe("ignored");
    expect(enqueued).toHaveLength(0);
  });

  it("queues an agent turn for Ray's messages", async () => {
    expect(await handleOperatorInbound(text("111", "book N1234567 sat 2pm"))).toBe("turn");
    expect(enqueued[0]).toMatchObject({ type: "showing-agent-turn", payload: { chatKey: "telegram:111", text: "book N1234567 sat 2pm" } });
  });

  it("queues a button tap for the executor, without the model", async () => {
    const r = await handleOperatorInbound({ chatKey: "telegram:111", userId: "111", name: null, kind: "action", actionId: ID, decision: "confirm", callbackId: "cb" });
    expect(r).toBe("action");
    expect(acks).toEqual(["On it…"]);
    expect(enqueued[0]).toMatchObject({ type: "operator-action", payload: { actionId: ID, decision: "confirm", via: "telegram_button" } });
  });

  it("rejects a stranger's button tap", async () => {
    await handleOperatorInbound({ chatKey: "telegram:999", userId: "999", name: null, kind: "action", actionId: ID, decision: "confirm", callbackId: "cb" });
    expect(acks).toEqual(["Not allowed."]);
    expect(enqueued).toHaveLength(0);
  });
});

describe("telegram channel", () => {
  it("sends HTML with buttons, and falls back to plain text if Telegram rejects the HTML", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      calls.push(body);
      const bad = body.parse_mode === "HTML" && String(body.text).includes("<broken");
      return new Response(JSON.stringify(bad ? { ok: false, description: "can't parse" } : { ok: true, result: { message_id: 42 } }), { status: bad ? 400 : 200 });
    }) as unknown as typeof fetch;
    try {
      const ch = telegramShowingBot();
      const ok = await ch.send("111", { text: "plain", html: "<b>rich</b>", buttons: actionButtons(ID, "✅ Book") });
      expect(ok.ref).toBe("42");
      expect(calls[0]).toMatchObject({ parse_mode: "HTML", text: "<b>rich</b>" });
      expect((calls[0]!.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard[0]).toHaveLength(2);
      calls.length = 0;
      await ch.send("111", { text: "plain fallback", html: "<broken" });
      expect(calls.map((c) => c.parse_mode ?? "none")).toEqual(["HTML", "none"]);
      expect(calls[1]!.text).toBe("plain fallback");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
