import { runShowingAgentTurn } from "../../showing-agent/loop.js";
import { appendOperatorMessage, getAction, updateAction } from "../../showing-agent/store.js";
import { decideAction, executeAction } from "../../showing-agent/actions.js";
import { actionButtons, clearOperatorButtons, operatorTyping, sendToOperator } from "../../operator/channel.js";
import type { JobHandler } from "./index.js";

const CONFIRM_LABEL: Record<string, string> = {
  book_tour: "✅ Book in BrokerBay",
  cancel_showing: "✅ Yes, cancel it",
  reschedule_showing: "✅ Move it",
};

/** Send the code-rendered proposal card with Confirm/Cancel buttons, and remember which message carries them. */
export async function sendProposalCard(chatKey: string, actionId: string): Promise<void> {
  const a = await getAction(actionId);
  if (!a || a.status !== "proposed") return;
  const { ref } = await sendToOperator(chatKey, {
    text: a.summary,
    html: a.summaryHtml ?? undefined,
    buttons: actionButtons(a.id, CONFIRM_LABEL[a.kind] ?? "✅ Confirm"),
  });
  if (ref) await updateAction(a.id, { promptMessageRef: ref });
}

/** One message from Ray → one agent turn → reply (+ proposal cards) on the same channel. */
export const showingAgentTurnHandler: JobHandler = async (payload) => {
  const chatKey = String(payload.chatKey ?? "");
  const text = String(payload.text ?? "");
  if (!chatKey || !text) throw new Error("showing-agent-turn job missing chatKey/text");
  await operatorTyping(chatKey);
  try {
    const result = await runShowingAgentTurn(chatKey, text);
    if (result.output) await sendToOperator(chatKey, result.output);
    for (const id of result.proposedActionIds) await sendProposalCard(chatKey, id);
  } catch (err) {
    const msg = `Something went wrong on my side: ${(err as Error).message.slice(0, 300)}. Nothing was sent to BrokerBay. Try again in a minute.`;
    await appendOperatorMessage(chatKey, "assistant", msg, msg).catch(() => {});
    await sendToOperator(chatKey, msg).catch(() => {});
    // Don't retry a conversational turn automatically: Ray would get duplicate replies.
  }
};

/** Ray tapped Confirm/Cancel (Telegram) or pressed it on the dashboard. Runs without the model. */
export const operatorActionHandler: JobHandler = async (payload) => {
  const actionId = String(payload.actionId ?? "");
  const decision = payload.decision === "cancel" ? "cancel" : "confirm";
  const via = payload.via === "dashboard" ? "dashboard" : "telegram_button";
  const by = payload.by ? String(payload.by) : null;
  const before = await getAction(actionId);
  if (!before) return;
  const chatKey = before.chatKey;
  await clearOperatorButtons(chatKey, before.promptMessageRef);

  let text: string;
  let html: string | undefined;
  if (decision === "cancel") {
    text = (await decideAction(actionId, "cancel", via, by)).message;
  } else {
    await operatorTyping(chatKey);
    const decided = await decideAction(actionId, "confirm", via, by);
    if (!decided.ok) {
      text = decided.message;
    } else {
      const report = await executeAction(actionId);
      text = report.text;
      html = report.html;
    }
  }
  await sendToOperator(chatKey, { text, html });
  // Keep the conversation aware of what happened, so "retry" or follow-ups make sense.
  const note = `[${decision === "cancel" ? "Ray cancelled" : "Ray confirmed"} action ${actionId}] ${text}`;
  await appendOperatorMessage(chatKey, "assistant", note, text).catch(() => {});
};
