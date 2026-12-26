/**
 * Ray's WhatsApp and text messages through HighLevel. The workflow webhook is only a
 * nudge that names a contact: the message, its sender and its time are read
 * back from HighLevel, so a forged or repeated webhook can't make the bot act.
 */
import { config } from "../../config.js";
import { sendToOperator, rememberWhatsappChat } from "../../operator/channel.js";
import { handleOperatorInbound } from "../../operator/inbound.js";
import { digitsOnly, highLevelAddress, isAllowedWhatsappNumber, rememberHighLevelInbound, sameNumber } from "../../operator/whatsapp.js";
import { claimOnce, releaseClaim } from "../../showing-agent/store.js";
import { getContact, recentMessages, type HighLevelMessage } from "./client.js";
import { forwardToPaperworkAgent } from "./paperwork.js";

const MAX_AGE_MS = 30 * 60 * 1000;

function isForPaperwork(m: HighLevelMessage): boolean {
  const number = config().PAPERWORK_WHATSAPP_NUMBER;
  // WhatsApp only: a text message's sender can be faked, and this agent sends offers.
  return Boolean(m.messageType === "TYPE_WHATSAPP" && number && m.to && sameNumber(m.to, number));
}

/** Text messages count only when they clearly went to the showings agent's own number. */
function isTextToShowings(m: HighLevelMessage, mine: string): boolean {
  return Boolean(m.messageType === "TYPE_SMS" && mine && m.to && m.from && sameNumber(m.to, mine));
}

/** WhatsApp and text messages from the last 30 minutes that were sent to one of the agents' numbers, oldest first. */
export function freshMessages(messages: HighLevelMessage[], now = Date.now()): HighLevelMessage[] {
  const mine = config().HIGHLEVEL_WHATSAPP_NUMBER;
  return messages
    .filter((m) => m.direction === "inbound" && (m.messageType === "TYPE_WHATSAPP" || isTextToShowings(m, mine)))
    .filter((m) => now - Date.parse(m.dateAdded) <= MAX_AGE_MS)
    .filter((m) => isForPaperwork(m) || !mine || !m.to || sameNumber(m.to, mine)) // any other number: not ours
    .sort((a, b) => Date.parse(a.dateAdded) - Date.parse(b.dateAdded));
}

/** Handle everything new from this contact. Returns how many messages were taken. */
export async function handleHighLevelContact(contactId: string): Promise<number> {
  const fresh = freshMessages(await recentMessages(contactId));
  if (!fresh.length) return 0;

  let contactPhone: string | null | undefined;
  let taken = 0;
  const paperwork: HighLevelMessage[] = [];
  for (const m of fresh) {
    let phone = m.from ?? null;
    if (!phone) {
      if (contactPhone === undefined) contactPhone = (await getContact(contactId)).phone;
      phone = contactPhone;
    }
    if (!isAllowedWhatsappNumber(phone)) continue; // clients stay with HighLevel; this bot answers only Ray

    if (isForPaperwork(m)) {
      paperwork.push(m);
      continue;
    }

    // Exactly once: a repeated "yes" must never confirm a later proposal.
    const claim = `hl_msg:${m.id}`;
    if (!(await claimOnce(claim))) continue;
    try {
      const address = highLevelAddress(contactId);
      const chatKey = `whatsapp:${address}`;
      await rememberHighLevelInbound(address, new Date(m.dateAdded), m.messageType === "TYPE_SMS" ? "SMS" : "WhatsApp");
      await rememberWhatsappChat(chatKey);
      const text = (m.body ?? "").trim();
      if (text) {
        await handleOperatorInbound({ chatKey, userId: `wa:${digitsOnly(phone!)}`, name: config().REALTOR_NAME, kind: "text", text, messageRef: m.id });
      } else {
        await sendToOperator(chatKey, "I can only read typed messages here. Please send that as text.");
      }
      taken++;
    } catch (err) {
      await releaseClaim(claim).catch(() => {});
      throw err;
    }
  }
  if (paperwork.length) taken += await forwardToPaperworkAgent(contactId, paperwork);
  return taken;
}
