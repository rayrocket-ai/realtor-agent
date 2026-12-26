/**
 * Ray's WhatsApp chat with the bot, through HighLevel (addresses starting with
 * "hl:") or Boosend. Ray writes to the agent's number from his own phone. There
 * are no tap buttons here, so cards end with "reply YES / NO", which inbound.ts
 * handles without the model.
 *
 * WhatsApp only allows free-form messages within 24h of Ray's last message; a
 * failed send throws so notifyOperators can fall back to Telegram or email.
 */
import { config } from "../config.js";
import { sendBoosendMessage } from "../channels/boosend/client.js";
import { messageFailed, sendHighLevelMessage, type HighLevelMessageType } from "../channels/highlevel/client.js";
import { getAppState, setAppState } from "../showing-agent/store.js";
import type { OperatorChannel, OperatorMessage } from "./channel.js";

const MAX = 3_800;
const SMS_MAX = 1_400;

export function digitsOnly(phone: string): string {
  return phone.replace(/\D/g, "");
}

/** Same number regardless of formatting or a leading country code 1. */
export function isAllowedWhatsappNumber(phone: string | null | undefined, allowed = config().allowedWhatsappNumbers): boolean {
  if (!phone) return false;
  const d = digitsOnly(phone).slice(-10);
  return d.length === 10 && allowed.some((a) => a.slice(-10) === d);
}

export function sameNumber(a: string, b: string): boolean {
  const x = digitsOnly(a).slice(-10);
  return x.length === 10 && x === digitsOnly(b).slice(-10);
}

const HL = "hl:";
export function highLevelAddress(contactId: string): string {
  return `${HL}${contactId}`;
}

const WINDOW_MS = 24 * 60 * 60 * 1000 - 5 * 60 * 1000;

/** Replies go out the way Ray last wrote. WhatsApp's 24-hour window runs from his last WhatsApp message. */
export async function rememberHighLevelInbound(address: string, at: Date, type: HighLevelMessageType): Promise<void> {
  await setAppState(`hl_type:${address}`, type);
  if (type === "WhatsApp") await setAppState(`wa_last_in:${address}`, at.toISOString());
}

async function sendViaHighLevel(address: string, text: string): Promise<{ ref: string | null }> {
  const contactId = address.slice(HL.length);
  let ref: string | null = null;
  if ((await getAppState<string>(`hl_type:${address}`)) === "SMS") {
    for (const part of chunks(text, SMS_MAX)) ref = (await sendHighLevelMessage("SMS", contactId, part)).id;
    return { ref };
  }
  const last = await getAppState<string>(`wa_last_in:${address}`);
  // HighLevel accepts a late message and WhatsApp drops it, so refuse it here and let the fallback run.
  if (!last || Date.now() - Date.parse(last) > WINDOW_MS) throw new Error("WhatsApp's 24-hour window is closed");
  for (const part of chunks(text)) ref = (await sendHighLevelMessage("WhatsApp", contactId, part)).id;
  return { ref };
}

export async function rememberWhatsappConversation(contactId: string, conversationId: string | null): Promise<void> {
  if (conversationId) await setAppState(`wa_conv:${contactId}`, conversationId);
}

function chunks(text: string, max = MAX): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const cut = rest.lastIndexOf("\n", max);
    const at = cut > max / 2 ? cut : max;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

let deliveryCheckMs = 4_000;
/** Tests only. */
export function setDeliveryCheckMs(ms: number): void {
  deliveryCheckMs = ms;
}

export function whatsappOperatorChannel(): OperatorChannel {
  return {
    supportsButtons: false,
    async send(contactId: string, msg: OperatorMessage) {
      if (contactId.startsWith(HL)) return sendViaHighLevel(contactId, msg.text);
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
    async delivered(address: string, ref: string) {
      if (!address.startsWith(HL)) return true;
      await new Promise((r) => setTimeout(r, deliveryCheckMs));
      return !(await messageFailed(ref).catch(() => false));
    },
    async clearButtons() {},
    async typing() {},
  };
}
