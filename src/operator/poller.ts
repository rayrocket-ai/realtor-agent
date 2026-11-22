/**
 * Telegram long-polling for @showing_ray_bot: works on a laptop with no public
 * URL. The last processed update id is stored so restarts don't replay messages.
 */
import { config } from "../config.js";
import { getAppState, setAppState } from "../showing-agent/store.js";
import { handleOperatorInbound } from "./inbound.js";
import { normalizeShowingBotUpdate, showingBotApi } from "./telegram.js";

const OFFSET_KEY = "showing_bot_update_offset";
let running = false;
let controller: AbortController | undefined;

export async function startShowingBotPolling(): Promise<void> {
  if (running || !config().showingBotEnabled) return;
  running = true;
  // Polling and webhooks are mutually exclusive on Telegram.
  await showingBotApi("deleteWebhook", { drop_pending_updates: false }).catch((err) =>
    console.warn("[showing-bot] deleteWebhook failed:", (err as Error).message),
  );
  const me = await showingBotApi<{ username?: string }>("getMe", {}).catch(() => null);
  console.log(`[showing-bot] polling as @${me?.username ?? "?"}; allowed users: ${config().allowedTelegramUserIds.join(", ") || "(none yet — send /whoami)"}`);
  void loop();
}

export function stopShowingBotPolling(): void {
  running = false;
  controller?.abort();
}

async function loop(): Promise<void> {
  let backoff = 1_000;
  while (running) {
    try {
      const offset = (await getAppState<number>(OFFSET_KEY)) ?? 0;
      controller = new AbortController();
      const updates = await showingBotApi<Array<{ update_id: number } & Record<string, unknown>>>(
        "getUpdates",
        { offset, timeout: 30, allowed_updates: ["message", "callback_query"] },
        controller.signal,
      );
      for (const u of updates) {
        const inbound = normalizeShowingBotUpdate(u);
        if (inbound) await handleOperatorInbound(inbound).catch((err) => console.error("[showing-bot] handler error:", err));
        await setAppState(OFFSET_KEY, u.update_id + 1);
      }
      backoff = 1_000;
    } catch (err) {
      if (!running) break;
      console.warn("[showing-bot] poll error:", (err as Error).message);
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

/** For server mode: point Telegram at our webhook instead. */
export async function registerShowingBotWebhook(): Promise<string> {
  const c = config();
  const url = `${c.APP_BASE_URL.replace(/\/$/, "")}/webhooks/showing-bot`;
  await showingBotApi("setWebhook", {
    url,
    secret_token: c.SHOWING_BOT_WEBHOOK_SECRET || undefined,
    allowed_updates: ["message", "callback_query"],
  });
  return url;
}
