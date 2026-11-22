import { describe, expect, it } from "vitest";
import { inferSlotLength, loadSelectors, parseClockMinutes, slotsToWindows, DEFAULT_SELECTORS } from "./live.js";
import { parseMaxDurationMinutes, parseNoticeMinutes } from "./client.js";

describe("parseClockMinutes", () => {
  it("handles 12h and 24h labels", () => {
    expect(parseClockMinutes("2:30 PM")).toBe(14 * 60 + 30);
    expect(parseClockMinutes("12:00 AM")).toBe(0);
    expect(parseClockMinutes("12:15pm")).toBe(12 * 60 + 15);
    expect(parseClockMinutes("09:45")).toBe(9 * 60 + 45);
    expect(parseClockMinutes("Book now")).toBeNull();
  });
});

describe("slotsToWindows", () => {
  it("merges contiguous slots into windows in the office timezone", () => {
    const windows = slotsToWindows("2026-09-12", [540, 555, 570, 600, 615], 15, "America/Toronto");
    expect(windows).toHaveLength(2);
    // 9:00 EDT = 13:00Z
    expect(windows[0]!.start.toISOString()).toBe("2026-09-12T13:00:00.000Z");
    expect(windows[0]!.end.toISOString()).toBe("2026-09-12T13:45:00.000Z");
    expect(windows[1]!.start.toISOString()).toBe("2026-09-12T14:00:00.000Z");
    expect(windows[1]!.end.toISOString()).toBe("2026-09-12T14:30:00.000Z");
  });
});

describe("inferSlotLength", () => {
  it("picks the most common gap", () => {
    expect(inferSlotLength([540, 570, 600, 660])).toBe(30);
    expect(inferSlotLength([540])).toBe(15);
  });
});

describe("loadSelectors", () => {
  it("merges overrides onto the defaults", () => {
    const s = loadSelectors('{"bbSearch":"#search"}');
    expect(s.bbSearch).toBe("#search");
    expect(s.bbBookButton).toBe(DEFAULT_SELECTORS.bbBookButton);
  });
  it("rejects bad JSON loudly", () => {
    expect(() => loadSelectors("{nope")).toThrow(/BROKERBAY_SELECTORS_JSON/);
  });
});

describe("parseNoticeMinutes", () => {
  it("reads common notice phrasings", () => {
    expect(parseNoticeMinutes("24 hours notice required")).toBe(1440);
    expect(parseNoticeMinutes("Please give 2 hr notice")).toBe(120);
    expect(parseNoticeMinutes("1 day notice")).toBe(1440);
    expect(parseNoticeMinutes("Lockbox, go and show")).toBeNull();
  });
});

describe("parseMaxDurationMinutes", () => {
  it("reads a listing's maximum showing length", () => {
    expect(parseMaxDurationMinutes("Max showing duration: 45 min")).toBe(45);
    expect(parseMaxDurationMinutes("Showings are limited to 1 hour")).toBe(60);
    expect(parseMaxDurationMinutes("Lockbox, go and show")).toBeNull();
  });
});
