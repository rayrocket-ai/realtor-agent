/** Read-only go-live check for the HighLevel connection. Sends nothing and changes nothing. */
import { config } from "../../config.js";
import { isAllowedWhatsappNumber, sameNumber } from "../../operator/whatsapp.js";
import { getUserName, HighLevelError, latestContacts, recentMessages, searchContacts, type HighLevelMessage } from "./client.js";

export interface CheckLine {
  ok: boolean;
  text: string;
}

export async function checkHighLevel(): Promise<CheckLine[]> {
  const c = config();
  const out: CheckLine[] = [];
  const add = (ok: boolean, text: string) => void out.push({ ok, text });
  const attempt = async <T>(what: string, permission: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      add(false, err instanceof HighLevelError && err.missingPermission ? `${what}: the token needs "${permission}" (HighLevel > Settings > Private Integrations)` : `${what}: ${(err as Error).message.slice(0, 200)}`);
      return null;
    }
  };

  if (!c.highLevelEnabled) {
    add(false, "HIGHLEVEL_API_TOKEN and HIGHLEVEL_LOCATION_ID are not set");
    return out;
  }
  add(Boolean(c.HIGHLEVEL_WEBHOOK_SECRET), c.HIGHLEVEL_WEBHOOK_SECRET ? "Webhook secret is set" : "HIGHLEVEL_WEBHOOK_SECRET is empty, so messages can't come in");
  add(c.allowedWhatsappNumbers.length > 0, c.allowedWhatsappNumbers.length ? "Your own number is set" : "ALLOWED_WHATSAPP_NUMBERS is empty, so the agent will answer nobody");
  add(Boolean(c.HIGHLEVEL_WHATSAPP_NUMBER), c.HIGHLEVEL_WHATSAPP_NUMBER ? "Showings agent's number is set" : "HIGHLEVEL_WHATSAPP_NUMBER is empty");
  if (c.PAPERWORK_WHATSAPP_NUMBER) {
    add(c.paperworkEnabled, c.paperworkEnabled ? "Paperwork agent is set up" : "Paperwork agent: PAPERWORK_TASK_ID or PAPERWORK_TASK_TOKEN is empty");
    if (c.HIGHLEVEL_WHATSAPP_NUMBER && sameNumber(c.PAPERWORK_WHATSAPP_NUMBER, c.HIGHLEVEL_WHATSAPP_NUMBER)) add(false, "Both agents have the same number; each needs its own");
  }

  if (await attempt("Client lookup", "View Contacts", () => searchContacts("a", 1))) add(true, "Client lookup works");
  if (c.HIGHLEVEL_AGENT_USER_ID) {
    const name = await attempt("Agent's user", "View Users", () => getUserName(c.HIGHLEVEL_AGENT_USER_ID));
    if (name !== null) add(true, `Notes will be saved as ${name || "the agent's user"}`);
  }

  const contacts = await attempt("Conversations", "View Conversations", async () => [...new Set([...(await latestContacts("TYPE_WHATSAPP")), ...(await latestContacts("TYPE_SMS"))])]);
  if (!contacts) return out;
  let mine: HighLevelMessage | undefined;
  for (const id of contacts) {
    const messages = await attempt("Messages", "View Conversation Messages", () => recentMessages(id));
    if (!messages) return out;
    // Ray texts his other business lines too, so a text counts only if it went to the agent.
    mine = messages.find(
      (m) =>
        m.direction === "inbound" &&
        isAllowedWhatsappNumber(m.from ?? null) &&
        (m.messageType === "TYPE_WHATSAPP" || (m.messageType === "TYPE_SMS" && m.to && c.HIGHLEVEL_WHATSAPP_NUMBER && sameNumber(m.to, c.HIGHLEVEL_WHATSAPP_NUMBER))),
    );
    if (mine) break;
  }
  if (!mine) add(false, "No WhatsApp or text message from your number yet: send one to the agent, then run this again");
  else if (!mine.to) add(false, "HighLevel isn't saying which number you wrote to, so the two agents can't be told apart. Send this result to Claude");
  else {
    const who = c.HIGHLEVEL_WHATSAPP_NUMBER && sameNumber(mine.to, c.HIGHLEVEL_WHATSAPP_NUMBER) ? "showings" : c.PAPERWORK_WHATSAPP_NUMBER && sameNumber(mine.to, c.PAPERWORK_WHATSAPP_NUMBER) ? "paperwork" : null;
    add(who !== null, who ? `Your last message reached the ${who} agent's number` : `Your last message went to a number ending ${mine.to.slice(-4)}, which isn't either agent's`);
  }
  return out;
}
