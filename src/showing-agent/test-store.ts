/** In-memory stand-in for store.ts used by the showing-agent unit tests. */
import crypto from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { ShowingRequest } from "../db/schema.js";

export const state = {
  requests: [] as ShowingRequest[],
  messages: [] as Array<{ chatKey: string; role: "user" | "assistant"; content: unknown; text: string | null; createdAt: Date }>,
  runs: [] as Array<Record<string, unknown>>,
  reset() {
    this.requests = [];
    this.messages = [];
    this.runs = [];
  },
};

export function telegramChatKey(chatId: string): string {
  return `telegram:${chatId}`;
}

export async function appendOperatorMessage(chatKey: string, role: "user" | "assistant", content: unknown, text: string | null) {
  state.messages.push({ chatKey, role, content, text, createdAt: new Date() });
}

export async function loadOperatorHistory(chatKey: string): Promise<Anthropic.MessageParam[]> {
  return state.messages
    .filter((m) => m.chatKey === chatKey)
    .map((m) => ({ role: m.role, content: m.content as Anthropic.MessageParam["content"] }));
}

export async function operatorTranscript(chatKey: string) {
  return state.messages.filter((m) => m.chatKey === chatKey && m.text);
}

export async function upcomingShowingRequests(from: Date, to: Date) {
  return state.requests.filter((r) => r.startsAt >= from && r.startsAt <= to).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

export async function showingRequestsByIds(ids: string[]) {
  return state.requests.filter((r) => ids.includes(r.id));
}

export async function showingRequestsByBatch(batchId: string) {
  return state.requests.filter((r) => r.batchId === batchId).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

export async function createShowingRequests(values: Array<Partial<ShowingRequest>>): Promise<ShowingRequest[]> {
  const rows = values.map(
    (v) =>
      ({
        id: crypto.randomUUID(),
        chatKey: null,
        batchId: null,
        stopIndex: null,
        mlsNumber: null,
        listingRef: null,
        clientName: null,
        leadId: null,
        travelMinutesFromPrev: null,
        note: null,
        status: "planned",
        brokerbayRef: null,
        lockboxCode: null,
        instructions: null,
        gcalEventId: null,
        error: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...v,
      }) as ShowingRequest,
  );
  state.requests.push(...rows);
  return rows;
}

export async function recordAgentRun(values: Record<string, unknown>) {
  state.runs.push(values);
}

export async function updateShowingRequest(id: string, patch: Partial<ShowingRequest>) {
  const r = state.requests.find((x) => x.id === id);
  if (r) Object.assign(r, patch, { updatedAt: new Date() });
}
