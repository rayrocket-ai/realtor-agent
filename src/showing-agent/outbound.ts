import { config } from "../config.js";
import { sendTelegramMessage } from "../channels/telegram/client.js";

const TELEGRAM_MAX = 3_900;

/** Deliver a message to the realtor on the channel a chat key refers to. */
export async function sendToOperator(chatKey: string, text: string): Promise<void> {
  if (chatKey.startsWith("telegram:")) {
    const chatId = chatKey.slice("telegram:".length);
    if (!config().telegramEnabled) {
      console.log(`[operator:dry-run] (telegram ${chatId}) ${text.slice(0, 200)}`);
      return;
    }
    for (const chunk of chunks(text, TELEGRAM_MAX)) await sendTelegramMessage(chatId, chunk);
    return;
  }
  // dashboard / cli: the stored transcript is the delivery.
}

/** Push a note to every configured realtor Telegram chat (BrokerBay confirmations etc.). */
export async function notifyOperatorChats(text: string): Promise<void> {
  for (const id of config().realtorTelegramChatIds) {
    await sendToOperator(`telegram:${id}`, text).catch((err) =>
      console.error("[operator] notify failed:", (err as Error).message),
    );
  }
}

function chunks(text: string, max: number): string[] {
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
