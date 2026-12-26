/**
 * Showing notes on the client's HighLevel record. A note is saved without
 * asking only when exactly one client has that full name; otherwise Ray is
 * asked once which client it is. Access details never go in a note.
 */
import { config } from "../config.js";
import { addContactNote, HighLevelError, searchContacts, type HighLevelContact } from "../channels/highlevel/client.js";
import { enqueue } from "../jobs/queue.js";
import { sendToOperator, notifyOperators } from "../operator/channel.js";
import type { PendingAction, ShowingRequest } from "../db/schema.js";
import { statusLabel } from "../showings/summary.js";
import { claimOnce, getAppState, releaseClaim, setAppState, showingRequestsByIds, showingRequestsByTour } from "./store.js";

const normalize = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function exactMatches(name: string, contacts: HighLevelContact[]): HighLevelContact[] {
  const want = normalize(name);
  return want.includes(" ") ? contacts.filter((c) => normalize(c.name) === want) : []; // one word is never enough
}

/** Built only from safe fields: no lockbox codes or access instructions. */
export function renderShowingNote(rows: ShowingRequest[]): string {
  const when = (d: Date) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
  return [
    "Showings",
    ...rows.map((r) => `- ${when(r.startsAt)}: ${r.propertyAddress}${r.mlsNumber ? ` (MLS ${r.mlsNumber})` : ""}, ${statusLabel(r.status)}`),
    "",
    "Saved by the Showings Agent",
  ].join("\n");
}

const tourKey = (r: ShowingRequest) => `hl_client:${r.tourId ?? r.id}`;

/** Later updates on these showings go to the same client without asking again. */
export async function rememberClient(rows: ShowingRequest[], contactId: string): Promise<void> {
  for (const key of new Set(rows.map(tourKey))) await setAppState(key, contactId);
}

/** Queue a note; never lets a CRM problem affect the booking itself. */
export async function queueShowingNote(rows: ShowingRequest[], key: string, chatKey: string | null): Promise<void> {
  if (!config().highLevelEnabled) return;
  const ids = rows.filter((r) => r.clientName?.trim() && r.status !== "planned").map((r) => r.id);
  if (!ids.length) return;
  await enqueue({ type: "highlevel-note", payload: { requestIds: ids, key, chatKey }, dedupeKey: `highlevel-note:${key}` }).catch((err) =>
    console.error("[crm-notes] could not queue the note:", (err as Error).message),
  );
}

export async function queueNoteForAction(action: PendingAction): Promise<void> {
  if (!config().highLevelEnabled) return;
  const rows =
    action.kind === "book_tour"
      ? await showingRequestsByTour(String(action.payload.tourId))
      : action.kind === "cancel_showing" || action.kind === "reschedule_showing"
        ? await showingRequestsByIds([String(action.payload.requestId)])
        : [];
  // A retried booking has a new outcome, so its statuses are part of the key.
  await queueShowingNote(rows, `${action.id}:${rows.map((r) => r.status[0]).join("")}`, action.chatKey);
}

async function tell(chatKey: string | null, text: string): Promise<void> {
  if (chatKey) await sendToOperator(chatKey, text);
  else await notifyOperators(text);
}

export async function saveShowingNote(payload: Record<string, unknown>): Promise<void> {
  const rows = await showingRequestsByIds((payload.requestIds as string[] | undefined) ?? []);
  const chatKey = payload.chatKey ? String(payload.chatKey) : null;
  const byClient = new Map<string, ShowingRequest[]>();
  for (const r of rows) {
    const name = r.clientName?.trim();
    if (!name) continue;
    const k = `${tourKey(r)}|${name}`;
    byClient.set(k, [...(byClient.get(k) ?? []), r]);
  }
  for (const [k, group] of byClient) {
    const claim = `hl_note:${payload.key}:${k}`;
    if (!(await claimOnce(claim))) continue;
    const name = group[0]!.clientName!.trim();
    try {
      let contactId = await getAppState<string>(tourKey(group[0]!));
      if (!contactId) {
        const matches = exactMatches(name, await searchContacts(name));
        if (matches.length !== 1) {
          if (await claimOnce(`hl_ask:${tourKey(group[0]!)}`)) {
            await tell(chatKey, `No HighLevel note saved yet: ${matches.length ? `${matches.length} clients are named "${name}"` : `I couldn't match "${name}" to one client`}. Send me the client's full name or phone number and I'll save it.`);
          }
          continue;
        }
        contactId = matches[0]!.id;
        await rememberClient(group, contactId);
      }
      await addContactNote(contactId, renderShowingNote(group));
    } catch (err) {
      if (err instanceof HighLevelError && err.missingPermission) {
        if (await claimOnce("hl_permission_alert")) {
          await tell(chatKey, "Showing notes aren't being saved: the HighLevel token needs view and edit access to contacts (Settings > Private Integrations). Your showings are not affected.");
        }
        await releaseClaim(claim);
        continue;
      }
      await releaseClaim(claim).catch(() => {});
      throw err;
    }
  }
}
