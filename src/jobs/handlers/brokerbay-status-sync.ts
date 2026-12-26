import crypto from "node:crypto";
import type { ShowingRequest } from "../../db/schema.js";
import { config } from "../../config.js";
import { enqueue } from "../queue.js";
import { brokerBayClient } from "../../channels/brokerbay/client.js";
import { BrokerBayNotDiscovered, BrokerBaySessionExpired } from "../../channels/brokerbay/errors.js";
import { notifyOperators } from "../../operator/channel.js";
import { expireStaleActions } from "../../showing-agent/actions.js";
import { alertSessionExpired } from "../../showing-agent/alerts.js";
import { queueShowingNote } from "../../showing-agent/crm-notes.js";
import { findStatusChanges } from "../../showing-agent/status-sync.js";
import { syncIncoming } from "../../showing-agent/listing-side.js";
import { getTour, listingsByRefs, showingRequestsByTour, trackedShowingRequests, updateShowingRequest } from "../../showing-agent/store.js";
import { renderTourSummaryHtml, renderTourSummaryText, statusLabel, escapeHtml } from "../../showings/summary.js";
import type { JobHandler } from "./index.js";

const INTERVAL_MS = 10 * 60 * 1000;
let warnedUndiscovered = false;

export async function scheduleStatusSync(delayMs = INTERVAL_MS): Promise<void> {
  await enqueue({ type: "brokerbay-status-sync", runAt: new Date(Date.now() + delayMs), dedupeKey: "brokerbay-status-sync" });
}

/**
 * Every 10 minutes: expire stale proposals, then ask BrokerBay for the status
 * of pending/confirmed showings and tell Ray about changes (accepted, denied,
 * cancelled, access instructions added). BrokerBay's notification emails, when
 * Gmail is connected, update the same rows as a second source.
 */
export const brokerbayStatusSyncHandler: JobHandler = async () => {
  try {
    await expireStaleActions();
    // Listing side: requests other agents booked on Ray's listings.
    await syncIncoming().catch((err) => {
      if (err instanceof BrokerBaySessionExpired) return alertSessionExpired(err.message);
      console.error("[status-sync] listing-side sync failed:", (err as Error).message);
    });
    const tracked = await trackedShowingRequests(new Date(Date.now() - 2 * 3_600_000));
    if (!tracked.length) return;
    const bb = await brokerBayClient();
    let mine;
    try {
      mine = await bb.listMyShowings(new Date(Date.now() - 86_400_000), new Date(Date.now() + 60 * 86_400_000));
    } catch (err) {
      if (err instanceof BrokerBayNotDiscovered) {
        if (!warnedUndiscovered) console.log("[status-sync] BrokerBay status reading isn't mapped yet (needs discovery); relying on BrokerBay emails.");
        warnedUndiscovered = true;
        return;
      }
      if (err instanceof BrokerBaySessionExpired) {
        await alertSessionExpired(err.message);
        return;
      }
      throw err;
    }
    const changes = findStatusChanges(tracked, mine);
    const tours = new Set<string>();
    const loose: string[] = [];
    const noted: ShowingRequest[] = [];
    for (const ch of changes) {
      if (ch.status !== ch.row.status) noted.push({ ...ch.row, status: ch.status }); // access details alone aren't noted
      await updateShowingRequest(ch.row.id, {
        status: ch.status,
        brokerbayRef: ch.brokerbayRef ?? ch.row.brokerbayRef,
        instructions: ch.accessInstructions ?? ch.row.instructions,
      });
      if (ch.row.tourId) tours.add(ch.row.tourId);
      else loose.push(`${ch.row.propertyAddress}: ${statusLabel(ch.status)}`);
    }
    // One note per client for everything that changed in this pass.
    const changeKey = noted.map((r) => `${r.id}:${r.status}:${r.startsAt.getTime()}`).sort().join();
    await queueShowingNote(noted, `sync:${crypto.createHash("sha256").update(changeKey).digest("hex").slice(0, 32)}`, null);
    for (const tourId of tours) {
      const tour = await getTour(tourId);
      if (!tour) continue;
      const rows = await showingRequestsByTour(tourId);
      const listings = await listingsByRefs(rows.map((r) => r.listingRef).filter((x): x is string => Boolean(x)));
      const input = { tour, rows, listings, timeZone: config().TZ };
      const changed = changes.filter((c) => c.row.tourId === tourId).map((c) => `${c.row.propertyAddress}: ${statusLabel(c.status)}`);
      await notifyOperators({
        text: `BrokerBay update\n${changed.join("\n")}\n\n${renderTourSummaryText(input)}`,
        html: `<b>BrokerBay update</b>\n${changed.map(escapeHtml).join("\n")}\n\n${renderTourSummaryHtml(input)}`,
      });
    }
    if (loose.length) await notifyOperators(`BrokerBay update\n${loose.join("\n")}`);
  } finally {
    await scheduleStatusSync();
  }
};
