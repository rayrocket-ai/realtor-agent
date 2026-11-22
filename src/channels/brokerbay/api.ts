/**
 * BrokerBay's own JSON API, called from inside a signed-in BrokerBay tab so the
 * app's cookies, headers, and origin apply exactly as when Ray clicks.
 *
 * No endpoint is filled in yet on purpose: the operations get written from
 * docs/brokerbay-api.md once Ray has run the Phase 0 discovery recording
 * (`npm run brokerbay:record` + `npm run brokerbay:analyze`). Until then every
 * operation throws BrokerBayNotDiscovered and the hybrid client uses the UI.
 */
import { config } from "../../config.js";
import { BrokerBayNotDiscovered, BrokerBaySessionExpired } from "./errors.js";
import { isLoginUrl, sharedBrokerBaySession, type BrokerBaySession } from "./session.js";
import type {
  BrokerBayClient,
  BrokerBayListing,
  DayAvailability,
  LoginState,
  MyShowing,
  ShowingRequestInput,
  ShowingRequestOutcome,
  TourOutcome,
} from "./client.js";

export interface ApiResponse {
  status: number;
  url: string;
  json: unknown;
  text: string;
}

export class ApiBrokerBayClient implements BrokerBayClient {
  constructor(private readonly session: BrokerBaySession = sharedBrokerBaySession()) {}

  /**
   * fetch() inside the BrokerBay tab. Throws BrokerBaySessionExpired on 401/403
   * or when the call lands on a sign-in page.
   */
  async call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<ApiResponse> {
    return this.session.lock.run(async () => {
      const page = await this.session.page();
      if (!page.url().startsWith(config().BROKERBAY_URL)) {
        await page.goto(config().BROKERBAY_URL, { waitUntil: "domcontentloaded" });
      }
      if (isLoginUrl(page.url())) throw new BrokerBaySessionExpired();
      const res = await page.evaluate(
        async ({ method, url, body, headers }) => {
          const r = await fetch(url, {
            method,
            credentials: "include",
            headers: { Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
          const text = await r.text();
          return { status: r.status, url: r.url, text };
        },
        { method, url, body, headers },
      );
      if (res.status === 401 || res.status === 403 || isLoginUrl(res.url)) throw new BrokerBaySessionExpired();
      let json: unknown = null;
      try {
        json = JSON.parse(res.text);
      } catch {
        /* non-JSON */
      }
      return { ...res, json };
    });
  }

  async ensureLoggedIn(): Promise<LoginState> {
    throw new BrokerBayNotDiscovered("ensureLoggedIn");
  }
  async findListing(_query: string): Promise<BrokerBayListing[]> {
    throw new BrokerBayNotDiscovered("findListing");
  }
  async getAvailability(_listingRef: string, _date: string): Promise<DayAvailability> {
    throw new BrokerBayNotDiscovered("getAvailability");
  }
  async requestShowing(_input: ShowingRequestInput): Promise<ShowingRequestOutcome> {
    throw new BrokerBayNotDiscovered("requestShowing");
  }
  async cancelShowing(_ref: string): Promise<{ ok: boolean; message: string }> {
    throw new BrokerBayNotDiscovered("cancelShowing");
  }
  async listMyShowings(_from: Date, _to: Date): Promise<MyShowing[]> {
    throw new BrokerBayNotDiscovered("listMyShowings");
  }
  async bookTour(_input: { name: string | null; stops: ShowingRequestInput[] }): Promise<TourOutcome> {
    throw new BrokerBayNotDiscovered("bookTour");
  }
}
