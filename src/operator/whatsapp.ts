/**
 * Ray's WhatsApp chat with the bot, through Boosend (the same WhatsApp Business
 * connection used for leads). Ray writes to the business number from his own
 * phone. WhatsApp via Boosend has no tap buttons here, so cards end with
 * "reply YES / NO", which inbound.ts handles without the model.
 *
 * WhatsApp only allows free-form messages within 24h of Ray's last message; a
 * failed send throws so notifyOperators can fall back to Telegram or email.
 */
import { config } from "../config.js";
import { sendBoosendMessage } from "../channels/boosend/client.js";
import { getAppState, setAppState } from "../showing-agent/store.js";
import type { OperatorChannel, OperatorMessage } from "./channel.js";

const MAX = 3_800;

export function digitsOnly(phone: string): string {
  return phone.replace(/\D/g, "");
}

/** Same number regardless of formatting or a leading country code 1. */
export function isAllowedWhatsappNumber(phone: string | null | undefined, allowed = config().allowedWhatsappNumbers): boolean {
  if (!phone) return false;
  const d = digitsOnly(phone).slice(-10);
  return d.length === 10 && allowed.some((a) => a.slice(-10) === d);
}

export async function rememberWhatsappConversation(contactId: string, conversationId: string | null): Promise<void> {
  if (conversationId) await setAppState(`wa_conv:${contactId}`, conversationId);
}

function chunks(text: string): string[] {
  if (text.length <= MAX) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX) {
    const cut = rest.lastIndexOf("\n", MAX);
    const at = cut > MAX / 2 ? cut : MAX;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

export function whatsappOperatorChannel(): OperatorChannel {
  return {
    supportsButtons: false,
    async send(contactId: string, msg: OperatorMessage) {
      if (!config().boosendEnabled) {
        console.log(`[whatsapp:dry-run] -> ${contactId}: ${msg.text.slice(0, 300)}`);
        return { ref: null };
      }
      const conversationId = await getAppState<string>(`wa_conv:${contactId}`);
      let ref: string | null = null;
      for (const part of chunks(msg.text)) {
        const res = await sendBoosendMessage({ channel: "whatsapp", contactId, conversationId, text: part });
        ref = res.id;
      }
      return { ref };
    },
    async clearButtons() {},
    async typing() {},
  };
}
