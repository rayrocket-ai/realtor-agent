/**
 * Live BrokerBay client: BrokerBay's own API first (api.ts), the web UI when an
 * operation isn't mapped yet (live.ts). Both share one browser session.
 */
import { BrokerBayNotDiscovered } from "./errors.js";
import { ApiBrokerBayClient } from "./api.js";
import { UiBrokerBayClient } from "./live.js";
import { sharedBrokerBaySession } from "./session.js";
import type {
  BrokerBaySection,
  IncomingShowing,
  ListingSettings,
  ListingSettingsPatch,
  MyListing,
  SectionRead,
  ShowingResponse,
  BrokerBayClient,
  BrokerBayListing,
  DayAvailability,
  LoginState,
  MyShowing,
  ShowingRequestInput,
  ShowingRequestOutcome,
  TourOutcome,
} from "./client.js";

function call<T>(client: BrokerBayClient, name: keyof BrokerBayClient, ...args: unknown[]): Promise<T> {
  const fn = client[name] as unknown;
  if (typeof fn !== "function") return Promise.reject(new BrokerBayNotDiscovered(String(name)));
  return (fn as (...a: unknown[]) => Promise<T>).apply(client, args);
}

async function apiFirst<T>(api: () => Promise<T>, ui: () => Promise<T>): Promise<T> {
  try {
    return await api();
  } catch (err) {
    if (err instanceof BrokerBayNotDiscovered) return ui();
    throw err;
  }
}

export class HybridBrokerBayClient implements BrokerBayClient {
  constructor(
    private readonly api: BrokerBayClient,
    private readonly ui: BrokerBayClient,
  ) {}

  ensureLoggedIn(): Promise<LoginState> {
    return apiFirst(() => this.api.ensureLoggedIn(), () => this.ui.ensureLoggedIn());
  }
  findListing(query: string): Promise<BrokerBayListing[]> {
    return apiFirst(() => this.api.findListing(query), () => this.ui.findListing(query));
  }
  getAvailability(listingRef: string, date: string): Promise<DayAvailability> {
    return apiFirst(() => this.api.getAvailability(listingRef, date), () => this.ui.getAvailability(listingRef, date));
  }
  requestShowing(input: ShowingRequestInput): Promise<ShowingRequestOutcome> {
    return apiFirst(() => this.api.requestShowing(input), () => this.ui.requestShowing(input));
  }
  cancelShowing(ref: string, reason?: string): Promise<{ ok: boolean; message: string }> {
    return apiFirst(() => this.api.cancelShowing(ref, reason), () => this.ui.cancelShowing(ref, reason));
  }
  listMyShowings(from: Date, to: Date): Promise<MyShowing[]> {
    return apiFirst(() => this.api.listMyShowings(from, to), () => this.ui.listMyShowings(from, to));
  }
  readSection(section: BrokerBaySection): Promise<SectionRead> {
    return apiFirst(() => call(this.api, "readSection", section), () => call(this.ui, "readSection", section));
  }
  listIncomingShowings(from: Date, to: Date): Promise<IncomingShowing[]> {
    return apiFirst(() => call(this.api, "listIncomingShowings", from, to), () => call(this.ui, "listIncomingShowings", from, to));
  }
  listMyListings(): Promise<MyListing[]> {
    return apiFirst(() => call(this.api, "listMyListings"), () => call(this.ui, "listMyListings"));
  }
  getListingSettings(ref: string): Promise<ListingSettings> {
    return apiFirst(() => call(this.api, "getListingSettings", ref), () => call(this.ui, "getListingSettings", ref));
  }
  updateListingSettings(ref: string, patch: ListingSettingsPatch): Promise<{ ok: boolean; message: string }> {
    return apiFirst(() => call(this.api, "updateListingSettings", ref, patch), () => call(this.ui, "updateListingSettings", ref, patch));
  }
  respondToShowing(ref: string, r: ShowingResponse): Promise<{ ok: boolean; message: string }> {
    return apiFirst(() => call(this.api, "respondToShowing", ref, r), () => call(this.ui, "respondToShowing", ref, r));
  }
  capabilities(): { listingWrites: boolean } {
    return { listingWrites: Boolean(this.api.capabilities?.().listingWrites || this.ui.capabilities?.().listingWrites) };
  }
  /** Last automatic sign-in, for the dashboard. */
  get lastLogin(): unknown {
    return (this.ui as { lastLogin?: unknown }).lastLogin ?? null;
  }

  /** Native tours only come from the API; the caller books stop by stop when this throws. */
  async bookTour(input: { name: string | null; stops: ShowingRequestInput[] }): Promise<TourOutcome> {
    if (!this.api.bookTour) throw new BrokerBayNotDiscovered("bookTour");
    return this.api.bookTour(input);
  }
}

export function createHybridClient(): HybridBrokerBayClient {
  const session = sharedBrokerBaySession();
  return new HybridBrokerBayClient(new ApiBrokerBayClient(session), new UiBrokerBayClient(session));
}
