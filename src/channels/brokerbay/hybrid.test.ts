import { describe, expect, it } from "vitest";
import { HybridBrokerBayClient } from "./hybrid.js";
import { MockBrokerBayClient } from "./mock.js";
import { BrokerBayNotDiscovered, BrokerBaySessionExpired } from "./errors.js";
import type { BrokerBayClient } from "./client.js";

const undiscovered = new Proxy({} as BrokerBayClient, {
  get: (_t, prop) => async () => {
    throw new BrokerBayNotDiscovered(String(prop));
  },
});

describe("HybridBrokerBayClient", () => {
  it("falls back to the UI client when the API operation isn't mapped yet", async () => {
    const ui = new MockBrokerBayClient();
    const hybrid = new HybridBrokerBayClient(undiscovered, ui);
    const [l] = await hybrid.findListing("N1234567");
    expect(l?.mlsNumber).toBe("N1234567");
    await expect(hybrid.bookTour({ name: null, stops: [] })).rejects.toBeInstanceOf(BrokerBayNotDiscovered);
  });

  it("does not hide an expired session behind the fallback", async () => {
    const api = new MockBrokerBayClient();
    api.expired = true;
    const hybrid = new HybridBrokerBayClient(api, new MockBrokerBayClient());
    await expect(hybrid.findListing("N1234567")).rejects.toBeInstanceOf(BrokerBaySessionExpired);
  });
});
