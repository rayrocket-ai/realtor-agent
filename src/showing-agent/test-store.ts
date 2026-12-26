/** In-memory stand-in for store.ts used by the showing-bot unit tests. */
import crypto from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { BrokerbayListingRow, Listing, ListingShowing, PendingAction, ShowingRequest, ShowingTour } from "../db/schema.js";

export const state = {
  requests: [] as ShowingRequest[],
  tours: [] as ShowingTour[],
  listings: new Map<string, BrokerbayListingRow>(),
  actions: [] as PendingAction[],
  appState: new Map<string, unknown>(),
  messages: [] as Array<{ chatKey: string; role: "user" | "assistant"; content: unknown; text: string | null; createdAt: Date }>,
  runs: [] as Array<Record<string, unknown>>,
  myListings: [] as Listing[],
  listingShowings: [] as ListingShowing[],
  reset() {
    this.myListings = [];
    this.listingShowings = [];
    this.requests = [];
    this.tours = [];
    this.listings = new Map();
    this.actions = [];
    this.appState = new Map();
    this.messages = [];
    this.runs = [];
  },
};

const now = () => new Date();
const byStart = (a: ShowingRequest, b: ShowingRequest) => a.startsAt.getTime() - b.startsAt.getTime();

export function telegramChatKey(chatId: string): string {
  return `telegram:${chatId}`;
}

export function trimToCleanBoundary(msgs: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  return msgs;
}

export async function appendOperatorMessage(chatKey: string, role: "user" | "assistant", content: unknown, text: string | null) {
  state.messages.push({ chatKey, role, content, text, createdAt: now() });
}

export async function loadOperatorHistory(chatKey: string): Promise<Anthropic.MessageParam[]> {
  return state.messages.filter((m) => m.chatKey === chatKey).map((m) => ({ role: m.role, content: m.content as Anthropic.MessageParam["content"] }));
}

export async function operatorTranscript(chatKey: string) {
  return state.messages.filter((m) => m.chatKey === chatKey && m.text);
}

export async function recordAgentRun(values: Record<string, unknown>) {
  state.runs.push(values);
}

// requests
export async function upcomingShowingRequests(from: Date, to: Date) {
  return state.requests.filter((r) => r.startsAt >= from && r.startsAt <= to).sort(byStart);
}
export async function showingRequestsByIds(ids: string[]) {
  return state.requests.filter((r) => ids.includes(r.id));
}
export async function showingRequestsByBatch(batchId: string) {
  return state.requests.filter((r) => r.batchId === batchId).sort(byStart);
}
export async function showingRequestsByTour(tourId: string) {
  return state.requests.filter((r) => r.tourId === tourId).sort(byStart);
}
export async function trackedShowingRequests(from: Date) {
  return state.requests.filter((r) => (r.status === "requested" || r.status === "confirmed") && r.startsAt >= from).sort(byStart);
}
export async function createShowingRequests(values: Array<Partial<ShowingRequest>>): Promise<ShowingRequest[]> {
  const rows = values.map(
    (v) =>
      ({
        id: crypto.randomUUID(),
        chatKey: null,
        batchId: null,
        tourId: null,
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
        createdAt: now(),
        updatedAt: now(),
        ...v,
      }) as ShowingRequest,
  );
  state.requests.push(...rows);
  return rows;
}
export async function updateShowingRequest(id: string, patch: Partial<ShowingRequest>) {
  const r = state.requests.find((x) => x.id === id);
  if (r) Object.assign(r, patch, { updatedAt: now() });
}

// tours
export async function createTour(values: Partial<ShowingTour>): Promise<ShowingTour> {
  const t = {
    id: crypto.randomUUID(),
    chatKey: null,
    clientName: null,
    tourDate: "",
    origin: null,
    windowStart: now(),
    windowEnd: null,
    status: "planned",
    brokerbayTourRef: null,
    totalDriveMinutes: null,
    createdAt: now(),
    updatedAt: now(),
    ...values,
  } as ShowingTour;
  state.tours.push(t);
  return t;
}
export async function getTour(id: string) {
  return state.tours.find((t) => t.id === id) ?? null;
}
export async function updateTour(id: string, patch: Partial<ShowingTour>) {
  const t = state.tours.find((x) => x.id === id);
  if (t) Object.assign(t, patch, { updatedAt: now() });
}
export async function recentTours() {
  return [...state.tours].reverse();
}

