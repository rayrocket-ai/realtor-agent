/**
 * Where a BrokerBay one-time sign-in code can come from, checked every few seconds:
 *   1. a code posted to /webhooks/login-code (iPhone Shortcut forwarding a text)
 *      or typed by Ray in chat (both land in app_state),
 *   2. the newest matching email in Ray's Gmail.
 * Ray is messaged once, only if a code is actually needed.
 */
import { config } from "../config.js";
import { extractLoginCode } from "../channels/brokerbay/login.js";
import { getAppState, setAppState } from "./store.js";
import { notifyOperators } from "../operator/channel.js";

const CODE_KEY = "brokerbay_login_code";
const WAITING_KEY = "brokerbay_awaiting_code";

export async function isAwaitingLoginCode(): Promise<boolean> {
  const since = await getAppState<string>(WAITING_KEY);
  return Boolean(since && Date.now() - Date.parse(since) < 10 * 60_000);
}

/** Store a code from the webhook or a chat reply. Returns the code it found, if any. */
export async function submitLoginCode(raw: string): Promise<string | null> {
  const code = extractLoginCode(raw);
  if (code) await setAppState(CODE_KEY, { code, at: new Date().toISOString() });
  return code;
}

async function codeFromGmail(since: Date): Promise<string | null> {
  if (!config().gmailEnabled) return null;
  const { gmailClient } = await import("../channels/google.js");
  const { extractPlainText } = await import("../channels/gmail/poller.js");
  const gmail = gmailClient();
  const res = await gmail.users.messages.list({
    userId: "me",
    q: "newer_than:1d (from:brokerbay OR from:honeywell OR from:supra OR subject:code OR subject:verification)",
    maxResults: 5,
  });
  for (const m of res.data.messages ?? []) {
    if (!m.id) continue;
    const msg = (await gmail.users.messages.get({ userId: "me", id: m.id, format: "full" })).data;
    if (Number(msg.internalDate ?? 0) < since.getTime() - 30_000) continue;
    const subject = msg.payload?.headers?.find((h) => h.name?.toLowerCase() === "subject")?.value ?? "";
    const code = extractLoginCode(`${subject}\n${extractPlainText(msg.payload) || msg.snippet || ""}`);
    if (code) return code;
  }
  return null;
}

export async function waitForLoginCode(since: Date, timeoutMs = 4 * 60_000, pollMs = 5_000): Promise<string | null> {
  await setAppState(WAITING_KEY, new Date().toISOString());
  let asked = false;
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const posted = await getAppState<{ code: string; at: string }>(CODE_KEY);
      if (posted && Date.parse(posted.at) >= since.getTime() - 5_000) {
        await setAppState(CODE_KEY, null);
        return posted.code;
      }
      const mailed = await codeFromGmail(since).catch((err) => {
        console.warn("[brokerbay] Gmail code lookup failed:", (err as Error).message);
        return null;
      });
      if (mailed) return mailed;
      if (!asked && Date.now() - since.getTime() > 20_000) {
        asked = true;
        await notifyOperators("🔐 BrokerBay is asking for a sign-in code. If it came to your phone or email and I don't pick it up in a minute, just reply with the digits.");
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return null;
  } finally {
    await setAppState(WAITING_KEY, null);
  }
}
