/**
 * Thin adapter around HighLevel's API: WhatsApp messages in and out, client
 * lookup, and notes. Every HighLevel request goes through `hl()`.
 */
import { config } from "../../config.js";

const BASE = "https://services.leadconnectorhq.com";
const V_CONVERSATIONS = "2021-04-15";
const V_CONTACTS = "2021-07-28";

export class HighLevelError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  /** The token is missing a permission (Settings > Private Integrations). */
  get missingPermission(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

async function hl<T>(method: "GET" | "POST", path: string, version: string, body?: unknown): Promise<T> {
  const c = config();
  if (!c.highLevelEnabled) throw new Error("HighLevel is not configured (HIGHLEVEL_API_TOKEN / HIGHLEVEL_LOCATION_ID missing)");
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${c.HIGHLEVEL_API_TOKEN}`,
      Version: version,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HighLevelError(res.status, `HighLevel ${method} ${path.split("?")[0]} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

/** HighLevel ids go into URLs, so anything else is refused. */
export function isHighLevelId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v);
}

// ---------- contacts ----------

export interface HighLevelContact {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
}

interface RawContact {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  contactName?: string | null;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
}

function toContact(r: RawContact): HighLevelContact {
  const name = [r.firstName, r.lastName].filter(Boolean).join(" ").trim() || r.contactName || r.name || "";
  return { id: r.id, name, phone: r.phone ?? null, email: r.email ?? null };
}

export async function getContact(id: string): Promise<HighLevelContact> {
  const res = await hl<{ contact: RawContact }>("GET", `/contacts/${encodeURIComponent(id)}`, V_CONTACTS);
  return toContact(res.contact);
}

/** Search clients by name, phone or email. */
export async function searchContacts(query: string, limit = 20): Promise<HighLevelContact[]> {
  const res = await hl<{ contacts?: RawContact[] }>("POST", "/contacts/search", V_CONTACTS, {
    locationId: config().HIGHLEVEL_LOCATION_ID,
    page: 1,
    pageLimit: limit,
    query,
  });
  return (res.contacts ?? []).map(toContact);
}

export async function addContactNote(contactId: string, body: string): Promise<void> {
  const userId = config().HIGHLEVEL_AGENT_USER_ID;
  await hl("POST", `/contacts/${encodeURIComponent(contactId)}/notes`, V_CONTACTS, { body, ...(userId ? { userId } : {}) });
}

// ---------- WhatsApp ----------

export interface HighLevelMessage {
  id: string;
  messageType?: string;
  direction?: string;
  dateAdded: string;
  body?: string;
  attachments?: string[];
  from?: string;
  to?: string;
  status?: string;
}

/** Contacts whose latest message was on this channel, newest first. */
export async function latestContacts(type: "TYPE_WHATSAPP" | "TYPE_SMS"): Promise<string[]> {
  const q = new URLSearchParams({ locationId: config().HIGHLEVEL_LOCATION_ID, lastMessageType: type, sortBy: "last_message_date", sort: "desc", limit: "10" });
  const res = await hl<{ conversations?: Array<{ contactId: string }> }>("GET", `/conversations/search?${q}`, V_CONVERSATIONS);
  return (res.conversations ?? []).map((c) => c.contactId);
}

export async function getUserName(id: string): Promise<string> {
  const u = await hl<{ name?: string; firstName?: string }>("GET", `/users/${encodeURIComponent(id)}`, V_CONTACTS);
  return u.name ?? u.firstName ?? "";
}

/** The contact's newest messages in this location, newest first. */
export async function recentMessages(contactId: string): Promise<HighLevelMessage[]> {
  const q = new URLSearchParams({ locationId: config().HIGHLEVEL_LOCATION_ID, contactId });
  const found = await hl<{ conversations?: Array<{ id: string; contactId: string }> }>("GET", `/conversations/search?${q}`, V_CONVERSATIONS);
  const conv = found.conversations?.find((c) => c.contactId === contactId);
  if (!conv) return [];
  const res = await hl<{ messages?: { messages?: HighLevelMessage[] } }>("GET", `/conversations/${encodeURIComponent(conv.id)}/messages?limit=20`, V_CONVERSATIONS);
  return res.messages?.messages ?? [];
}

export type HighLevelMessageType = "WhatsApp" | "SMS";

export async function sendHighLevelMessage(type: HighLevelMessageType, contactId: string, text: string, from = config().HIGHLEVEL_WHATSAPP_NUMBER): Promise<{ id: string | null }> {
  const res = await hl<{ messageId?: string }>("POST", "/conversations/messages", V_CONVERSATIONS, {
    type,
    contactId,
    message: text,
    ...(from ? { fromNumber: from } : {}),
  });
  return { id: res.messageId ?? null };
}

/** HighLevel accepts a message first and reports a refusal by the carrier or WhatsApp afterwards. */
export async function messageFailed(messageId: string): Promise<boolean> {
  const res = await hl<{ message?: HighLevelMessage } & Partial<HighLevelMessage>>("GET", `/conversations/messages/${encodeURIComponent(messageId)}`, V_CONVERSATIONS);
  return /^(failed|undelivered)$/i.test(res.message?.status ?? res.status ?? "");
}