// listings
export async function upsertListing(row: Partial<BrokerbayListingRow> & { ref: string; address: string }) {
  state.listings.set(row.ref, { ...(state.listings.get(row.ref) ?? {}), raw: {}, fetchedAt: now(), ...row } as BrokerbayListingRow);
}
export async function listingsByRefs(refs: string[]) {
  return new Map(refs.filter((r) => state.listings.has(r)).map((r) => [r, state.listings.get(r)!]));
}

// actions
export async function createAction(values: Partial<PendingAction> & { chatKey: string; kind: string; summary: string; expiresAt: Date }) {
  const a = {
    id: crypto.randomUUID(),
    payload: {},
    summaryHtml: null,
    status: "proposed",
    promptMessageRef: null,
    proposedAt: now(),
    decidedAt: null,
    decidedVia: null,
    decidedBy: null,
    executedAt: null,
    result: null,
    error: null,
    createdAt: now(),
    updatedAt: now(),
    ...values,
  } as PendingAction;
  state.actions.push(a);
  return a;
}
export async function getAction(id: string) {
  return state.actions.find((a) => a.id === id) ?? null;
}
export async function transitionAction(id: string, from: string[], patch: Partial<PendingAction>) {
  const a = state.actions.find((x) => x.id === id);
  if (!a || !from.includes(a.status)) return null;
  Object.assign(a, patch, { updatedAt: now() });
  return a;
}
export async function updateAction(id: string, patch: Partial<PendingAction>) {
  const a = state.actions.find((x) => x.id === id);
  if (a) Object.assign(a, patch, { updatedAt: now() });
}
export async function openActions(chatKey?: string) {
  return state.actions.filter((a) => (a.status === "proposed" || a.status === "confirmed") && (!chatKey || a.chatKey === chatKey)).reverse();
}
export async function recentActions() {
  return [...state.actions].reverse();
}

// app state
export async function getAppState<T>(key: string): Promise<T | null> {
  return (state.appState.get(key) as T | undefined) ?? null;
}
export async function setAppState(key: string, value: unknown) {
  state.appState.set(key, value);
}

export async function claimOnce(key: string): Promise<boolean> {
  if (state.appState.has(key)) return false;
  state.appState.set(key, now().toISOString());
  return true;
}
export async function releaseClaim(key: string) {
  state.appState.delete(key);
}

// Ray's listings
export async function activeListings() {
  return state.myListings.filter((l) => l.status === "active");
}
export async function getListingById(id: string) {
  return state.myListings.find((l) => l.id === id) ?? null;
}
export async function createListing(values: Partial<Listing> & { propertyAddress: string }): Promise<Listing> {
  const l = { id: crypto.randomUUID(), mlsNumber: null, status: "active", brokerbayRef: null, showingSettings: null, settingsFetchedAt: null, createdAt: now(), ...values } as Listing;
  state.myListings.push(l);
  return l;
}
export async function updateListing(id: string, patch: Partial<Listing>) {
  const l = state.myListings.find((x) => x.id === id);
  if (l) Object.assign(l, patch);
}
export async function listingShowingsBetween(from: Date, to: Date) {
  return state.listingShowings.filter((r) => r.startsAt && r.startsAt >= from && r.startsAt <= to).sort((a, b) => a.startsAt!.getTime() - b.startsAt!.getTime());
}
export async function getListingShowing(id: string) {
  return state.listingShowings.find((r) => r.id === id) ?? null;
}
export async function listingShowingByRef(ref: string) {
  return state.listingShowings.find((r) => r.brokerbayRef === ref) ?? null;
}
export async function listingShowingsForListing(listingId: string, from: Date, to: Date) {
  return state.listingShowings.filter((r) => r.listingId === listingId && r.startsAt && r.startsAt >= from && r.startsAt <= to);
}
export async function insertListingShowing(values: Partial<ListingShowing> & { listingId: string }): Promise<ListingShowing> {
  const r = {
    id: crypto.randomUUID(),
    agentName: null,
    agentEmail: null,
    agentPhone: null,
    agentLeadId: null,
    agentBrokerage: null,
    brokerbayRef: null,
    durationMin: null,
    note: null,
    notifiedAt: null,
    startsAt: null,
    status: "requested",
    buyerInterest: null,
    feedbackNotes: null,
    cadenceStage: 0,
    nextFollowupAt: null,
    followupStatus: "active",
    createdAt: now(),
    updatedAt: now(),
    ...values,
  } as ListingShowing;
  state.listingShowings.push(r);
  return r;
}
export async function updateListingShowing(id: string, patch: Partial<ListingShowing>) {
  const r = state.listingShowings.find((x) => x.id === id);
  if (r) Object.assign(r, patch, { updatedAt: now() });
}
