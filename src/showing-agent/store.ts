import type Anthropic from "@anthropic-ai/sdk";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db, schema } from "../db/client.js";
import type { ShowingRequest } from "../db/schema.js";

const HISTORY_LIMIT = 60;

/** Chat keys: telegram:<chat id> | dashboard | cli */
export function telegramChatKey(chatId: string): string {
  return `telegram:${chatId}`;
}

export async function appendOperatorMessage(
  chatKey: string,
  role: "user" | "assistant",
  content: Anthropic.MessageParam["content"],
  text: string | null,
): Promise<void> {
  await db().insert(schema.operatorMessages).values({ chatKey, role, content, text });
}

/**
 * Load recent history as Claude messages. Trims to a clean boundary so the
 * first message is a plain user turn and every tool_use has its tool_result.
 */
export async function loadOperatorHistory(chatKey: string): Promise<Anthropic.MessageParam[]> {
  const rows = await db().query.operatorMessages.findMany({
    where: eq(schema.operatorMessages.chatKey, chatKey),
    orderBy: desc(schema.operatorMessages.createdAt),
    limit: HISTORY_LIMIT,
  });
  const msgs = rows
    .reverse()
    .map((r) => ({ role: r.role as "user" | "assistant", content: r.content as Anthropic.MessageParam["content"] }));
  return trimToCleanBoundary(msgs);
}

function isToolResultTurn(m: Anthropic.MessageParam): boolean {
  return Array.isArray(m.content) && m.content.some((b) => (b as { type?: string }).type === "tool_result");
}

export function trimToCleanBoundary(msgs: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  let start = 0;
  while (start < msgs.length && (msgs[start]!.role !== "user" || isToolResultTurn(msgs[start]!))) start++;
  return msgs.slice(start);
}

/** Human-readable transcript rows for the dashboard. */
export async function operatorTranscript(chatKey: string, limit = 40) {
  const rows = await db().query.operatorMessages.findMany({
    where: eq(schema.operatorMessages.chatKey, chatKey),
    orderBy: desc(schema.operatorMessages.createdAt),
    limit,
  });
  return rows.reverse().filter((r) => r.text);
}

export async function upcomingShowingRequests(from: Date, to: Date): Promise<ShowingRequest[]> {
  return db().query.showingRequests.findMany({
    where: and(gte(schema.showingRequests.startsAt, from), lte(schema.showingRequests.startsAt, to)),
    orderBy: asc(schema.showingRequests.startsAt),
  });
}

export async function showingRequestsByIds(ids: string[]): Promise<ShowingRequest[]> {
  if (!ids.length) return [];
  return db().query.showingRequests.findMany({
    where: inArray(schema.showingRequests.id, ids),
    orderBy: asc(schema.showingRequests.startsAt),
  });
}

export async function showingRequestsByBatch(batchId: string): Promise<ShowingRequest[]> {
  return db().query.showingRequests.findMany({
    where: eq(schema.showingRequests.batchId, batchId),
    orderBy: asc(schema.showingRequests.startsAt),
  });
}

export async function createShowingRequests(
  values: Array<typeof schema.showingRequests.$inferInsert>,
): Promise<ShowingRequest[]> {
  if (!values.length) return [];
  return db().insert(schema.showingRequests).values(values).returning();
}

export async function recordAgentRun(values: typeof schema.agentRuns.$inferInsert): Promise<void> {
  await db().insert(schema.agentRuns).values(values);
}

export async function updateShowingRequest(
  id: string,
  patch: Partial<typeof schema.showingRequests.$inferInsert>,
): Promise<void> {
  await db()
    .update(schema.showingRequests)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(schema.showingRequests.id, id));
}
