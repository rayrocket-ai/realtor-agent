/**
 * Ray's messages to the paperwork agent's own number. That agent is a Claude
 * scheduled task: this only starts it and names the HighLevel contact and
 * messages. It reads the messages and checks the sender itself.
 */
import { config } from "../../config.js";
import { claimOnce, releaseClaim } from "../../showing-agent/store.js";
import { sendHighLevelMessage, type HighLevelMessage } from "./client.js";

/** Refused before anything started; safe to try again. */
class NotStarted extends Error {}

async function startTask(text: string): Promise<"started" | "refused" | "unknown"> {
  const c = config();
  let res: Response;
  try {
    res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(c.PAPERWORK_TASK_ID)}/fire`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${c.PAPERWORK_TASK_TOKEN}`,
        "anthropic-beta": "experimental-cc-routine-2026-04-01",
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    // It may have started, so a retry could run the same request twice.
    console.error("[paperwork] no answer when starting the task:", (err as Error).message);
    return "unknown";
  }
  if (res.ok) return "started";
  console.error(`[paperwork] start failed: HTTP ${res.status}`);
  if (res.status === 429 || res.status === 503) throw new NotStarted(`paperwork task busy: HTTP ${res.status}`);
  return res.status >= 500 ? "unknown" : "refused";
}

/** Start one run for these messages (already checked to be Ray's). Returns how many were taken. */
export async function forwardToPaperworkAgent(contactId: string, messages: HighLevelMessage[]): Promise<number> {
  const claimed: string[] = [];
  for (const m of messages) if (await claimOnce(`hl_msg:${m.id}`)) claimed.push(m.id);
  if (!claimed.length) return 0;

  const c = config();
  let outcome: "started" | "refused" | "unknown" = "refused";
  try {
    if (c.paperworkEnabled) outcome = await startTask(`HighLevel contact ID: ${contactId}\nNew message IDs: ${claimed.join(", ")}`);
  } catch (err) {
    for (const id of claimed) await releaseClaim(`hl_msg:${id}`);
    throw err;
  }
  if (outcome !== "started") {
    const text =
      outcome === "refused"
        ? "The paperwork agent couldn't start, so nothing was done. Its connection needs checking (PAPERWORK_TASK_ID and PAPERWORK_TASK_TOKEN on the server)."
        : "I couldn't confirm the paperwork agent started. If you hear nothing in 10 minutes, send your message again.";
    await sendHighLevelMessage("WhatsApp", contactId, text, c.PAPERWORK_WHATSAPP_NUMBER).catch((err) => console.error("[paperwork] could not tell Ray:", (err as Error).message));
  }
  return claimed.length;
}
