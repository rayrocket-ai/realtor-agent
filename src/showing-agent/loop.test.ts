import { beforeEach, describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

vi.mock("./store.js", () => import("./test-store.js"));

import { state } from "./test-store.js";
import { runShowingAgentTurn } from "./loop.js";
import { setAnthropicClient } from "../agent/client.js";
import { setBrokerBayClient } from "../channels/brokerbay/client.js";
import { MockBrokerBayClient } from "../channels/brokerbay/mock.js";
import { setMapsClient } from "../channels/maps.js";

function message(content: Anthropic.ContentBlock[], stop: Anthropic.Message["stop_reason"]): Anthropic.Message {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "test",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  } as unknown as Anthropic.Message;
}

beforeEach(() => {
  state.reset();
  setBrokerBayClient(new MockBrokerBayClient());
  setMapsClient({ async driveMatrix(stops) { return stops.map((_, i) => stops.map((_, j) => (i === j ? 0 : 15))); } });
});

describe("runShowingAgentTurn", () => {
  it("runs tools, persists the transcript, and returns the final text", async () => {
    const calls: Anthropic.MessageCreateParamsNonStreaming[] = [];
    setAnthropicClient({
      messages: {
        async create(params) {
          calls.push({ ...params, messages: [...params.messages] });
          if (calls.length === 1) {
            return message(
              [
                { type: "text", text: "Looking that up.", citations: null } as Anthropic.TextBlock,
                { type: "tool_use", id: "tu1", name: "lookup_listing", input: { query: "N1234567" } },
              ],
              "tool_use",
            );
          }
          const last = params.messages[params.messages.length - 1]!;
          const toolResult = Array.isArray(last.content) ? (last.content[0] as Anthropic.ToolResultBlockParam) : null;
          expect(toolResult?.type).toBe("tool_result");
          expect(String(toolResult?.content)).toContain("listing_ref");
          return message([{ type: "text", text: "Found N1234567. When would you like to see it?", citations: null } as Anthropic.TextBlock], "end_turn");
        },
      },
    });

    const result = await runShowingAgentTurn("cli", "book N1234567");
    expect(result.output).toContain("Found N1234567");
    expect(result.toolCalls).toBe(1);
    // system prompt + tools were sent, and the user message carries the current time
    expect(calls[0]!.tools?.some((t) => t.name === "plan_showing_schedule")).toBe(true);
    expect(String(calls[0]!.messages[0]!.content)).toMatch(/^\[Now: .*\]\nbook N1234567$/);
    // transcript: user, assistant(tool_use), user(tool_result), assistant(text)
    expect(state.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(state.runs).toHaveLength(1);

    // The next turn continues the same conversation.
    const nextCalls: Anthropic.MessageCreateParamsNonStreaming[] = [];
    setAnthropicClient({
      messages: {
        async create(params) {
          nextCalls.push({ ...params, messages: [...params.messages] });
          return message([{ type: "text", text: "Sure.", citations: null } as Anthropic.TextBlock], "end_turn");
        },
      },
    });
    await runShowingAgentTurn("cli", "Saturday 2pm");
    expect(nextCalls[0]!.messages).toHaveLength(5);
    setAnthropicClient(undefined);
  });

  it("forces a text reply when the model keeps calling tools", async () => {
    let n = 0;
    setAnthropicClient({
      messages: {
        async create(params) {
          n++;
          if (params.tools) {
            return message([{ type: "tool_use", id: `tu${n}`, name: "list_showing_requests", input: {} }], "tool_use");
          }
          return message([{ type: "text", text: "Nothing booked yet.", citations: null } as Anthropic.TextBlock], "end_turn");
        },
      },
    });
    const result = await runShowingAgentTurn("cli", "what's booked?");
    expect(result.output).toBe("Nothing booked yet.");
    expect(n).toBeGreaterThan(2);
    setAnthropicClient(undefined);
  });
});

