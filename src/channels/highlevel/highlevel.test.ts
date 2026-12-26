import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const enqueued: Array<{ type: string; payload?: Record<string, unknown> }> = [];
vi.mock("../../jobs/queue.js", () => ({ enqueue: async (j: { type: string; payload?: Record<string, unknown> }) => void enqueued.push(j) }));
vi.mock("../../jobs/worker.js", () => ({ kickWorker: () => {} }));
vi.mock("../../showing-agent/store.js", () => import("../../showing-agent/test-store.js"));

Object.assign(process.env, {
  HIGHLEVEL_API_TOKEN: "test-token",
  HIGHLEVEL_LOCATION_ID: "loc1",
  HIGHLEVEL_WEBHOOK_SECRET: "hook-secret",
  HIGHLEVEL_WHATSAPP_NUMBER: "+16475550001",
  HIGHLEVEL_AGENT_USER_ID: "agentuser1",
  PAPERWORK_WHATSAPP_NUMBER: "+16475550003",
  PAPERWORK_TASK_ID: "trig_test",
  PAPERWORK_TASK_TOKEN: "task-token",
  ALLOWED_WHATSAPP_NUMBERS: "+14165550000",
  SHOWING_BOT_TOKEN: "test:bot",
  ALLOWED_TELEGRAM_USER_IDS: "111",
});

import { state, createShowingRequests } from "../../showing-agent/test-store.js";
import { checkHighLevel } from "./check.js";
import { handleHighLevelContact } from "./inbound.js";
import { notifyOperators, registerOperatorChannel, sendToOperator, type OperatorMessage } from "../../operator/channel.js";
import { setDeliveryCheckMs } from "../../operator/whatsapp.js";
import { proposeAction } from "../../showing-agent/actions.js";
import { queueShowingNote, saveShowingNote } from "../../showing-agent/crm-notes.js";
import { executeShowingTool, showingToolDefinitions } from "../../showing-agent/tools.js";
import { webhookRoutes } from "../../server/routes/webhooks.js";

const RAY = "rayContact01";
const CHAT = `whatsapp:hl:${RAY}`;
const realFetch = globalThis.fetch;

let messages: Array<Record<string, unknown>>;
let contacts: Array<Record<string, unknown>>;
let sent: Array<Record<string, unknown>>;
let notes: Array<{ contactId: string; body: string; userId?: string }>;
let sentStatus: string;
let fired: string[];
let fireStatus: number;
let failWith: { match: RegExp; status: number } | null;

const inbound = (id: string, body: string, extra: Record<string, unknown> = {}) => ({
  id, body, messageType: "TYPE_WHATSAPP", direction: "inbound", dateAdded: new Date().toISOString(), from: "+14165550000", to: "+16475550001", ...extra,
});

beforeEach(() => {
  state.reset();
  enqueued.length = 0;
  messages = [];
  contacts = [];
  sent = [];
  notes = [];
  fired = [];
  fireStatus = 200;
  sentStatus = "delivered";
  failWith = null;
  setDeliveryCheckMs(0);
  globalThis.fetch = (async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    const u = new URL(url);
    if (u.host === "api.anthropic.com") {
      expect(u.pathname).toBe("/v1/claude_code/routines/trig_test/fire");
      expect(init.headers.Authorization).toBe("Bearer task-token");
      if (fireStatus === 0) throw new Error("timed out");
      fired.push(JSON.parse(init.body!).text);
      return new Response("{}", { status: fireStatus });
    }
    expect(u.host).toBe("services.leadconnectorhq.com");
    expect(init.headers.Authorization).toBe("Bearer test-token");
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (failWith?.match.test(u.pathname)) return json({ message: "no" }, failWith.status);
    const body = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === "/conversations/search") return json({ conversations: [{ id: "conv1", contactId: u.searchParams.get("contactId") }] });
    if (u.pathname === "/conversations/conv1/messages") return json({ messages: { messages } });
    if (u.pathname === "/conversations/messages") { sent.push(body); return json({ messageId: `out${sent.length}` }); }
    if (u.pathname.startsWith("/conversations/messages/")) return json({ message: { status: sentStatus } });
    if (u.pathname === "/contacts/search") return json({ contacts });
    const note = u.pathname.match(/^\/contacts\/([^/]+)\/notes$/);
    if (note) { notes.push({ contactId: note[1]!, ...body }); return json({ note: {} }); }
    if (u.pathname.startsWith("/users/")) return json({ name: "Showings Agent" });
    const one = u.pathname.match(/^\/contacts\/([^/]+)$/);
    if (one) return json({ contact: contacts.find((c) => c.id === one[1]) });
    throw new Error(`unexpected ${u.pathname}`);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  registerOperatorChannel("telegram", undefined);
});

