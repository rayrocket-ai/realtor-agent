import { handleHighLevelContact } from "../../channels/highlevel/inbound.js";
import { saveShowingNote } from "../../showing-agent/crm-notes.js";
import type { JobHandler } from "./index.js";

/** Second try for a WhatsApp nudge that failed while HighLevel was unreachable. */
export const highLevelInboundHandler: JobHandler = async (payload) => {
  await handleHighLevelContact(String(payload.contactId));
};

export const highLevelNoteHandler: JobHandler = saveShowingNote;
