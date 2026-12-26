import type Anthropic from "@anthropic-ai/sdk";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db, schema } from "../db/client.js";
import type { BrokerbayListingRow, Listing, ListingShowing, PendingAction, ShowingRequest, ShowingTour } from "../db/schema.js";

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

// ---------- tours ----------

export async function createTour(values: typeof schema.showingTours.$inferInsert): Promise<ShowingTour> {
  return (await db().insert(schema.showingTours).values(values).returning())[0]!;
}

export async function getTour(id: string): Promise<ShowingTour | null> {
  return (await db().query.showingTours.findFirst({ where: eq(schema.showingTours.id, id) })) ?? null;
}

export async function updateTour(id: string, patch: Partial<typeof schema.showingTours.$inferInsert>): Promise<void> {
  await db().update(schema.showingTours).set({ ...patch, updatedAt: new Date() }).where(eq(schema.showingTours.id, id));
}

export async function showingRequestsByTour(tourId: string): Promise<ShowingRequest[]> {
  return db().query.showingRequests.findMany({
    where: eq(schema.showingRequests.tourId, tourId),
    orderBy: asc(schema.showingRequests.startsAt),
  });
}

/** Requests BrokerBay may still change (pending or confirmed, not yet past). */
export async function trackedShowingRequests(from: Date): Promise<ShowingRequest[]> {
  return db().query.showingRequests.findMany({
    where: and(
      inArray(schema.showingRequests.status, ["requested", "confirmed"]),
      gte(schema.showingRequests.startsAt, from),
    ),
    orderBy: asc(schema.showingRequests.startsAt),
  });
}

export async function recentTours(limit = 20): Promise<ShowingTour[]> {
  return db().query.showingTours.findMany({ orderBy: desc(schema.showingTours.createdAt), limit });
}

// ---------- listing cache ----------

export async function upsertListing(row: typeof schema.brokerbayListings.$inferInsert): Promise<void> {
  const { ref: _ref, ...rest } = row;
  await db()
    .insert(schema.brokerbayListings)
    .values(row)
    .onConflictDoUpdate({ target: schema.brokerbayListings.ref, set: { ...rest, fetchedAt: new Date() } });
}

export async function listingsByRefs(refs: string[]): Promise<Map<string, BrokerbayListingRow>> {
  if (!refs.length) return new Map();
  const rows = await db().query.brokerbayListings.findMany({ where: inArray(schema.brokerbayListings.ref, refs) });
  return new Map(rows.map((r) => [r.ref, r]));
}

// ---------- pending actions ----------

export async function createAction(values: typeof schema.pendingActions.$inferInsert): Promise<PendingAction> {
  return (await db().insert(schema.pendingActions).values(values).returning())[0]!;
}

export async function getAction(id: string): Promise<PendingAction | null> {
  return (await db().query.pendingActions.findFirst({ where: eq(schema.pendingActions.id, id) })) ?? null;
}

/**
 * Atomic state change: only applies when the action is currently in one of
 * `from`. Returns the updated row, or null when someone else got there first
 * (a double tap, an expired card). This is what makes execution happen once.
 */
export async function transitionAction(
  id: string,
  from: string[],
  patch: Partial<typeof schema.pendingActions.$inferInsert>,
): Promise<PendingAction | null> {
  const rows = await db()
    .update(schema.pendingActions)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(schema.pendingActions.id, id), inArray(schema.pendingActions.status, from)))
    .returning();
  return rows[0] ?? null;
}

export async function updateAction(id: string, patch: Partial<typeof schema.pendingActions.$inferInsert>): Promise<void> {
  await db().update(schema.pendingActions).set({ ...patch, updatedAt: new Date() }).where(eq(schema.pendingActions.id, id));
}

export async function openActions(chatKey?: string): Promise<PendingAction[]> {
  return db().query.pendingActions.findMany({
    where: chatKey
      ? and(eq(schema.pendingActions.chatKey, chatKey), inArray(schema.pendingActions.status, ["proposed", "confirmed"]))
      : inArray(schema.pendingActions.status, ["proposed", "confirmed"]),
    orderBy: desc(schema.pendingActions.proposedAt),
  });
}

export async function recentActions(limit = 30): Promise<PendingAction[]> {
  return db().query.pendingActions.findMany({ orderBy: desc(schema.pendingActions.createdAt), limit });
}

// ---------- small key/value state ----------

export async function getAppState<T>(key: string): Promise<T | null> {
  const row = await db().query.appState.findFirst({ where: eq(schema.appState.key, key) });
  return (row?.value as T | undefined) ?? null;
}

export async function setAppState(key: string, value: unknown): Promise<void> {
  await db()
    .insert(schema.appState)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.appState.key, set: { value, updatedAt: new Date() } });
}

/** True for the first caller with this key, false for everyone after. */
export async function claimOnce(key: string): Promise<boolean> {
  const rows = await db()
    .insert(schema.appState)
    .values({ key, value: new Date().toISOString() })
    .onConflictDoNothing({ target: schema.appState.key })
    .returning({ key: schema.appState.key });
  return rows.length > 0;
}

/** Undo a claim whose work failed, so it can be tried again. */
export async function releaseClaim(key: string): Promise<void> {
  await db().delete(schema.appState).where(eq(schema.appState.key, key));
}

// ---------- Ray's listings (listing side) ----------

export async function activeListings(): Promise<Listing[]> {
  return db().query.listings.findMany({ where: eq(schema.listings.status, "active"), orderBy: asc(schema.listings.propertyAddress) });
}

export async function getListingById(id: string): Promise<Listing | null> {
  return (await db().query.listings.findFirst({ where: eq(schema.listings.id, id) })) ?? null;
}

export async function createListing(values: typeof schema.listings.$inferInsert): Promise<Listing> {
  return (await db().insert(schema.listings).values(values).returning())[0]!;
}

export async function updateListing(id: string, patch: Partial<typeof schema.listings.$inferInsert>): Promise<void> {
  await db().update(schema.listings).set(patch).where(eq(schema.listings.id, id));
}

export async function listingShowingsBetween(from: Date, to: Date): Promise<ListingShowing[]> {
  return db().query.listingShowings.findMany({
    where: and(gte(schema.listingShowings.startsAt, from), lte(schema.listingShowings.startsAt, to)),
    orderBy: asc(schema.listingShowings.startsAt),
  });
}

export async function getListingShowing(id: string): Promise<ListingShowing | null> {
  return (await db().query.listingShowings.findFirst({ where: eq(schema.listingShowings.id, id) })) ?? null;
}

export async function listingShowingByRef(ref: string): Promise<ListingShowing | null> {
  return (await db().query.listingShowings.findFirst({ where: eq(schema.listingShowings.brokerbayRef, ref) })) ?? null;
}

export async function listingShowingsForListing(listingId: string, from: Date, to: Date): Promise<ListingShowing[]> {
  return db().query.listingShowings.findMany({
    where: and(eq(schema.listingShowings.listingId, listingId), gte(schema.listingShowings.startsAt, from), lte(schema.listingShowings.startsAt, to)),
  });
}

export async function insertListingShowing(values: typeof schema.listingShowings.$inferInsert): Promise<ListingShowing> {
  return (await db().insert(schema.listingShowings).values(values).returning())[0]!;
}

export async function updateListingShowing(id: string, patch: Partial<typeof schema.listingShowings.$inferInsert>): Promise<void> {
  await db().update(schema.listingShowings).set({ ...patch, updatedAt: new Date() }).where(eq(schema.listingShowings.id, id));
}
