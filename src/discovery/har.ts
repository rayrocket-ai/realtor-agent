/**
 * Pure helpers for turning a BrokerBay discovery recording (HAR + flow
 * markers) into an endpoint catalogue. Nothing here keeps secrets: header and
 * cookie VALUES are dropped, JSON bodies are reduced to shapes (keys + types),
 * and the redacted samples mask anything that looks like a token, email, or
 * phone number.
 */

export interface HarHeader {
  name: string;
  value: string;
}
export interface HarEntry {
  startedDateTime: string;
  _resourceType?: string;
  request: {
    method: string;
    url: string;
    headers: HarHeader[];
    queryString?: Array<{ name: string; value: string }>;
    postData?: { mimeType?: string; text?: string };
  };
  response: {
    status: number;
    headers: HarHeader[];
    content?: { mimeType?: string; text?: string; encoding?: string };
  };
}
export interface Har {
  log: { entries: HarEntry[] };
}

export interface FlowMarker {
  flow: string;
  startedAt: string;
  endedAt: string;
}

export interface EndpointCall {
  flow: string | null;
  status: number;
  requestShape: Shape | null;
  responseShape: Shape | null;
  requestSample: unknown;
  responseSample: unknown;
}

export interface Endpoint {
  method: string;
  host: string;
  pathTemplate: string;
  queryParams: string[];
  flows: string[];
  statuses: number[];
  authHeaders: string[];
  cookieNames: string[];
  requestShape: Shape | null;
  responseShape: Shape | null;
  requestSample: unknown;
  responseSample: unknown;
  count: number;
}

export type Shape =
  | { type: "string" | "number" | "boolean" | "null" | "unknown" }
  | { type: "array"; items: Shape | null }
  | { type: "object"; keys: Record<string, Shape> };

const ID_SEGMENT = [
  /^\d+$/, // numeric
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^[0-9a-f]{24}$/i, // mongo object id
  /^[0-9a-f]{16,}$/i, // long hex
  /^[A-Z]\d{7,8}$/, // MLS number
  /^[A-Za-z0-9_-]{20,}$/, // opaque ids / slugs with entropy
];

/** Replace id-like path segments with :id so calls group by endpoint. */
export function templatePath(pathname: string): string {
  return pathname
    .split("/")
    .map((seg) => (seg && ID_SEGMENT.some((re) => re.test(decodeURIComponent(seg))) ? ":id" : seg))
    .join("/");
}

/** Header names that carry credentials or session state; their values are never kept. */
const SENSITIVE_HEADER = /^(authorization|cookie|set-cookie|x-.*(token|auth|csrf|xsrf|session|key).*|proxy-authorization)$/i;
const SENSITIVE_KEY = /(token|secret|password|passwd|pwd|auth|session|cookie|jwt|bearer|signature|apikey|api_key|otp|mfa|credential)/i;
/** Keys whose string values are personal or access details: masked even in local samples. */
const PERSONAL_KEY = /(name|email|phone|mobile|cell|address|street|notes?)$|lockbox|combo|accesscode|keycode|gatecode|alarm/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g;
const JWTISH = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\b/g;

export function authHeaderNames(headers: HarHeader[]): string[] {
  return [...new Set(headers.filter((h) => SENSITIVE_HEADER.test(h.name)).map((h) => h.name.toLowerCase()))].sort();
}

export function cookieNames(headers: HarHeader[]): string[] {
  const cookie = headers.find((h) => h.name.toLowerCase() === "cookie")?.value ?? "";
  return [
    ...new Set(
      cookie
        .split(";")
        .map((c) => c.split("=")[0]!.trim())
        .filter(Boolean),
    ),
  ].sort();
}

