/**
 * Messaging layer between the showing bot and Ray. Everything above this file
 * talks in OperatorMessage / OperatorInbound, so WhatsApp (or anything else)
 * can replace Telegram by adding another OperatorChannel.
 *
 * Chat keys: "telegram:<chat id>", "dashboard", "cli". Dashboard and CLI have no
 * push channel: their transcript in the database is the delivery.
 */
import { config } from "../config.js";

export interface OperatorButton {
  label: string;
  data: string; // ≤ 64 bytes for Telegram
}

export interface OperatorMessage {
  text: string; // plain text, always present
  html?: string; // optional rich version (Telegram HTML subset: <b>, <i>, <code>)
  buttons?: OperatorButton[][]; // rows of buttons
}

export interface OperatorInbound {
  chatKey: string;
  userId: string;
  name: string | null;
  kind: "text" | "action";
  text?: string;
  actionId?: string;
  /** alt = the card's third button (e.g. Deny on a showing request). */
  decision?: "confirm" | "cancel" | "alt";
  callbackId?: string;
  messageRef?: string;
}

export interface OperatorChannel {
  /** Tap buttons supported (Telegram). Otherwise cards end with "reply YES / NO". */
  supportsButtons?: boolean;
  /** Send to an address on this channel (e.g. a Telegram chat id). Returns the message ref. */
  send(address: string, msg: OperatorMessage): Promise<{ ref: string | null }>;
  /** False when the channel later reports that a sent message didn't arrive. */
  delivered?(address: string, ref: string): Promise<boolean>;
  /** Remove the buttons from an earlier message (after a decision). */
  clearButtons(address: string, ref: string): Promise<void>;
  /** Show "typing…" while the bot works. */
  typing(address: string): Promise<void>;
  /** Acknowledge a button tap. */
  ackAction?(callbackId: string, text: string): Promise<void>;
}

const channels = new Map<string, OperatorChannel>();

/** Register a channel for a chat-key prefix ("telegram"). Tests use this to capture messages. */
export function registerOperatorChannel(prefix: string, channel: OperatorChannel | undefined): void {
  if (channel) channels.set(prefix, channel);
  else channels.delete(prefix);
}

async function resolve(chatKey: string): Promise<{ channel: OperatorChannel; address: string } | null> {
  const idx = chatKey.indexOf(":");
  if (idx < 0) return null;
  const prefix = chatKey.slice(0, idx);
  const address = chatKey.slice(idx + 1);
  let channel = channels.get(prefix);
  if (!channel && prefix === "telegram") {
    const { telegramShowingBot } = await import("./telegram.js");
    channel = telegramShowingBot();
    channels.set(prefix, channel);
  }
  if (!channel && prefix === "whatsapp") {
    const { whatsappOperatorChannel } = await import("./whatsapp.js");
    channel = whatsappOperatorChannel();
    channels.set(prefix, channel);
  }
  return channel ? { channel, address } : null;
}

export async function sendToOperator(chatKey: string, msg: OperatorMessage | string): Promise<{ ref: string | null }> {
  const m = typeof msg === "string" ? { text: msg } : msg;
  const target = await resolve(chatKey);
  if (!target) return { ref: null };
  return target.channel.send(target.address, m);
}

export async function clearOperatorButtons(chatKey: string, ref: string | null): Promise<void> {
  if (!ref) return;
  const target = await resolve(chatKey);
  await target?.channel.clearButtons(target.address, ref).catch(() => {});
}

export async function operatorTyping(chatKey: string): Promise<void> {
  const target = await resolve(chatKey);
  await target?.channel.typing(target.address).catch(() => {});
}

export async function ackOperatorAction(chatKey: string, callbackId: string | undefined, text: string): Promise<void> {
  if (!callbackId) return;
  const target = await resolve(chatKey);
  await target?.channel.ackAction?.(callbackId, text).catch(() => {});
}

export async function channelSupportsButtons(chatKey: string): Promise<boolean> {
  const target = await resolve(chatKey);
  return Boolean(target?.channel.supportsButtons);
}

const WA_CHATS_KEY = "whatsapp_operator_chats";

/** Remember Ray's WhatsApp chat (we only learn its contact id when he first writes). */
export async function rememberWhatsappChat(chatKey: string): Promise<void> {
  const { getAppState, setAppState } = await import("../showing-agent/store.js");
  const known = (await getAppState<string[]>(WA_CHATS_KEY)) ?? [];
  if (!known.includes(chatKey)) await setAppState(WA_CHATS_KEY, [...known, chatKey]);
}

/**
 * Ray's chats in order of preference: the primary channel (OPERATOR_PRIMARY_CHANNEL)
 * first, then the other. Telegram private chat id = user id.
 */
export async function operatorChatKeys(): Promise<string[]> {
  const c = config();
  const { getAppState } = await import("../showing-agent/store.js");
  const whatsapp = ((await getAppState<string[]>(WA_CHATS_KEY).catch(() => null)) ?? [])
    .filter((k) => k.startsWith("whatsapp:"))
    .sort((a, b) => Number(b.startsWith("whatsapp:hl:")) - Number(a.startsWith("whatsapp:hl:"))); // HighLevel first
  const telegram = c.showingBotEnabled ? c.allowedTelegramUserIds.map((id) => `telegram:${id}`) : [];
  return c.OPERATOR_PRIMARY_CHANNEL === "telegram" ? [...telegram, ...whatsapp] : [...whatsapp, ...telegram];
}

export async function primaryOperatorChatKey(): Promise<string | null> {
  return (await operatorChatKeys())[0] ?? null;
}

/**
 * Tell Ray something (status changes, alerts, digests): his primary chat first;
 * if that fails (e.g. WhatsApp's 24-hour window), the next chat, then email.
 */
export async function notifyOperators(msg: OperatorMessage | string): Promise<void> {
  const m = typeof msg === "string" ? { text: msg } : msg;
  for (const key of await operatorChatKeys()) {
    try {
      const { ref } = await sendToOperator(key, m);
      const target = ref ? await resolve(key) : null;
      if (target?.channel.delivered && !(await target.channel.delivered(target.address, ref!))) throw new Error("message was not delivered");
      return;
    } catch (err) {
      console.error(`[operator] notify via ${key.split(":")[0]} failed:`, (err as Error).message);
    }
  }
  const { enqueue } = await import("../jobs/queue.js");
  await enqueue({ type: "notify-realtor", payload: { subject: `Showing bot: ${m.text.split("\n")[0]!.slice(0, 80)}`, body: m.text } }).catch(() => {});
}

export function actionButtons(
  actionId: string,
  confirmLabel: string,
  opts: { cancelLabel?: string; altLabel?: string } = {},
): OperatorButton[][] {
  const row: OperatorButton[] = [{ label: confirmLabel, data: `a:${actionId}:c` }];
  if (opts.altLabel) row.push({ label: opts.altLabel, data: `a:${actionId}:d` });
  row.push({ label: opts.cancelLabel ?? "✖ Cancel", data: `a:${actionId}:x` });
  return [row];
}

export function parseActionData(data: string): { actionId: string; decision: "confirm" | "cancel" | "alt" } | null {
  const m = data.match(/^a:([0-9a-f-]{36}):([cxd])$/i);
  if (!m) return null;
  return { actionId: m[1]!.toLowerCase(), decision: m[2] === "c" ? "confirm" : m[2] === "d" ? "alt" : "cancel" };
}
