import { describe, expect, it } from "vitest";
import { ageText, renderTourSummaryHtml, renderTourSummaryText } from "./summary.js";
import type { BrokerbayListingRow, ShowingRequest } from "../db/schema.js";

const start = new Date("2026-11-28T18:00:00Z"); // 1:00 PM Toronto
const row = (over: Partial<ShowingRequest>): ShowingRequest =>
  ({
    id: "r",
    propertyAddress: "12 Main St, Vaughan",
    mlsNumber: "N1234567",
    listingRef: "L1",
    startsAt: start,
    endsAt: new Date(start.getTime() + 30 * 60_000),
    travelMinutesFromPrev: 18,
    status: "requested",
    instructions: null,
    error: null,
    ...over,
  }) as ShowingRequest;

const listing = {
  ref: "L1",
  listPrice: 1249000,
  yearBuilt: 2004,
  approximateAge: null,
  size: "2000-2500 sqft",
  bedrooms: "4",
  bathrooms: "3",
  listingAgent: "Jane <Doe>",
  listingAgentPhone: "416-555-0101",
  accessInstructions: "Lockbox on front door & remove shoes",
  showingInstructions: null,
} as unknown as BrokerbayListingRow;

const input = {
  tour: { clientName: "the smiths", windowStart: start, origin: "8600 Keele St", totalDriveMinutes: 18 },
  rows: [row({}), row({ id: "r2", listingRef: "L2", propertyAddress: "9 Bay St", startsAt: new Date(start.getTime() + 45 * 60_000), endsAt: new Date(start.getTime() + 75 * 60_000), status: "confirmed" })],
  listings: new Map([["L1", listing]]),
  timeZone: "America/Toronto",
  now: new Date("2026-11-22T12:00:00Z"),
};

describe("tour summary", () => {
  it("leads with the client name and shows each stop's facts", () => {
    const text = renderTourSummaryText(input);
    expect(text.split("\n")[0]).toMatch(/^🏠 THE SMITHS — Sat, Nov\.? 28/);
    expect(text).toContain("1) 1:00 p.m.–1:30 p.m. · 12 Main St, Vaughan (N1234567)");
    expect(text).toContain("$1,249,000 · built 2004 (22 yrs) · 2000-2500 sqft · 4 bd · 3 ba");
    expect(text).toContain("Access: Lockbox on front door & remove shoes");
    expect(text).toContain("Listing agent: Jane <Doe> · 416-555-0101");
    expect(text).toContain("18 min drive from start");
    expect(text).toContain("⏳ pending approval");
    expect(text).toContain("✅ confirmed");
    expect(text).toContain("Access: (not on the listing yet)"); // stop 2 has no cached listing
  });

  it("escapes HTML and bolds the client name", () => {
    const html = renderTourSummaryHtml(input);
    expect(html).toContain("<b>THE SMITHS</b>");
    expect(html).toContain("Jane &lt;Doe&gt;");
    expect(html).toContain("&amp; remove shoes");
  });

  it("falls back to the age range when the year isn't published", () => {
    expect(ageText({ yearBuilt: null, approximateAge: "6-15" })).toBe("age 6-15 yrs");
    expect(ageText(undefined)).toBeNull();
  });
});