export function shapeOf(value: unknown, depth = 0): Shape {
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    if (depth > 6) return { type: "array", items: null };
    return { type: "array", items: value.length ? mergeShapes(value.slice(0, 5).map((v) => shapeOf(v, depth + 1))) : null };
  }
  switch (typeof value) {
    case "string":
      return { type: "string" };
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "object": {
      if (depth > 6) return { type: "unknown" };
      const keys: Record<string, Shape> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) keys[k] = shapeOf(v, depth + 1);
      return { type: "object", keys };
    }
    default:
      return { type: "unknown" };
  }
}

function mergeShapes(shapes: Shape[]): Shape | null {
  if (!shapes.length) return null;
  const first = shapes[0]!;
  if (first.type === "object") {
    const keys: Record<string, Shape> = {};
    for (const s of shapes) {
      if (s.type !== "object") continue;
      for (const [k, v] of Object.entries(s.keys)) keys[k] = keys[k] ?? v;
    }
    return { type: "object", keys };
  }
  return first;
}

/** Deep copy with secrets removed and personal details masked. Keeps structure and enum-like values. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "…";
  if (Array.isArray(value)) return value.slice(0, 2).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k)
        ? "[redacted]"
        : typeof v === "string" && PERSONAL_KEY.test(k.replace(/[-\s]/g, ""))
          ? `[${k}]`
          : redact(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") {
    return value.replace(JWTISH, "[jwt]").replace(EMAIL, "[email]").replace(PHONE, "[phone]").slice(0, 120);
  }
  return value;
}

function parseJson(text: string | undefined, encoding?: string): unknown {
  if (!text) return undefined;
  try {
    const raw = encoding === "base64" ? Buffer.from(text, "base64").toString("utf8") : text;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function hostMatches(host: string, apiHosts: string[]): boolean {
  return apiHosts.some((h) => host === h || host.endsWith(`.${h}`));
}

/** Is this HAR entry one of BrokerBay's own JSON/API calls (not a page, script, image, or analytics)? */
export function isApiCall(entry: HarEntry, apiHosts: string[]): boolean {
  let url: URL;
  try {
    url = new URL(entry.request.url);
  } catch {
    return false;
  }
  if (!hostMatches(url.hostname, apiHosts)) return false;
  const type = entry._resourceType?.toLowerCase();
  if (type && type !== "xhr" && type !== "fetch") return false;
  const mime = (entry.response.content?.mimeType ?? "").toLowerCase();
  return mime.includes("json") || /\/(api|graphql|v\d+)\b/i.test(url.pathname);
}

export function flowAt(time: string, flows: FlowMarker[]): string | null {
  const t = Date.parse(time);
  return flows.find((f) => t >= Date.parse(f.startedAt) && t <= Date.parse(f.endedAt))?.flow ?? null;
}

/** Group a recording's API calls into endpoints. */
export function catalogue(har: Har, flows: FlowMarker[], apiHosts: string[]): Endpoint[] {
  const byKey = new Map<string, Endpoint>();
  for (const entry of har.log.entries) {
    if (!isApiCall(entry, apiHosts)) continue;
    const url = new URL(entry.request.url);
    const method = entry.request.method.toUpperCase();
    // GraphQL: split by operation name so different queries don't collapse.
    const reqJson = parseJson(entry.request.postData?.text);
    const opName =
      reqJson && typeof reqJson === "object" && !Array.isArray(reqJson) && typeof (reqJson as { operationName?: unknown }).operationName === "string"
        ? `#${(reqJson as { operationName: string }).operationName}`
        : "";
    const pathTemplate = templatePath(url.pathname) + opName;
    const key = `${method} ${url.hostname}${pathTemplate}`;
    const resJson = parseJson(entry.response.content?.text, entry.response.content?.encoding);
    const flow = flowAt(entry.startedDateTime, flows);
    let ep = byKey.get(key);
    if (!ep) {
      ep = {
        method,
        host: url.hostname,
        pathTemplate,
        queryParams: [],
        flows: [],
        statuses: [],
        authHeaders: [],
        cookieNames: [],
        requestShape: null,
        responseShape: null,
        requestSample: undefined,
        responseSample: undefined,
        count: 0,
      };
      byKey.set(key, ep);
    }
    ep.count++;
    for (const q of entry.request.queryString ?? [...url.searchParams.keys()].map((name) => ({ name, value: "" }))) {
      if (!ep.queryParams.includes(q.name)) ep.queryParams.push(q.name);
    }
    if (flow && !ep.flows.includes(flow)) ep.flows.push(flow);
    if (!ep.statuses.includes(entry.response.status)) ep.statuses.push(entry.response.status);
    for (const h of authHeaderNames(entry.request.headers)) if (!ep.authHeaders.includes(h)) ep.authHeaders.push(h);
    for (const c of cookieNames(entry.request.headers)) if (!ep.cookieNames.includes(c)) ep.cookieNames.push(c);
    if (reqJson !== undefined && !ep.requestShape) {
      ep.requestShape = shapeOf(reqJson);
      ep.requestSample = redact(reqJson);
    }
    if (resJson !== undefined && (!ep.responseShape || entry.response.status < 300)) {
      ep.responseShape = shapeOf(resJson);
      ep.responseSample = redact(resJson);
    }
  }
  return [...byKey.values()].sort(
    (a, b) => (a.flows[0] ?? "~").localeCompare(b.flows[0] ?? "~") || a.pathTemplate.localeCompare(b.pathTemplate),
  );
}

