/**
 * Read BrokerBay's own data instead of scraping its screens. When the app opens
 * a page it loads JSON; these pure helpers find the showings inside whatever
 * shape that JSON has (by looking for objects with a date, an address and a
 * status), and compact any payload into a short digest the agent can read.
 * Exact field mapping can replace the heuristics once the discovery recording exists.
 */
import type { ShowingStatus } from "./client.js";

export interface ExtractedShowing {
  ref: string | null;
  listingRef: string | null;
  mlsNumber: string | null;
  address: string;
  startsAt: Date;
  endsAt: Date | null;
  durationMin: number | null;
  status: ShowingStatus | null;
  rawStatus: string | null;
  agentName: string | null;
  agentBrokerage: string | null;
  agentPhone: string | null;
  agentEmail: string | null;
  accessInstructions: string | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Flatten nested keys to dotted paths (depth-limited). */
export function flatten(o: Obj, prefix = "", depth = 0, out: Record<string, unknown> = {}): Record<string, unknown> {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isObj(v) && depth < 3) flatten(v, key, depth + 1, out);
    else out[key] = v;
  }
  return out;
}

function toDate(v: unknown): Date | null {
  let d: Date | null = null;
  if (typeof v === "number") d = new Date(v > 1e12 ? v : v > 1e9 ? v * 1000 : NaN);
  else if (typeof v === "string" && /\d{4}-\d{2}-\d{2}|\d{10,13}/.test(v)) d = new Date(/^\d{10,13}$/.test(v) ? Number(v) * (v.length === 10 ? 1000 : 1) : v);
  if (!d || Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  return y >= 2000 && y <= 2100 ? d : null;
}

const START_KEY = /(start|begin|scheduled|appointment|showing)?.*(date|time|at|start)$/i;
const NOT_START = /(created|updated|modified|deleted|expir|end|birth|last|confirmed_?at|requested_?at|sent)/i;

function pickString(flat: Record<string, unknown>, re: RegExp, not?: RegExp): string | null {
  for (const [k, v] of Object.entries(flat)) {
    if (typeof v === "string" && v.trim() && re.test(k) && !(not && not.test(k))) return v.trim();
  }
  return null;
}

export function normalizeStatus(raw: string | null): ShowingStatus | null {
  if (!raw) return null;
  if (/cancel/i.test(raw)) return "cancelled";
  if (/declin|deni|reject|refus/i.test(raw)) return "declined";
  if (/pend|request|await|wait|\bnew\b|queue|unconfirmed/i.test(raw)) return "requested";
  if (/confirm|approv|accept|booked|scheduled/i.test(raw)) return "confirmed";
  return null;
}

function addressOf(flat: Record<string, unknown>): string | null {
  const whole = pickString(flat, /(address|unparsed|street_?address|full_?address|location)(\.(full|formatted|line1|text|value))?$/i);
  if (whole && /\d/.test(whole) && /[a-z]/i.test(whole)) return whole;
  const num = pickString(flat, /street_?number$/i);
  const name = pickString(flat, /street_?name$/i);
  if (num && name) return `${num} ${name}${pickString(flat, /street_?suffix$/i) ? ` ${pickString(flat, /street_?suffix$/i)}` : ""}`;
  return null;
}

function showingFrom(o: Obj): ExtractedShowing | null {
  const flat = flatten(o);
  let startsAt: Date | null = null;
  for (const [k, v] of Object.entries(flat)) {
    if (!START_KEY.test(k) || NOT_START.test(k)) continue;
    startsAt = toDate(v);
    if (startsAt) break;
  }
  const address = addressOf(flat);
  if (!startsAt || !address) return null;
  const rawStatus = pickString(flat, /(^|\.)(status|state)$/i);
  let endsAt: Date | null = null;
  for (const [k, v] of Object.entries(flat)) if (/end/i.test(k) && !/(weekend|append|vendor)/i.test(k)) endsAt = endsAt ?? toDate(v);
  const durRaw = Object.entries(flat).find(([k, v]) => /duration|length/i.test(k) && typeof v === "number")?.[1] as number | undefined;
  const durationMin = durRaw != null ? (durRaw > 600 ? Math.round(durRaw / 60) : durRaw) : endsAt ? Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000) : null;
  const agentFirst = pickString(flat, /(agent|requester|booked_?by|showing_?agent|buyer_?agent|user).*first_?name$/i);
  const agentLast = pickString(flat, /(agent|requester|booked_?by|showing_?agent|buyer_?agent|user).*last_?name$/i);
  const agentFull = pickString(flat, /(agent|requester|booked_?by|showing_?agent|buyer_?agent|user)[^.]*\.?(full_?name|name|display_?name)$/i, /first|last|office|brokerage|company/i);
  const ref = typeof o._id === "string" || typeof o._id === "number" ? String(o._id) : o.id != null ? String(o.id) : pickString(flat, /^(showing|appointment)_?id$/i);
  const mls = Object.values(flat).find((v) => typeof v === "string" && /^[A-Z]\d{7,8}$/.test(v)) as string | undefined;
  return {
    ref,
    listingRef: pickString(flat, /listing.*(_id|\.id|id)$/i) ?? (flat["listing.id"] != null ? String(flat["listing.id"]) : null),
    mlsNumber: mls ?? pickString(flat, /(mls|listing_?number|listing_?id_?display)$/i),
    address,
    startsAt,
    endsAt,
    durationMin: durationMin && durationMin > 0 && durationMin <= 600 ? durationMin : null,
    status: normalizeStatus(rawStatus),
    rawStatus,
    agentName: agentFull ?? ([agentFirst, agentLast].filter(Boolean).join(" ") || null),
    agentBrokerage: pickString(flat, /(brokerage|office|company)[^.]*\.?(name)?$/i, /phone|email|address|id$/i),
    agentPhone: pickString(flat, /(phone|mobile|cell)/i),
    agentEmail: pickString(flat, /email/i),
    accessInstructions: pickString(flat, /(instruction|access|lockbox)/i, /id$|type$/i),
  };
}

