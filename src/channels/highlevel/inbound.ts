/**
 * Ray's WhatsApp messages through HighLevel. The workflow webhook is only a
 * nudge that names a contact: the message, its sender and its time are read
 * back from HighLevel, so a forged or repeated webhook can't make the bot act.
 */
import { config } from "../../config.js";
import { sendToOperator, rememberWhatsappChat } from "../../operator/channel.js";
import { handleOperatorInbound } from "../../operator/inbound.js";
import { digitsOnly, highLevelAddress, isAllowedWhatsappNumber, rememberWhatsappInbound, sameNumber } from "../../operator/whatsapp.js";
import { claimOnce, releaseClaim } from "../../showing-agent/store.js";
import { getContact, recentMessages, type HighLevelMessage } from "./client.js";

const MAX_AGE_MS = 30 * 60 * 1000;

/** WhatsApp messages from the last 30 minutes that were sent to this agent's number, oldest first. */
export function freshWhatsappMessages(messages: HighLevelMessage[], now = Date.now()): HighLevelMessage[] {
  const mine = config().HIGHLEVEL_WHATSAPP_NUMBER;
  return messages
    .filter((m) => m.messageType === "TYPE_WHATSAPP" && m.direction === "inbound")
    .filter((m) => now - Date.parse(m.dateAdded) <= MAX_AGE_MS)
    .filter((m) => !mine || !m.to || sameNumber(m.to, mine)) // another agent's number: not ours
    .sort((a, b) => Date.parse(a.dateAdded) - Date.parse(b.dateAdded));
}

/** Handle everything new from this contact. Returns how many messages were taken. */
export async function handleHighLevelContact(contactId: string): Promise<number> {
  const fresh = freshWhatsappMessages(await recentMessages(contactId));
  if (!fresh.length) return 0;

  let contactPhone: string | null | undefined;
  let taken = 0;
  for (const m of fresh) {
    let phone = m.from ?? null;
    if (!phone) {
      if (contactPhone === undefined) contactPhone = (await getContact(contactId)).phone;
      phone = contactPhone;
    }
    if (!isAllowedWhatsappNumber(phone)) continue; // clients stay with HighLevel; this bot answers only Ray

    // Exactly once: a repeated "yes" must never confirm a later proposal.
    const claim = `hl_msg:${m.id}`;
    if (!(await claimOnce(claim))) continue;
    try {
      const address = highLevelAddress(contactId);
      const chatKey = `whatsapp:${address}`;
      await rememberWhatsappInbound(address, new Date(m.dateAdded));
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
  return taken;
}