describe("WhatsApp in through HighLevel", () => {
  it("turns Ray's message into one agent turn, however often the webhook repeats", async () => {
    messages = [inbound("m1", "what's my day?")];
    expect(await handleHighLevelContact(RAY)).toBe(1);
    expect(await handleHighLevelContact(RAY)).toBe(0);
    expect(enqueued).toEqual([expect.objectContaining({ type: "showing-agent-turn", payload: { chatKey: CHAT, text: "what's my day?" } })]);
  });

  it("a repeated YES never confirms a later proposal", async () => {
    const make = () => proposeAction({ chatKey: CHAT, kind: "book_tour", payload: { tourId: "t" }, summary: "s" });
    const first = await make();
    messages = [inbound("m1", "yes")];
    await handleHighLevelContact(RAY);
    expect(enqueued.at(-1)).toMatchObject({ type: "operator-action", payload: { actionId: first.id, decision: "confirm" } });
    first.status = "done";
    await make();
    await handleHighLevelContact(RAY);
    expect(enqueued).toHaveLength(1);
  });

  it("ignores other senders, other channels, old messages, and the other agent's number", async () => {
    messages = [
      inbound("a", "book it", { from: "+16475559999" }),
      inbound("b", "book it", { messageType: "TYPE_EMAIL" }),
      inbound("c", "book it", { direction: "outbound" }),
      inbound("d", "book it", { dateAdded: new Date(Date.now() - 45 * 60_000).toISOString() }),
      inbound("e", "book it", { to: "+16475550002" }),
    ];
    expect(await handleHighLevelContact(RAY)).toBe(0);
    expect(enqueued).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("falls back to the contact's phone when a message has no sender", async () => {
    contacts = [{ id: RAY, firstName: "Ray", phone: "+16475559999" }];
    messages = [inbound("m1", "hi", { from: undefined })];
    expect(await handleHighLevelContact(RAY)).toBe(0);
    contacts = [{ id: RAY, firstName: "Ray", phone: "+1 416-555-0000" }];
    expect(await handleHighLevelContact(RAY)).toBe(1);
  });

  it("webhook needs the secret, and retries later when HighLevel is down", async () => {
    const app = Fastify();
    await app.register(webhookRoutes);
    const post = (secret: string, payload: object) => app.inject({ method: "POST", url: "/webhooks/highlevel", headers: { "x-webhook-secret": secret }, payload });
    messages = [inbound("m1", "hello")];
    expect((await post("wrong", { contact_id: RAY })).statusCode).toBe(401);
    expect((await post("hook-secret", { contact_id: "../../users" })).statusCode).toBe(400);
    expect(enqueued).toHaveLength(0);
    expect((await post("hook-secret", { contact_id: RAY })).json()).toEqual({ ok: true, handled: 1 });
    failWith = { match: /search/, status: 500 };
    expect((await post("hook-secret", { contact_id: RAY })).json()).toEqual({ ok: true, queued: true });
    expect(enqueued.at(-1)).toMatchObject({ type: "highlevel-inbound", payload: { contactId: RAY } });
    await app.close();
  });
});

describe("WhatsApp out through HighLevel", () => {
  it("replies from the agent's number, only inside the 24-hour window", async () => {
    await expect(sendToOperator(CHAT, "hi")).rejects.toThrow(/24-hour/);
    messages = [inbound("m1", "hello")];
    await handleHighLevelContact(RAY);
    await sendToOperator(CHAT, "hi");
    expect(sent).toEqual([{ type: "WhatsApp", contactId: RAY, message: "hi", fromNumber: "+16475550001" }]);
  });

  it("answers a text with a text, with no 24-hour limit, and switches back to WhatsApp when Ray does", async () => {
    const sms = { messageType: "TYPE_SMS" };
    messages = [
      inbound("t1", "my day?", sms),
      inbound("t2", "book it", { ...sms, to: "+16475550009" }), // another business line
      inbound("t3", "book it", { ...sms, from: undefined }),
      inbound("t4", "SEND 1234", { ...sms, to: "+16475550003" }), // paperwork is WhatsApp only
    ];
    expect(await handleHighLevelContact(RAY)).toBe(1);
    expect(fired).toHaveLength(0);
    await sendToOperator(CHAT, "x".repeat(2_000));
    expect(sent.map((s) => s.type)).toEqual(["SMS", "SMS"]);
    messages = [inbound("m1", "hi")];
    await handleHighLevelContact(RAY);
    await sendToOperator(CHAT, "hello");
    expect(sent.at(-1)).toMatchObject({ type: "WhatsApp", message: "hello" });
  });

  it("an update WhatsApp didn't deliver goes to the next channel instead", async () => {
    const tg: OperatorMessage[] = [];
    registerOperatorChannel("telegram", { async send(_t, m) { tg.push(m); return { ref: null }; }, async clearButtons() {}, async typing() {} });
    messages = [inbound("m1", "hello")];
    await handleHighLevelContact(RAY);
    await notifyOperators("confirmed");
    expect(enqueued.filter((j) => j.type === "notify-realtor")).toHaveLength(0);
    sentStatus = "failed";
    await notifyOperators("denied");
    expect(tg.map((m) => m.text)).toEqual(["denied"]);
    expect(enqueued.filter((j) => j.type === "notify-realtor")).toHaveLength(0);
  });
});

describe("messages to the paperwork agent's number", () => {
  const pw = { to: "+16475550003" };

  it("start its task once, and never reach the showings agent", async () => {
    messages = [inbound("p2", "SEND 4821", pw), inbound("p1", "waiver for 1 A St", pw), inbound("s1", "my day?")];
    expect(await handleHighLevelContact(RAY)).toBe(3);
    expect(await handleHighLevelContact(RAY)).toBe(0);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain(RAY);
    expect(fired[0]).toMatch(/p1/);
    expect(fired[0]).toMatch(/p2/);
    expect(fired[0]).not.toMatch(/SEND|waiver/); // the agent reads the text from HighLevel itself
    expect(enqueued.map((j) => j.payload)).toEqual([{ chatKey: CHAT, text: "my day?" }]);
  });

  it("from anyone but Ray start nothing", async () => {
    messages = [inbound("p1", "send it", { ...pw, from: "+16475559999" })];
    expect(await handleHighLevelContact(RAY)).toBe(0);
    expect(fired).toHaveLength(0);
  });

  it("are retried when the task is busy", async () => {
    messages = [inbound("p1", "offer", pw)];
    fireStatus = 429;
    await expect(handleHighLevelContact(RAY)).rejects.toThrow(/busy/);
    fireStatus = 200;
    expect(await handleHighLevelContact(RAY)).toBe(1);
  });

  it.each([[401, /couldn't start/], [0, /couldn't confirm/]])("tell Ray, without retrying, when starting fails (%s)", async (status, text) => {
    messages = [inbound("p1", "offer", pw)];
    fireStatus = status;
    expect(await handleHighLevelContact(RAY)).toBe(1);
    expect(await handleHighLevelContact(RAY)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ fromNumber: "+16475550003", message: expect.stringMatching(text) });
  });
});

describe("go-live check", () => {
  const bad = async () => (await checkHighLevel()).filter((l) => !l.ok).map((l) => l.text);
  // The fake search has no contact filter here, so give it one.
  const withContact = () => {
    const f = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      if (u.searchParams.get("lastMessageType")) return new Response(JSON.stringify({ conversations: [{ contactId: RAY }] }));
      return f(url, init);
    }) as typeof fetch;
  };

  it("passes when Ray's message reached an agent, and changes nothing", async () => {
    withContact();
    messages = [inbound("m1", "hi")];
    expect(await bad()).toEqual([]);
    expect([sent, notes, fired, enqueued].every((x) => x.length === 0)).toBe(true);
  });

  it("names the missing permission, the missing message, and a missing number", async () => {
    withContact();
    failWith = { match: /contacts/, status: 401 };
    expect(await bad()).toEqual([expect.stringContaining('"View Contacts"'), expect.stringContaining("No WhatsApp or text message")]);
    failWith = null;
    messages = [inbound("m1", "hi", { to: undefined })];
    expect(await bad()).toEqual([expect.stringContaining("which number you wrote to")]);
  });
});

