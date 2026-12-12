/**
 * Everything Ray sends the showing bot comes through here, whatever the
 * transport (long-polling or webhook). Whitelist first; then commands, button
 * taps (run without the model), or a normal message (an agent turn).
 */
import { config } from "../config.js";
import { enqueue } from "../jobs/queue.js";
import { kickWorker } from "../jobs/worker.js";
import { ackOperatorAction, operatorTyping, sendToOperator, type OperatorInbound } from "./channel.js";
import { openActions, upcomingShowingRequests } from "../showing-agent/store.js";
import { isAwaitingLoginCode, submitLoginCode } from "../showing-agent/login-code.js";
import { isAllowedWhatsappNumber } from "./whatsapp.js";
import { statusLabel } from "../showings/summary.js";

/** Telegram user ids, or "wa:<digits>" for WhatsApp numbers. */
export function isAllowed(userId: string): boolean {
  if (userId.startsWith("wa:")) return isAllowedWhatsappNumber(userId.slice(3));
  return config().allowedTelegramUserIds.includes(userId);
}

const YES = /^(yes|y|yep|yeah|yup|ok|okay|sure|book( it| them)?|confirm(ed)?|go( ahead)?|do it|approve(d)?|send it|👍|✅)[.! ]*$/i;
const NO = /^(no|n|nope|cancel|stop|don'?t|not now|later|skip|❌|👎)[.! ]*$/i;
const DENY = /^(deny|decline|reject)[.! ]*$/i;

/** A one-word answer to the single open proposal in this chat, decided without the model. */
export async function quickDecision(chatKey: string, text: string): Promise<{ actionId: string; decision: "confirm" | "cancel" | "alt" } | null> {
  const t = text.trim();
  const isYes = YES.test(t);
  const isNo = NO.test(t);
  const isDeny = DENY.test(t);
  if (!isYes && !isNo && !isDeny) return null;
  const open = (await openActions(chatKey)).filter((a) => a.status === "proposed" && a.expiresAt.getTime() > Date.now());
  if (open.length !== 1) return null; // ambiguous: let the agent ask which one
  const a = open[0]!;
  if (isDeny) return a.kind === "respond_showing" ? { actionId: a.id, decision: "alt" } : null;
  return { actionId: a.id, decision: isYes ? "confirm" : "cancel" };
}

function fmt(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config().TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(d);
}

export async function handleOperatorInbound(m: OperatorInbound): Promise<"ignored" | "command" | "action" | "turn"> {
  const text = (m.text ?? "").trim();

  // Anyone may ask for their id (needed to fill in ALLOWED_TELEGRAM_USER_IDS).
  if (m.kind === "text" && /^\/whoami\b/i.test(text)) {
    await sendToOperator(m.chatKey, `Your Telegram user id is ${m.userId}.`);
    return "command";
  }
  if (!isAllowed(m.userId)) {
    if (m.kind === "action") await ackOperatorAction(m.chatKey, m.callbackId, "Not allowed.");
    else if (/^\/start\b/i.test(text)) await sendToOperator(m.chatKey, "This is a private bot.");
    return "ignored";
  }

  if (m.kind === "action" && m.actionId && m.decision) {
    await ackOperatorAction(m.chatKey, m.callbackId, m.decision === "confirm" ? "On it…" : m.decision === "alt" ? "Denying…" : "Cancelling…");
    await enqueue({
      type: "operator-action",
      payload: { actionId: m.actionId, decision: m.decision, by: m.userId, via: "telegram_button" },
      dedupeKey: `operator-action:${m.actionId}`,
    });
    kickWorker();
    return "action";
  }

  if (/^\/start\b/i.test(text) || /^\/help\b/i.test(text)) {
    await sendToOperator(
      m.chatKey,
      `Hi ${m.name ?? config().REALTOR_NAME}. Send me listings (MLS numbers, addresses, or BrokerBay links), a day and start time, and the client's name. Example:\n\nN1234567, 44 King St W and 9 Bay St Saturday from 1pm for the Smiths\n\nI'll plan them back to back by driving distance and send you the itinerary with a Confirm button. Nothing goes to BrokerBay until you tap it.\n\n/status shows what's booked and waiting.`,
    );
    return "command";
  }

  if (/^\/status\b/i.test(text)) {
    const rows = (await upcomingShowingRequests(new Date(Date.now() - 3_600_000), new Date(Date.now() + 14 * 86_400_000))).filter(
      (r) => r.status !== "planned" && r.status !== "cancelled",
    );
    const open = await openActions(m.chatKey);
    const lines = [
      rows.length ? "Upcoming:" : "Nothing booked in the next 2 weeks.",
      ...rows.map((r) => `${fmt(r.startsAt)} · ${r.propertyAddress}${r.clientName ? ` (${r.clientName})` : ""} · ${statusLabel(r.status)}`),
      open.length ? `\nWaiting for you: ${open.length} proposal(s).` : "",
    ];
    await sendToOperator(m.chatKey, lines.join("\n").trim());
    return "command";
  }

  if (!text) return "ignored";

  // BrokerBay asked for a sign-in code and Ray replied with it.
  if (/^\D{0,10}\d{4,8}\D{0,10}$/.test(text) && (await isAwaitingLoginCode())) {
    await submitLoginCode(text);
    await sendToOperator(m.chatKey, "Got it, signing in to BrokerBay…");
    return "command";
  }

  // "yes" / "no" / "approve" / "deny" to the one open proposal: run it directly.
  const quick = await quickDecision(m.chatKey, text);
  if (quick) {
    await enqueue({
      type: "operator-action",
      payload: { actionId: quick.actionId, decision: quick.decision, by: m.userId, via: "chat_reply" },
      dedupeKey: `operator-action:${quick.actionId}`,
    });
    kickWorker();
    return "action";
  }

  await operatorTyping(m.chatKey);
  await enqueue({
    type: "showing-agent-turn",
    payload: { chatKey: m.chatKey, text },
    dedupeKey: m.messageRef ? `showing-agent-turn:${m.chatKey}:${m.messageRef}` : undefined,
  });
  kickWorker();
  return "turn";
}
