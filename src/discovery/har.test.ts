import { describe, expect, it } from "vitest";
import {
  authHeaderNames,
  catalogue,
  cookieNames,
  flowAt,
  isApiCall,
  redact,
  renderMarkdown,
  shapeOf,
  templatePath,
  type Har,
  type HarEntry,
} from "./har.js";

const HOSTS = ["brokerbay.com"];

function entry(over: Partial<HarEntry> & { url: string; method?: string; at?: string; reqBody?: unknown; resBody?: unknown; status?: number; type?: string }): HarEntry {
  return {
    startedDateTime: over.at ?? "2026-11-22T15:00:10.000Z",
    _resourceType: over.type ?? "fetch",
    request: {
      method: over.method ?? "GET",
      url: over.url,
      headers: [
        { name: "Authorization", value: "Bearer eyJhbGciOi.secretpayload.sig" },
        { name: "Cookie", value: "bb_session=abc123; _ga=GA1.2" },
        { name: "Accept", value: "application/json" },
      ],
      postData: over.reqBody === undefined ? undefined : { mimeType: "application/json", text: JSON.stringify(over.reqBody) },
    },
    response: {
      status: over.status ?? 200,
      headers: [{ name: "Set-Cookie", value: "bb_session=rotated" }],
      content: { mimeType: "application/json", text: over.resBody === undefined ? undefined : JSON.stringify(over.resBody) },
    },
  };
}

const har: Har = {
  log: {
    entries: [
      entry({
        url: "https://api.brokerbay.com/v2/listings/5f1e2d3c4b5a69788796a5b4/availability?date=2026-11-28",
        resBody: { slots: [{ start: "13:00", available: true }], listingAgent: { name: "Jane Doe", phone: "416-555-0101", email: "jane@realty.ca" } },
      }),
      entry({
        url: "https://api.brokerbay.com/v2/listings/6a1e2d3c4b5a69788796a5b4/availability?date=2026-11-29",
        resBody: { slots: [] },
      }),
      entry({
        url: "https://api.brokerbay.com/v2/appointments",
        method: "POST",
        at: "2026-11-22T15:02:00.000Z",
        reqBody: { listingId: "x", start: "2026-11-28T18:00:00Z", duration: 30, type: "buyer_broker", accessToken: "zzz" },
        resBody: { id: 991, status: "pending" },
      }),
      entry({ url: "https://app.brokerbay.com/static/app.js", type: "script", resBody: undefined }),
      entry({ url: "https://www.google-analytics.com/collect", resBody: { ok: 1 } }),
    ],
  },
};

const flows = [
  { flow: "search_listing", startedAt: "2026-11-22T15:00:00.000Z", endedAt: "2026-11-22T15:01:00.000Z" },
  { flow: "book_showing", startedAt: "2026-11-22T15:01:30.000Z", endedAt: "2026-11-22T15:03:00.000Z" },
];

describe("templatePath", () => {
  it("replaces ids, uuids, object ids, and MLS numbers", () => {
    expect(templatePath("/v2/listings/5f1e2d3c4b5a69788796a5b4/availability")).toBe("/v2/listings/:id/availability");
    expect(templatePath("/api/showings/12345")).toBe("/api/showings/:id");
    expect(templatePath("/api/x/3fa85f64-5717-4562-b3fc-2c963f66afa6")).toBe("/api/x/:id");
    expect(templatePath("/api/mls/N1234567")).toBe("/api/mls/:id");
    expect(templatePath("/api/showings/upcoming")).toBe("/api/showings/upcoming");
  });
});

describe("isApiCall", () => {
  it("keeps BrokerBay JSON fetches and drops scripts and third parties", () => {
    const [a, , , script, ga] = har.log.entries;
    expect(isApiCall(a!, HOSTS)).toBe(true);
    expect(isApiCall(script!, HOSTS)).toBe(false);
    expect(isApiCall(ga!, HOSTS)).toBe(false);
  });
});

describe("credential handling", () => {
  it("records header and cookie names, never values", () => {
    const headers = har.log.entries[0]!.request.headers;
    expect(authHeaderNames(headers)).toEqual(["authorization", "cookie"]);
    expect(cookieNames(headers)).toEqual(["_ga", "bb_session"]);
  });

  it("redacts secrets, emails, phones, and JWTs", () => {
    const out = JSON.stringify(
      redact({ accessToken: "zzz", note: "call 416-555-0101 or jane@realty.ca", t: "eyJabc.def.ghi", nested: { password: "x", status: "pending" } }),
    );
    expect(out).not.toMatch(/zzz|416-555|jane@|eyJabc/);
    expect(out).toContain("pending");
    expect(out).toContain("[redacted]");
  });

  it("masks names, contact details, addresses, and lockbox info even in local samples", () => {
    const out = JSON.stringify(
      redact({ agent: { name: "Jane Doe", firstName: "Jane", mobile: "4165550101" }, listingAddress: "12 Main St", lockboxCode: "4321", status: "pending", showingCount: 3 }),
    );
    expect(out).not.toMatch(/Jane|4165550101|12 Main|4321/);
    expect(out).toContain("pending");
    expect(out).toContain("3");
  });
});

describe("shapeOf", () => {
  it("describes keys and types", () => {
    expect(shapeOf({ a: 1, b: ["x"], c: { d: null } })).toEqual({
      type: "object",
      keys: {
        a: { type: "number" },
        b: { type: "array", items: { type: "string" } },
        c: { type: "object", keys: { d: { type: "null" } } },
      },
    });
  });
});

describe("catalogue + renderMarkdown", () => {
  const eps = catalogue(har, flows, HOSTS);

  it("groups calls by templated endpoint and assigns flows by time", () => {
    expect(eps.map((e) => `${e.method} ${e.pathTemplate}`)).toEqual([
      "POST /v2/appointments",
      "GET /v2/listings/:id/availability",
    ]);
    const avail = eps.find((e) => e.pathTemplate.endsWith("availability"))!;
    expect(avail.count).toBe(2);
    expect(avail.queryParams).toEqual(["date"]);
    expect(avail.flows).toEqual(["search_listing"]);
    expect(eps[0]!.flows).toEqual(["book_showing"]);
    expect(flowAt("2026-11-22T15:05:00Z", flows)).toBeNull();
  });

  it("produces a doc with shapes only and no secrets or personal data", () => {
    const md = renderMarkdown(eps, { recordedAt: "2026-11-22", flows });
    expect(md).toContain("### POST /v2/appointments");
    expect(md).toContain("duration: number");
    expect(md).toContain("Credential headers sent: `authorization`, `cookie`");
    for (const leak of ["abc123", "eyJhbGciOi", "Jane Doe", "416-555-0101", "jane@realty.ca", "zzz", "rotated"]) {
      expect(md).not.toContain(leak);
    }
  });
});
