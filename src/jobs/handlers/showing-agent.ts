import { runShowingAgentTurn } from "../../showing-agent/loop.js";
import { sendToOperator } from "../../showing-agent/outbound.js";
import { appendOperatorMessage } from "../../showing-agent/store.js";
import type { JobHandler } from "./index.js";

/** One realtor message → one showing-agent turn → reply on the same channel. */
export const showingAgentTurnHandler: JobHandler = async (payload) => {
  const chatKey = String(payload.chatKey ?? "");
  const text = String(payload.text ?? "");
  if (!chatKey || !text) throw new Error("showing-agent-turn job missing chatKey/text");
  try {
    const result = await runShowingAgentTurn(chatKey, text);
    if (result.output) await sendToOperator(chatKey, result.output);
  } catch (err) {
    const msg = `Something went wrong while working on that: ${(err as Error).message.slice(0, 300)}. Try again in a minute.`;
    await appendOperatorMessage(chatKey, "assistant", msg, msg).catch(() => {});
    await sendToOperator(chatKey, msg).catch(() => {});
    throw err;
  }
};
