/**
 * Automatic BrokerBay sign-in through Honeywell (email + password), so the bot
 * never needs Ray to log in by hand. Screen by screen: whatever form is showing
 * (email, password, one-time code, a "sign in with Honeywell" choice) gets filled,
 * until the BrokerBay app appears. A wrong password or a locked account stops it
 * immediately (no retry loops that could lock the account).
 *
 * Credentials come from the server's .env only and are never logged.
 */
import type { Locator, Page } from "playwright-core";
import { isLoginUrl } from "./session.js";

export interface LoginSelectors {
  bbLoggedInMarker: string;
  loginEmail: string;
  loginPassword: string;
  loginCode: string;
  loginSubmit: string;
  loginHoneywellChoice: string;
  loginErrorPattern: string;
}

export interface LoginDeps {
  appUrl: string;
  email: string;
  password: string;
  /** Find the one-time code (Gmail, forwarded text, chat). Resolves null when none arrives in time. */
  fetchCode: (since: Date) => Promise<string | null>;
  timeoutMs?: number;
  pollMs?: number;
}

export type LoginResult = { ok: true; steps: string[] } | { ok: false; reason: string; fatal: boolean; steps: string[] };

async function visible(page: Page, selector: string, timeout = 800): Promise<Locator | null> {
  const loc = page.locator(selector).first();
  try {
    await loc.waitFor({ state: "visible", timeout });
    return loc;
  } catch {
    return null;
  }
}

async function inApp(page: Page, sel: LoginSelectors, appUrl: string): Promise<boolean> {
  const url = page.url();
  if (isLoginUrl(url)) return false;
  if (!url.startsWith(new URL(appUrl).origin)) return false;
  return Boolean(await visible(page, sel.bbLoggedInMarker, 1_500));
}

async function submit(page: Page, sel: LoginSelectors, field: Locator): Promise<void> {
  const btn = await visible(page, sel.loginSubmit, 500);
  if (btn) await btn.click().catch(() => field.press("Enter"));
  else await field.press("Enter");
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
}

export async function autoLogin(page: Page, sel: LoginSelectors, deps: LoginDeps): Promise<LoginResult> {
  const steps: string[] = [];
  const started = new Date();
  const deadline = Date.now() + (deps.timeoutMs ?? 180_000);
  const errorRe = new RegExp(sel.loginErrorPattern, "i");
  let emailDone = false;
  let passwordDone = false;
  let codeDone = false;
  let choiceDone = false;
  let idle = 0;

  await page.goto(deps.appUrl, { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});

  while (Date.now() < deadline) {
    if (await inApp(page, sel, deps.appUrl)) return { ok: true, steps };

    const body = (await page.locator("body").innerText().catch(() => "")) ?? "";
    if (errorRe.test(body)) {
      return { ok: false, fatal: true, steps, reason: `Sign-in was refused: "${body.match(errorRe)![0]}". Check BROKERBAY_EMAIL / BROKERBAY_PASSWORD.` };
    }

    const password = await visible(page, sel.loginPassword);
    if (password && !passwordDone) {
      const email = await visible(page, sel.loginEmail, 300);
      if (email && !(await email.inputValue().catch(() => ""))) await email.fill(deps.email);
      await password.fill(deps.password);
      steps.push("password");
      passwordDone = true;
      idle = 0;
      await submit(page, sel, password);
      continue;
    }

    const code = await visible(page, sel.loginCode);
    if (code && !codeDone) {
      steps.push("code-requested");
      const value = await deps.fetchCode(started);
      if (!value) return { ok: false, fatal: false, steps, reason: "BrokerBay asked for a one-time code and none arrived in time." };
      await code.fill(value);
      steps.push("code");
      codeDone = true;
      idle = 0;
      await submit(page, sel, code);
      continue;
    }

    const email = await visible(page, sel.loginEmail);
    if (email && !emailDone) {
      await email.fill(deps.email);
      steps.push("email");
      emailDone = true;
      idle = 0;
      await submit(page, sel, email);
      continue;
    }

    const choice = await visible(page, sel.loginHoneywellChoice, 500);
    if (choice && !choiceDone) {
      await choice.click();
      steps.push("honeywell-choice");
      choiceDone = true;
      idle = 0;
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      continue;
    }

    // Nothing to do on this screen: maybe still loading or redirecting.
    idle++;
    if (idle >= 6) {
      return { ok: false, fatal: false, steps, reason: `Stuck on an unrecognized sign-in screen (${new URL(page.url()).hostname}).` };
    }
    await page.waitForTimeout(deps.pollMs ?? 2_000);
  }
  return { ok: false, fatal: false, steps, reason: "Sign-in took too long." };
}

/** Pull a one-time code (4–8 digits) out of an email or text message. */
export function extractLoginCode(text: string): string | null {
  const t = text.replace(/\s+/g, " ");
  const near =
    t.match(/(?:code|passcode|verification|one[- ]time|otp|pin)[^0-9]{0,40}(\d{4,8})\b/i) ??
    t.match(/\b(\d{4,8})\b[^0-9]{0,30}(?:is your|verification|code)/i);
  if (near) return near[1]!;
  const only = t.trim().match(/^\D{0,20}(\d{4,8})\D{0,20}$/);
  return only ? only[1]! : null;
}