describe("client notes", () => {
  const booked = (clientName: string) =>
    createShowingRequests([{ propertyAddress: "1 A St", mlsNumber: "N123", clientName, tourId: "tour1", status: "confirmed", lockboxCode: "4821", instructions: "Alarm 9911", startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 88_000_000) }]);
  const run = async (clientName: string, key = "k") => {
    const rows = await booked(clientName);
    await queueShowingNote(rows, key, CHAT);
    await saveShowingNote(enqueued.at(-1)!.payload!);
    return rows;
  };
  beforeEach(async () => {
    messages = [inbound("m0", "hello")];
    await handleHighLevelContact(RAY);
    enqueued.length = 0;
  });

  it("saves one note under the agent's user, without access codes", async () => {
    contacts = [{ id: "client0001", firstName: "Sam", lastName: "Lee" }, { id: "client0002", firstName: "Samuel", lastName: "Lee" }];
    await run("sam lee");
    await saveShowingNote(enqueued.at(-1)!.payload!); // job retried
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ contactId: "client0001", userId: "agentuser1" });
    expect(notes[0]!.body).toContain("1 A St (MLS N123)");
    expect(notes[0]!.body).not.toMatch(/4821|9911/);
  });

  it("asks once instead of guessing, then remembers Ray's answer", async () => {
    contacts = [{ id: "client0001", firstName: "Sam", lastName: "Lee" }, { id: "client0002", firstName: "Sam", lastName: "Lee" }];
    const rows = await run("Sam Lee");
    await run("Sam Lee", "k2");
    expect(notes).toHaveLength(0);
    expect(sent.filter((s) => /2 clients are named/.test(String(s.message)))).toHaveLength(1);

    const ctx = { chatKey: CHAT, turnStartedAt: new Date(), proposedActionIds: [] };
    expect(showingToolDefinitions().map((t) => t.name)).toEqual(expect.arrayContaining(["find_client", "save_client_note"]));
    const saved = await executeShowingTool("save_client_note", ctx, { contact_id: "client0002", showings_for: "Sam Lee" });
    expect(saved.result).toBe("Saved on Sam Lee's HighLevel record.");
    await queueShowingNote(rows, "k3", CHAT);
    await saveShowingNote(enqueued.at(-1)!.payload!);
    expect(notes.map((n) => n.contactId)).toEqual(["client0002", "client0002"]);
  });

  it("never matches on a last name alone, and refuses access codes in a note", async () => {
    contacts = [{ id: "client0001", lastName: "Lee" }];
    await run("Lee");
    expect(notes).toHaveLength(0);
    const ctx = { chatKey: CHAT, turnStartedAt: new Date(), proposedActionIds: [] };
    expect((await executeShowingTool("save_client_note", ctx, { contact_id: "client0001", text: "Lockbox is 4821" })).result).toMatch(/Not saved/);
    expect(notes).toHaveLength(0);
  });

  it("says once when the token lacks permission", async () => {
    failWith = { match: /contacts/, status: 401 };
    await run("Sam Lee");
    await run("Sam Lee", "k2");
    expect(sent.filter((s) => /token needs/.test(String(s.message)))).toHaveLength(1);
  });
});
