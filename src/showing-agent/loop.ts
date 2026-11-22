import type Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { getClient } from "../agent/client.js";
import { showingAgentPrompt } from "./prompt.js";
import { executeShowingTool, showingToolDefinitions } from "./tools.js";
import { appendOperatorMessage, loadOperatorHistory, recordAgentRun } from "./store.js";

export interface ShowingAgentTurnResult {
  output: string;
  toolCalls: number;
  /** Actions proposed this turn; the caller shows Confirm/Cancel for each. */
  proposedActionIds: string[];
}

function nowLine(): string {
  const c = config();
  const stamp = new Intl.DateTimeFormat("en-CA", {
    timeZone: c.TZ,
    dateStyle: "full",
    timeStyle: "short",
  }).format(new Date());
  return `[Now: ${stamp} ${c.TZ}]`;
}

/**
 * One turn of the realtor's showing-booking assistant. History lives in
 * operator_messages so a Telegram thread, the dashboard, and the CLI each
 * continue where they left off. Returns the reply text (delivery is the
 * caller's job). Outward BrokerBay actions are only proposed here; they run
 * after Ray confirms (see actions.ts).
 */
export async function runShowingAgentTurn(chatKey: string, text: string): Promise<ShowingAgentTurnResult> {
  const c = config();
  const client = getClient();
  const tools = showingToolDefinitions();
  const system = showingAgentPrompt();

  const history = await loadOperatorHistory(chatKey);
  const ctx = { chatKey, turnStartedAt: new Date(), proposedActionIds: [] as string[] };
  const userContent = `${nowLine()}\n${text.trim()}`;
  await appendOperatorMessage(chatKey, "user", userContent, text.trim());
  const messages: Anthropic.MessageParam[] = [...history, { role: "user", content: userContent }];

  const toolCallLog: unknown[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let finalText = "";

  try {
    for (let i = 0; i < c.AGENT_MAX_ITERATIONS; i++) {
      const response = await client.messages.create({
        model: c.ANTHROPIC_MODEL,
        max_tokens: c.AGENT_MAX_OUTPUT_TOKENS,
        system,
        tools,
        messages,
      });
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      if (response.stop_reason === "refusal") throw new Error("Model refused the request (stop_reason: refusal)");

      const toolUses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      const textOut = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();

      // Persist the assistant turn exactly as produced so tool_use ids stay valid.
      const assistantContent = response.content as unknown as Anthropic.MessageParam["content"];
      messages.push({ role: "assistant", content: assistantContent });
      await appendOperatorMessage(chatKey, "assistant", assistantContent, toolUses.length ? null : textOut || null);

      if (response.stop_reason !== "tool_use" || toolUses.length === 0) {
        finalText = textOut;
        break;
      }

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const { result, isError } = await executeShowingTool(tu.name, ctx, tu.input as Record<string, unknown>);
        toolCallLog.push({ name: tu.name, input: tu.input, result: result.slice(0, 1500), isError });
        results.push({ type: "tool_result", tool_use_id: tu.id, content: result, is_error: isError });
      }
      messages.push({ role: "user", content: results });
      await appendOperatorMessage(chatKey, "user", results, null);
    }

    if (!finalText) {
      const nudge = "Tool use is complete. Reply to the realtor now in plain text with what was done and what you need from them. Do not request another tool.";
      messages.push({ role: "user", content: nudge });
      await appendOperatorMessage(chatKey, "user", nudge, null);
      const response = await client.messages.create({
        model: c.ANTHROPIC_MODEL,
        max_tokens: c.AGENT_MAX_OUTPUT_TOKENS,
        system,
        messages,
      });
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      finalText =
        response.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim() || "I ran out of steps before finishing — please send that again.";
      await appendOperatorMessage(chatKey, "assistant", finalText, finalText);
    }

    await recordAgentRun({
      leadId: null,
      trigger: `showing-agent:${chatKey}`,
      toolCalls: toolCallLog,
      output: finalText,
      model: c.ANTHROPIC_MODEL,
      inputTokens,
      outputTokens,
    });
    return { output: finalText, toolCalls: toolCallLog.length, proposedActionIds: ctx.proposedActionIds };
  } catch (err) {
    await recordAgentRun({
      leadId: null,
      trigger: `showing-agent:${chatKey}`,
      toolCalls: toolCallLog,
      model: c.ANTHROPIC_MODEL,
      inputTokens,
      outputTokens,
      error: (err as Error).message.slice(0, 4000),
    }).catch(() => {});
    throw err;
  }
}
