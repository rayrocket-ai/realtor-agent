import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { trimToCleanBoundary } from "./store.js";

describe("trimToCleanBoundary", () => {
  it("drops leading assistant/tool_result turns so history starts with a user message", () => {
    const msgs: Anthropic.MessageParam[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "x", name: "t", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "r" }] },
      { role: "assistant", content: "hi" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hey" },
    ];
    expect(trimToCleanBoundary(msgs)).toEqual(msgs.slice(3));
  });
});
