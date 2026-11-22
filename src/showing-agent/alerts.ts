import { notifyOperators } from "../operator/channel.js";
import { getAppState, setAppState } from "./store.js";

const KEY = "brokerbay_session_alert_at";
const QUIET_MS = 6 * 60 * 60 * 1000;

/** Tell Ray once (per 6h) that the BrokerBay login needs renewing. */
export async function alertSessionExpired(): Promise<void> {
  const last = await getAppState<string>(KEY);
  if (last && Date.now() - Date.parse(last) < QUIET_MS) return;
  await setAppState(KEY, new Date().toISOString());
  await notifyOperators(
    "🔐 BrokerBay sign-in expired. On your Mac run:\n\nnpm run brokerbay:login\n\nthen reply \"retry\" and I'll pick up where I stopped. Nothing waiting for your confirmation was sent.",
  );
}

/** Clear the throttle after a successful BrokerBay call so the next expiry alerts straight away. */
export async function clearSessionAlert(): Promise<void> {
  if (await getAppState<string>(KEY)) await setAppState(KEY, null);
}