/** All showing-like records in a payload: any array whose items mostly look like showings. */
export function extractShowings(json: unknown): ExtractedShowing[] {
  const out: ExtractedShowing[] = [];
  const walk = (v: unknown, depth: number) => {
    if (depth > 6) return;
    if (Array.isArray(v)) {
      const objs = v.filter(isObj);
      if (objs.length) {
        const found = objs.map(showingFrom).filter((x): x is ExtractedShowing => Boolean(x));
        if (found.length / objs.length >= 0.6) {
          out.push(...found);
          return;
        }
      }
      for (const item of v.slice(0, 50)) walk(item, depth + 1);
    } else if (isObj(v)) {
      for (const child of Object.values(v)) walk(child, depth + 1);
    }
  };
  walk(json, 0);
  const seen = new Set<string>();
  return out.filter((s) => {
    const k = s.ref ?? `${s.address}|${s.startsAt.toISOString()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const NOISE_KEY = /(image|photo|picture|avatar|thumbnail|logo|icon|html|svg|base64|signature|hash|etag|__v|token|secret|password|session|cookie|jwt)/i;

/** Compact a payload for the agent: drop images/secrets, shorten long text, sample long lists. */
export function digestJson(value: unknown, maxChars = 6_000): string {
  const shrink = (v: unknown, depth: number): unknown => {
    if (depth > 5) return "…";
    if (Array.isArray(v)) {
      const head = v.slice(0, 12).map((x) => shrink(x, depth + 1));
      return v.length > 12 ? [...head, `…(${v.length - 12} more)`] : head;
    }
    if (isObj(v)) {
      const out: Obj = {};
      for (const [k, x] of Object.entries(v)) {
        if (NOISE_KEY.test(k)) continue;
        if (x === null || x === "" || (Array.isArray(x) && !x.length)) continue;
        out[k] = shrink(x, depth + 1);
      }
      return out;
    }
    if (typeof v === "string") return /^https?:\/\//.test(v) ? "[link]" : v.length > 200 ? `${v.slice(0, 200)}…` : v;
    return v;
  };
  const text = JSON.stringify(shrink(value, 0));
  return text.length > maxChars ? `${text.slice(0, maxChars)}…(truncated)` : text;
}
