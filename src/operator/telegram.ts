/**
 * @showing_ray_bot on Telegram: Ray's private bot, separate from the
 * lead-facing bot (TELEGRAM_BOT_TOKEN). Works by long-polling (a laptop needs
 * no public URL) or by webhook on a server.
 */
import { config } from "../config.js";
import type { OperatorChannel, OperatorInbound, OperatorMessage } from "./channel.js";
import { parseActionData } from "./channel.js";

const API = "https://api.telegram.org";
const MAX_TEXT = 3_900;

export async function showingBotApi<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const c = config();
  if (!c.SHOWING_BOT_TOKEN) throw new Error("SHOWING_BOT_TOKEN is not set");
  const res = await fetch(`${API}/bot${c.SHOWING_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
  if (!res.ok || !data.ok) throw new Error(`Telegram ${method} failed: HTTP ${res.status} ${data.description ?? ""}`.trim());
  return data.result as T;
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

export function telegramShowingBot(): OperatorChannel {
  return {
    supportsButtons: true,
    async send(chatId: string, msg: OperatorMessage) {
      if (!config().showingBotEnabled) {
        console.log(`[showing-bot:dry-run] -> ${chatId}: ${msg.text.slice(0, 300)}`);
        return { ref: null };
      }
      const markup = msg.buttons?.length
        ? { inline_keyboard: msg.buttons.map((row) => row.map((b) => ({ text: b.label, callback_data: b.data }))) }
        : undefined;
      // Rich version when it fits in one message; plain text (chunked) otherwise or if Telegram rejects the HTML.
      if (msg.html && msg.html.length <= MAX_TEXT) {
        try {
          const r = await showingBotApi<{ message_id: number }>("sendMessage", {
            chat_id: chatId,
            text: msg.html,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: markup,
          });
          return { ref: String(r.message_id) };
        } catch (err) {
          console.warn("[showing-bot] HTML send failed, sending plain text:", (err as Error).message);
        }
      }
      const parts = chunks(msg.text, MAX_TEXT);
      let ref: string | null = null;
      for (const [i, part] of parts.entries()) {
        const r = await showingBotApi<{ message_id: number }>("sendMessage", {
          chat_id: chatId,
          text: part,
          disable_web_page_preview: true,
          reply_markup: i === parts.length - 1 ? markup : undefined,
        });
        ref = String(r.message_id);
      }
      return { ref };
    },
    async clearButtons(chatId: string, ref: string) {
      if (!config().showingBotEnabled) return;
      await showingBotApi("editMessageReplyMarkup", { chat_id: chatId, message_id: Number(ref), reply_markup: { inline_keyboard: [] } });
    },
    async typing(chatId: string) {
      if (!config().showingBotEnabled) return;
      await showingBotApi("sendChatAction", { chat_id: chatId, action: "typing" });
    },
    async ackAction(callbackId: string, text: string) {
      if (!config().showingBotEnabled) return;
      await showingBotApi("answerCallbackQuery", { callback_query_id: callbackId, text: text.slice(0, 190) });
    },
  };
}

type AnyObj = Record<string, unknown>;

/** Telegram update → OperatorInbound. Only private chats; bots and groups are ignored. */
export function normalizeShowingBotUpdate(update: unknown): OperatorInbound | null {
  if (!update || typeof update !== "object") return null;
  const u = update as AnyObj;

  const cb = u.callback_query as AnyObj | undefined;
  if (cb && typeof cb === "object") {
    const from = (cb.from ?? {}) as AnyObj;
    const msg = (cb.message ?? {}) as AnyObj;
    const chat = (msg.chat ?? {}) as AnyObj;
    const parsed = typeof cb.data === "string" ? parseActionData(cb.data) : null;
    if (!parsed || from.id == null || chat.id == null || chat.type !== "private") return null;
    return {
      chatKey: `telegram:${chat.id}`,
      userId: String(from.id),
      name: typeof from.first_name === "string" ? from.first_name : null,
      kind: "action",
      actionId: parsed.actionId,
      decision: parsed.decision,
      callbackId: typeof cb.id === "string" ? cb.id : undefined,
      messageRef: msg.message_id != null ? String(msg.message_id) : undefined,
    };
  }

  const msg = u.message as AnyObj | undefined;
  if (!msg || typeof msg !== "object" || typeof msg.text !== "string") return null;
  const chat = (msg.chat ?? {}) as AnyObj;
  const from = (msg.from ?? {}) as AnyObj;
  if (chat.type !== "private" || from.is_bot === true || from.id == null || chat.id == null) return null;
  return {
    chatKey: `telegram:${chat.id}`,
    userId: String(from.id),
    name: typeof from.first_name === "string" ? from.first_name : null,
    kind: "text",
    text: msg.text,
    messageRef: msg.message_id != null ? String(msg.message_id) : undefined,
  };
}
