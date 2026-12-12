import { describe, expect, it } from "vitest";
import { digestJson, extractShowings, normalizeStatus } from "./extract.js";

describe("extractShowings", () => {
  it("finds showings in a typical REST list", () => {
    const json = {
      data: {
        total: 2,
        appointments: [
          {
            _id: "a1",
            startTime: "2026-12-14T18:00:00.000Z",
            endTime: "2026-12-14T18:30:00.000Z",
            status: "CONFIRMED",
            listing: { _id: "L9", mlsNumber: "N12345678", address: { full: "33 Valleyford Avenue, Richmond Hill" } },
            showingAgent: { firstName: "Kirby", lastName: "Chan", phone: "416-555-0199", email: "k@x.ca", brokerage: { name: "Homelife" } },
            instructions: "Lockbox on side door",
          },
          { _id: "a2", startTime: 1797357600000, status: "pending_approval", listing: { _id: "L10", address: { full: "258 Sunview Street #1718" } }, duration: 30 },
        ],
      },
    };
    const s = extractShowings(json);
    expect(s).toHaveLength(2);
    expect(s[0]).toMatchObject({
      ref: "a1",
      listingRef: "L9",
      mlsNumber: "N12345678",
      address: "33 Valleyford Avenue, Richmond Hill",
      status: "confirmed",
      durationMin: 30,
      agentName: "Kirby Chan",
      agentPhone: "416-555-0199",
      agentEmail: "k@x.ca",
      agentBrokerage: "Homelife",
      accessInstructions: "Lockbox on side door",
    });
    expect(s[1]).toMatchObject({ ref: "a2", status: "requested", durationMin: 30, address: "258 Sunview Street #1718" });
  });

  it("builds addresses from street parts and ignores non-showing arrays", () => {
    const json = {
      notifications: [{ id: 1, text: "hello" }],
      rows: [{ id: 7, date: "2026-12-15T15:00:00Z", state: "Cancelled", streetNumber: "12", streetName: "Main", streetSuffix: "St" }],
    };
    const s = extractShowings(json);
    expect(s).toEqual([expect.objectContaining({ ref: "7", address: "12 Main St", status: "cancelled" })]);
    expect(extractShowings({ items: [{ id: 1, name: "x" }] })).toEqual([]);
  });

  it("normalizes BrokerBay-style statuses", () => {
    expect(normalizeStatus("Awaiting Approval")).toBe("requested");
    expect(normalizeStatus("DENIED")).toBe("declined");
    expect(normalizeStatus("Booked")).toBe("confirmed");
    expect(normalizeStatus("weird")).toBeNull();
  });
});

describe("digestJson", () => {
  it("drops images and secrets, samples long lists, truncates", () => {
    const d = digestJson({ token: "t", photo: "x.jpg", list: Array.from({ length: 20 }, (_, i) => ({ i, url: "https://x" })), note: "a".repeat(300) });
    expect(d).not.toContain("token");
    expect(d).not.toContain("photo");
    expect(d).toContain("…(8 more)");
    expect(d).toContain("[link]");
    expect(d.length).toBeLessThan(2000);
    expect(digestJson({ rows: Array.from({ length: 12 }, () => "x".repeat(150)) }, 500)).toMatch(/truncated\)$/);
  });
});
