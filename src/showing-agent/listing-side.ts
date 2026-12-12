/**
 * Ray's own listings in BrokerBay: requests other agents book on them, kept in
 * listing_showings (shared with the feedback engine). Two sources feed it:
 * BrokerBay's own data (seller-side showings screen) and BrokerBay's emails.
 * New requests reach Ray as a card; approving or denying is a confirm-gated
 * action like every other outward step.
 */
import { config } from "../config.js";
import { brokerBayClient, listingWritesAvailable, requireOp, type IncomingShowing } from "../channels/brokerbay/client.js";
import { BrokerBayNotDiscovered } from "../channels/brokerbay/errors.js";
import { addressMatches } from "../feedback/engine.js";
import { escapeHtml, statusLabel } from "../showings/summary.js";
import { notifyOperators, primaryOperatorChatKey } from "../operator/channel.js";
import type { Listing, ListingShowing } from "../db/schema.js";
import { proposeAction } from "./actions.js";
import {
  activeListings,
  createListing,
  getListingById,
  getListingShowing,
  insertListingShowing,
  listingShowingByRef,
  listingShowingsForListing,
  updateListingShowing,
} from "./store.js";

const SAME_SHOWING_MS = 15 * 60_000;

function fmt(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}

export function sellerShowingsLink(): string {
  return `${config().BROKERBAY_URL.replace(/\/$/, "")}/#/my_business/showings/seller`;
}

export function renderIncomingCard(r: ListingShowing, listing: Listing, canAct: boolean): { text: string; html: string } {
  const when = r.startsAt ? `${fmt(r.startsAt)}${r.durationMin ? ` · ${r.durationMin} min` : ""}` : "time not given";
  const agent = [r.agentName, r.agentBrokerage, r.agentPhone, r.agentEmail].filter(Boolean).join(" · ") || "agent not given";
  const tail = canAct ? "" : `\nApprove or deny it in BrokerBay: ${sellerShowingsLink()}`;
  const lines = [`📥 Showing request on ${listing.propertyAddress}`, when, `Agent: ${agent}`, `Status: ${statusLabel(r.status)}`];
  return {
    text: lines.join("\n") + tail,
    html: [`📥 <b>Showing request on ${escapeHtml(listing.propertyAddress)}</b>`, escapeHtml(when), `Agent: ${escapeHtml(agent)}`, `Status: ${statusLabel(r.status)}`].join("\n") + escapeHtml(tail),
  };
}

/** Tell Ray about a new request once. Adds Approve/Deny when BrokerBay writes are available. */
export async function notifyIncoming(rowId: string): Promise<void> {
  const row = await getListingShowing(rowId);
  if (!row || row.notifiedAt) return;
  const listing = await getListingById(row.listingId);
  if (!listing) return;
  const bb = await brokerBayClient();
  const canAct = Boolean(row.status === "requested" && row.brokerbayRef && listingWritesAvailable(bb));
  const card = renderIncomingCard(row, listing, canAct);
  await updateListingShowing(row.id, { notifiedAt: new Date() });
  const chatKey = await primaryOperatorChatKey();
  if (canAct && chatKey) {
    const action = await proposeAction({
      chatKey,
      kind: "respond_showing",
      payload: { listingShowingId: row.id, decision: "approve" },
      summary: `${card.text}\n\nApprove this showing?`,
      summaryHtml: `${card.html}\n\n<b>Approve this showing?</b>`,
    });
    const { sendProposalCard } = await import("../jobs/handlers/showing-agent.js");
    await sendProposalCard(chatKey, action.id);
    return;
  }
  await notifyOperators({ text: card.text, html: card.html });
}

async function findOrCreateListing(s: IncomingShowing, listings: Listing[]): Promise<Listing> {
  const found =
    listings.find((l) => s.listingRef && l.brokerbayRef === s.listingRef) ??
    listings.find((l) => s.mlsNumber && l.mlsNumber === s.mlsNumber) ??
    listings.find((l) => addressMatches(l.propertyAddress, s.address));
  if (found) {
    if (s.listingRef && !found.brokerbayRef) {
      const { updateListing } = await import("./store.js");
      await updateListing(found.id, { brokerbayRef: s.listingRef });
    }
    return found;
  }
  const created = await createListing({ propertyAddress: s.address, mlsNumber: s.mlsNumber, brokerbayRef: s.listingRef, status: "active" });
  listings.push(created);
  return created;
}

/** Match an incoming showing to a row we already have (by BrokerBay ref, else same listing within 15 min). */
async function existingRow(s: IncomingShowing, listing: Listing): Promise<ListingShowing | null> {
  if (s.brokerbayRef) {
    const byRef = await listingShowingByRef(s.brokerbayRef);
    if (byRef) return byRef;
  }
  const near = await listingShowingsForListing(listing.id, new Date(s.startsAt.getTime() - SAME_SHOWING_MS), new Date(s.startsAt.getTime() + SAME_SHOWING_MS));
  return near.find((r) => !r.brokerbayRef || r.brokerbayRef === s.brokerbayRef) ?? null;
}

export interface IncomingSyncResult {
  created: number;
  changed: Array<{ row: ListingShowing; listing: Listing; from: string; to: string }>;
}

/** Pull requests on Ray's listings from BrokerBay, store them, tell Ray what's new or changed. Null = not readable yet. */
export async function syncIncoming(): Promise<IncomingSyncResult | null> {
  const bb = await brokerBayClient();
  let incoming: IncomingShowing[];
  try {
    const list = await requireOp(bb, "listIncomingShowings");
    incoming = await list(new Date(Date.now() - 86_400_000), new Date(Date.now() + 45 * 86_400_000));
  } catch (err) {
    if (err instanceof BrokerBayNotDiscovered) return null;
    throw err;
  }
  const listings = await activeListings();
  const result: IncomingSyncResult = { created: 0, changed: [] };
  for (const s of incoming) {
    const listing = await findOrCreateListing(s, listings);
    const row = await existingRow(s, listing);
    const status = s.status ?? "requested";
    if (!row) {
      const created = await insertListingShowing({
        listingId: listing.id,
        brokerbayRef: s.brokerbayRef,
        startsAt: s.startsAt,
        durationMin: s.durationMin,
        status,
        agentName: s.agentName,
        agentBrokerage: s.agentBrokerage,
        agentPhone: s.agentPhone,
        agentEmail: s.agentEmail,
        note: s.note,
      });
      result.created++;
      await notifyIncoming(created.id);
      continue;
    }
    const patch: Partial<ListingShowing> = {};
    if (!row.brokerbayRef && s.brokerbayRef) patch.brokerbayRef = s.brokerbayRef;
    if (row.status !== status) patch.status = status;
    if (!row.agentBrokerage && s.agentBrokerage) patch.agentBrokerage = s.agentBrokerage;
    if (Object.keys(patch).length) await updateListingShowing(row.id, patch);
    if (patch.status) result.changed.push({ row: { ...row, ...patch }, listing, from: row.status, to: status });
  }
  if (result.changed.length) {
    await notifyOperators(
      result.changed
        .map((c) => `🔔 ${c.listing.propertyAddress}: ${c.row.agentName ?? "a showing"}${c.row.startsAt ? ` ${fmt(c.row.startsAt)}` : ""} is now ${statusLabel(c.to)}`)
        .join("\n"),
    );
  }
  return result;
}
