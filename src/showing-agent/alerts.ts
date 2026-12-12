import { notifyOperators } from "../operator/channel.js";
import { getAppState, setAppState } from "./store.js";

const KEY = "brokerbay_session_alert_at";
const QUIET_MS = 6 * 60 * 60 * 1000;

/** Tell Ray once (per 6h) that BrokerBay needs him: only when automatic sign-in couldn't fix it. */
export async function alertSessionExpired(reason?: string): Promise<void> {
  const last = await getAppState<string>(KEY);
  if (last && Date.now() - Date.parse(last) < QUIET_MS) return;
  await setAppState(KEY, new Date().toISOString());
  const why = reason ? `\n\nWhat happened: ${reason}` : "";
  await notifyOperators(
    `🔐 I couldn't sign back in to BrokerBay automatically.${why}\n\nIf your BrokerBay/Honeywell password changed, update BROKERBAY_PASSWORD on the server and restart. Otherwise reply "retry" in a few minutes. Nothing waiting for your confirmation was sent.`,
  );
}

/** Clear the throttle after a successful BrokerBay call so the next expiry alerts straight away. */
export async function clearSessionAlert(): Promise<void> {
  if (await getAppState<string>(KEY)) await setAppState(KEY, null);
}
