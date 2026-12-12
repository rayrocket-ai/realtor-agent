/**
 * One shared, always-on browser for everything BrokerBay. It uses a persistent
 * Chromium profile (BROKERBAY_DATA_DIR/profile), so BrokerBay and Honeywell
 * keep treating it as the same trusted device, and it signs itself back in
 * when needed (login.ts). A storage-state copy (state.json) is kept as a backup.
 */
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { BrowserContext, LaunchOptions, Page } from "playwright-core";
import { config } from "../../config.js";

export interface BrokerBayPaths {
  dataDir: string;
  profileDir: string;
  statePath: string;
  debugDir: string;
  discoveryDir: string;
}

export function brokerbayPaths(): BrokerBayPaths {
  const dataDir = path.resolve(config().BROKERBAY_DATA_DIR);
  return {
    dataDir,
    profileDir: path.join(dataDir, "profile"),
    statePath: path.join(dataDir, "state.json"),
    debugDir: path.join(dataDir, "debug"),
    discoveryDir: path.join(dataDir, "discovery"),
  };
}

/** A signed-in browser profile exists (or auto sign-in is configured). */
export function hasSavedLogin(): boolean {
  const p = brokerbayPaths();
  return existsSync(p.profileDir) || existsSync(p.statePath) || config().brokerbayAutoLogin;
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
  recordHarPath?: string;
  /** Profile directory (default: the bot's own profile). */
  profileDir?: string;
}

/** Launch Chromium on the persistent BrokerBay profile. Only one process can hold a profile at a time. */
export async function openPersistentContext(opts: OpenOptions = {}): Promise<BrowserContext> {
  const c = config();
  const { chromium } = await import("playwright-core");
  const profileDir = opts.profileDir ?? brokerbayPaths().profileDir;
  await fs.mkdir(profileDir, { recursive: true });
  await fs.chmod(profileDir, 0o700).catch(() => {});
  try {
    return await chromium.launchPersistentContext(profileDir, {
      ...browserLaunchOptions(opts.headless ?? c.BROWSER_HEADLESS === "true"),
      viewport: { width: 1360, height: 900 },
      timezoneId: c.TZ,
      locale: "en-CA",
      recordHar: opts.recordHarPath ? { path: opts.recordHarPath, content: "embed", mode: "full" } : undefined,
    });
  } catch (err) {
    const msg = (err as Error).message.split("\n")[0] ?? "";
    if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(msg)) {
      throw new Error("The BrokerBay browser profile is in use by the running bot. Stop the bot first, or use the bot itself.");
    }
    throw new Error(`Could not start the browser (${msg}). On a Mac install Google Chrome, or set BROWSER_EXECUTABLE_PATH.`);
  }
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

/** The bot's long-lived session: one browser, one page, one thing at a time. */
export class BrokerBaySession {
  private context: BrowserContext | undefined;
  private current: Page | undefined;
  readonly lock = new Mutex();

  constructor(private readonly opts: { profileDir?: string; onContext?: (ctx: BrowserContext) => Promise<void> } = {}) {}

  async page(): Promise<Page> {
    if (this.current && !this.current.isClosed()) return this.current;
    if (!this.context) {
      this.context = await openPersistentContext({ profileDir: this.opts.profileDir });
      await this.opts.onContext?.(this.context);
    }
    this.current = this.context.pages()[0] ?? (await this.context.newPage());
    this.current.setDefaultTimeout(15_000);
    this.current.setDefaultNavigationTimeout(45_000);
    return this.current;
  }

  /** Save a storage-state backup after a successful sign-in. */
  async backup(): Promise<void> {
    if (this.context) await saveStorageState(this.context).catch(() => {});
  }

  async reset(): Promise<void> {
    await this.context?.close().catch(() => {});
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
