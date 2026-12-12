import { config } from "../../config.js";
import { enqueue } from "../queue.js";
import { brokerBayClient } from "../../channels/brokerbay/client.js";
import { alertSessionExpired, clearSessionAlert } from "../../showing-agent/alerts.js";
import { setAppState } from "../../showing-agent/store.js";
import type { JobHandler } from "./index.js";

const INTERVAL_MS = 20 * 60 * 1000;

export interface BrokerBayHealth {
  ok: boolean;
  at: string;
  reason: string | null;
  lastLogin: unknown;
}

export async function scheduleKeepalive(delayMs = INTERVAL_MS): Promise<void> {
  if (!config().brokerbayLive) return;
  await enqueue({ type: "brokerbay-keepalive", runAt: new Date(Date.now() + delayMs), dedupeKey: "brokerbay-keepalive" });
}

/**
 * Every 20 minutes: make sure the bot is still signed in to BrokerBay, signing
 * itself back in if not, so Ray never has to. Ray hears about it only when
 * automatic sign-in fails.
 */
export const brokerbayKeepaliveHandler: JobHandler = async () => {
  try {
    if (!config().brokerbayLive) return;
    const bb = await brokerBayClient();
    const state = await bb.ensureLoggedIn();
    const health: BrokerBayHealth = {
      ok: state.status === "ready",
      at: new Date().toISOString(),
      reason: state.status === "ready" ? null : state.message,
      lastLogin: (bb as { lastLogin?: unknown }).lastLogin ?? null,
    };
    await setAppState("brokerbay_health", health);
    if (health.ok) await clearSessionAlert();
    else await alertSessionExpired(health.reason ?? undefined);
  } finally {
    await scheduleKeepalive();
  }
};
