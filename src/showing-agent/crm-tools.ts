import { addContactNote, getContact, isHighLevelId, searchContacts } from "../channels/highlevel/client.js";
import { rememberClient, renderShowingNote } from "./crm-notes.js";
import { upcomingShowingRequests } from "./store.js";
import type { OperatorTool } from "./tools.js";

const DAY = 86_400_000;

/** Offered only when HighLevel is configured. */
export const crmTools: OperatorTool[] = [
  {
    definition: {
      name: "find_client",
      description: "Look up a client in HighLevel by full name, phone or email. Returns ids and the last 4 digits of each phone so Ray can tell them apart.",
      input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
    handler: async (_ctx, input) => {
      const query = String(input.query ?? "").trim();
      if (query.length < 2) return "Give a name, phone or email.";
      const found = await searchContacts(query, 10);
      if (!found.length) return "No client matches that in HighLevel.";
      return found.map((c) => `- ${c.name || "(no name)"}${c.phone ? `, phone ending ${c.phone.slice(-4)}` : ""} (contact_id ${c.id})`).join("\n");
    },
  },
  {
    definition: {
      name: "save_client_note",
      description:
        "Save a note on a HighLevel client. Use when Ray asks to note something about a client, or answers which client a set of showings belongs to (then pass showings_for with the client name exactly as used on the showings). Never include lockbox, alarm or access codes.",
      input_schema: {
        type: "object",
        properties: {
          contact_id: { type: "string", description: "From find_client" },
          text: { type: "string", description: "What Ray wants noted" },
          showings_for: { type: "string", description: "Client name on the showings to add to this note" },
        },
        required: ["contact_id"],
      },
    },
    handler: async (_ctx, input) => {
      if (!isHighLevelId(input.contact_id)) return "That isn't a contact id. Use find_client first.";
      const text = String(input.text ?? "").trim();
      if (/\b(lock ?box|alarm|access|door|gate|entry)\b[^.\n]{0,30}\d{3,}/i.test(text)) return "Not saved: access codes don't go in client notes. Leave the code out.";
      const name = String(input.showings_for ?? "").trim().toLowerCase();
      const rows = name
        ? (await upcomingShowingRequests(new Date(Date.now() - 2 * DAY), new Date(Date.now() + 60 * DAY))).filter((r) => r.status !== "planned" && r.clientName?.trim().toLowerCase() === name)
        : [];
      if (name && !rows.length) return "Not saved: there are no booked showings under that client name.";
      if (!text && !rows.length) return "Nothing to save.";
      const contact = await getContact(input.contact_id);
      await addContactNote(contact.id, [text, rows.length ? renderShowingNote(rows) : "Saved by the Showings Agent"].filter(Boolean).join("\n\n"));
      if (rows.length) await rememberClient(rows, contact.id);
      return `Saved on ${contact.name || "that client"}'s HighLevel record.`;
    },
  },
];
