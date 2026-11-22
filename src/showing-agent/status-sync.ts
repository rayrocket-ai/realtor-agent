import { addressMatches } from "../feedback/engine.js";
import type { MyShowing, ShowingStatus } from "../channels/brokerbay/client.js";
import type { ShowingRequest } from "../db/schema.js";

export interface StatusChange {
  row: ShowingRequest;
  status: ShowingStatus;
  brokerbayRef: string | null;
  accessInstructions: string | null;
}

const MATCH_WINDOW_MS = 30 * 60 * 1000;

/** Pure: compare our tracked requests with BrokerBay's list and return what changed. */
export function findStatusChanges(tracked: ShowingRequest[], mine: MyShowing[]): StatusChange[] {
  const out: StatusChange[] = [];
  for (const row of tracked) {
    const match =
      (row.brokerbayRef ? mine.find((m) => m.brokerbayRef === row.brokerbayRef) : undefined) ??
      mine.find(
        (m) =>
          Math.abs(m.startsAt.getTime() - row.startsAt.getTime()) <= MATCH_WINDOW_MS &&
          ((row.listingRef && m.listingRef === row.listingRef) || addressMatches(m.address, row.propertyAddress)),
      );
    if (!match) continue;
    const newAccess = match.accessInstructions && match.accessInstructions !== row.instructions ? match.accessInstructions : null;
    if (match.status !== row.status || newAccess) {
      out.push({ row, status: match.status, brokerbayRef: match.brokerbayRef, accessInstructions: newAccess });
    }
  }
  return out;
}
