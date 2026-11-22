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
  decision?: "confirm" | "cancel";
  callbackId?: string;
  messageRef?: string;
}

export interface OperatorChannel {
  /** Send to an address on this channel (e.g. a Telegram chat id). Returns the message ref. */
  send(address: string, msg: OperatorMessage): Promise<{ ref: string | null }>;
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

/** Chat keys for everyone allowed to use the showing bot (Telegram private chat id = user id). */
export function operatorChatKeys(): string[] {
  return config().allowedTelegramUserIds.map((id) => `telegram:${id}`);
}

/** Push a message to every allowed operator (status changes, session alerts). */
export async function notifyOperators(msg: OperatorMessage | string): Promise<void> {
  for (const key of operatorChatKeys()) {
    await sendToOperator(key, msg).catch((err) => console.error("[operator] notify failed:", (err as Error).message));
  }
}

export function actionButtons(actionId: string, confirmLabel: string): OperatorButton[][] {
  return [
    [
      { label: confirmLabel, data: `a:${actionId}:c` },
      { label: "✖ Cancel", data: `a:${actionId}:x` },
    ],
  ];
}

export function parseActionData(data: string): { actionId: string; decision: "confirm" | "cancel" } | null {
  const m = data.match(/^a:([0-9a-f-]{36}):([cx])$/i);
  if (!m) return null;
  return { actionId: m[1]!.toLowerCase(), decision: m[2] === "c" ? "confirm" : "cancel" };
}
