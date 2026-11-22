/**
 * One shared browser session for everything BrokerBay: the UI fallback client,
 * in-page API calls, and the discovery tools. Login is done by a human once
 * (`npm run brokerbay:login`, Honeywell/Supra SSO + MFA); the resulting storage
 * state is saved to disk and reused until it expires.
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, LaunchOptions, Page } from "playwright-core";
import { config } from "../../config.js";

export interface BrokerBayPaths {
  dataDir: string;
  statePath: string;
  debugDir: string;
  discoveryDir: string;
}

export function brokerbayPaths(): BrokerBayPaths {
  const dataDir = path.resolve(config().BROKERBAY_DATA_DIR);
  return {
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    debugDir: path.join(dataDir, "debug"),
    discoveryDir: path.join(dataDir, "discovery"),
  };
}

export function hasSavedLogin(): boolean {
  return existsSync(brokerbayPaths().statePath);
}

/** Browser launch options: explicit executable, else a channel ("chrome" on macOS by default). */
export function browserLaunchOptions(headless: boolean, platform = process.platform): LaunchOptions {
  const c = config();
  const opts: LaunchOptions = { headless, args: ["--disable-dev-shm-usage"] };
  if (platform === "linux") opts.args!.push("--no-sandbox");
  if (c.BROWSER_EXECUTABLE_PATH) opts.executablePath = c.BROWSER_EXECUTABLE_PATH;
  else if (c.BROWSER_CHANNEL) opts.channel = c.BROWSER_CHANNEL;
  else if (platform === "darwin") opts.channel = "chrome";
  return opts;
}

/** True when a URL is a sign-in / SSO page rather than the BrokerBay app. */
export function isLoginUrl(url: string, pattern = config().BROKERBAY_LOGIN_URL_PATTERN): boolean {
  try {
    const u = new URL(url);
    return new RegExp(pattern, "i").test(`${u.hostname}${u.pathname}`);
  } catch {
    return false;
  }
}

export async function saveStorageState(context: BrowserContext, statePath = brokerbayPaths().statePath): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await context.storageState({ path: statePath, indexedDB: true });
  await fs.chmod(statePath, 0o600).catch(() => {});
}

export interface OpenOptions {
  headless?: boolean;
  /** Load the saved login (default true). */
  useSavedLogin?: boolean;
  recordHarPath?: string;
}

export async function openBrowserContext(opts: OpenOptions = {}): Promise<{ browser: Browser; context: BrowserContext }> {
  const c = config();
  const { chromium } = await import("playwright-core");
  const headless = opts.headless ?? c.BROWSER_HEADLESS === "true";
  let browser: Browser;
  try {
    browser = await chromium.launch(browserLaunchOptions(headless));
  } catch (err) {
    throw new Error(
      `Could not start the browser (${(err as Error).message.split("\n")[0]}). On a Mac install Google Chrome, or set BROWSER_EXECUTABLE_PATH.`,
    );
  }
  const statePath = brokerbayPaths().statePath;
  const context = await browser.newContext({
    storageState: opts.useSavedLogin !== false && existsSync(statePath) ? statePath : undefined,
    viewport: { width: 1360, height: 900 },
    timezoneId: c.TZ,
    locale: "en-CA",
    recordHar: opts.recordHarPath ? { path: opts.recordHarPath, content: "embed", mode: "full" } : undefined,
  });
  return { browser, context };
}

class Mutex {
  private chain: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/**
 * Long-lived session used by the bot: one browser, one page, every operation
 * serialized (the "sequential queue, one browser" rule).
 */
export class BrokerBaySession {
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private current: Page | undefined;
  readonly lock = new Mutex();

  async page(): Promise<Page> {
    if (this.current && !this.current.isClosed()) return this.current;
    const opened = await openBrowserContext();
    this.browser = opened.browser;
    this.context = opened.context;
    this.current = await this.context.newPage();
    this.current.setDefaultTimeout(15_000);
    this.current.setDefaultNavigationTimeout(45_000);
    return this.current;
  }

  /** Drop the browser so the next call reloads the saved login from disk (after a fresh `brokerbay:login`). */
  async reset(): Promise<void> {
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    this.browser = undefined;
    this.context = undefined;
    this.current = undefined;
  }

  /** Screenshot + HTML for a failed step. Returns the file stem. */
  async dump(step: string): Promise<string> {
    try {
      const page = await this.page();
      const dir = brokerbayPaths().debugDir;
      await fs.mkdir(dir, { recursive: true });
      const base = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${step}`);
      await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
      await fs.writeFile(`${base}.html`, await page.content()).catch(() => {});
      return base;
    } catch {
      return "(no screenshot)";
    }
  }
}

let shared: BrokerBaySession | undefined;
export function sharedBrokerBaySession(): BrokerBaySession {
  if (!shared) shared = new BrokerBaySession();
  return shared;
}