export function renderShape(shape: Shape | null, indent = ""): string {
  if (!shape) return `${indent}(empty)`;
  if (shape.type === "object") {
    const entries = Object.entries(shape.keys);
    if (!entries.length) return `${indent}{}`;
    return entries
      .map(([k, v]) =>
        v.type === "object" || (v.type === "array" && v.items?.type === "object")
          ? `${indent}${k}: ${v.type === "array" ? "array of" : "object"}\n${renderShape(v.type === "array" ? v.items : v, `${indent}  `)}`
          : `${indent}${k}: ${v.type === "array" ? `array of ${v.items?.type ?? "unknown"}` : v.type}`,
      )
      .join("\n");
  }
  if (shape.type === "array") return `${indent}array of\n${renderShape(shape.items, `${indent}  `)}`;
  return `${indent}${shape.type}`;
}

/** Markdown catalogue: shapes and names only, safe to commit and to send to Claude. */
export function renderMarkdown(endpoints: Endpoint[], meta: { recordedAt: string; flows: FlowMarker[] }): string {
  const lines = [
    "# BrokerBay internal API (from a discovery recording)",
    "",
    `Recorded ${meta.recordedAt}. Generated by \`npm run brokerbay:analyze\`. Shapes only: no header, cookie, or field values.`,
    "",
    "## Flows recorded",
    ...meta.flows.map((f) => `- ${f.flow} (${f.startedAt} → ${f.endedAt})`),
    "",
    `## Endpoints (${endpoints.length})`,
  ];
  for (const ep of endpoints) {
    lines.push(
      "",
      `### ${ep.method} ${ep.pathTemplate}`,
      "",
      `- Host: \`${ep.host}\` · calls: ${ep.count} · status: ${ep.statuses.sort().join(", ")}`,
      `- Flows: ${ep.flows.length ? ep.flows.join(", ") : "(outside a marked flow)"}`,
      ep.queryParams.length ? `- Query params: ${ep.queryParams.map((q) => `\`${q}\``).join(", ")}` : "",
      ep.authHeaders.length ? `- Credential headers sent: ${ep.authHeaders.map((h) => `\`${h}\``).join(", ")}` : "",
      ep.cookieNames.length ? `- Cookies sent: ${ep.cookieNames.map((h) => `\`${h}\``).join(", ")}` : "",
      "",
      "Request body:",
      "```",
      renderShape(ep.requestShape),
      "```",
      "Response body:",
      "```",
      renderShape(ep.responseShape),
      "```",
    );
  }
  return lines.filter((l, i, arr) => !(l === "" && arr[i - 1] === "")).join("\n") + "\n";
}
