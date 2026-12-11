/**
 * EspoCRM client. Replaced the deleted src/lib/hubspot.ts on 2026-06-20
 * (EspoCRM fully decommissioned). All call-site imports use this module.
 *
 * EspoCRM module mapping vs the historical EspoCRM equivalents:
 *   EspoCRM           EspoCRM
 *   -------           -------
 *   contact           Contact
 *   company           Account
 *   deal              Opportunity
 *   ticket            Case
 *   note              Note (parent on Contact / Opportunity)
 *   owner             User (type=regular)
 *   pipeline          Opportunity.stage enum (single pipeline in OSS)
 *
 * Auth: `Espo-Authorization: <base64 user:pwd>` or `X-Api-Key: <hex>`.
 * We use API-key auth (the `cloudless-app` API user, role
 * `Cloudless App Full Access`).
 *
 * Config: ESPOCRM_BASE_URL + ESPOCRM_API_KEY, both in SSM under
 * `/cloudless/production/`; getIntegrationsAsync() reads them.
 */
import { getIntegrationsAsync } from "@/lib/integrations";
import { isEspoRecordId } from "@/lib/crm-contact-360-shared";
import {
  ESPO_CACHE_TTL,
  invalidateEspoContactCaches,
  invalidateEspoListCaches,
  readThrough,
} from "@/lib/espocrm-cache";

const PAGE_SIZE = 100;
const MAX_LIMIT = 100;
const MAX_RETRIES = 3;
// EspoCRM/Apache intermittently answers 401 (empty body) to bursts of valid
// X-Api-Key requests — observed 2026-12-04 during /Lead pagination probing.
// A genuinely bad key still surfaces after retries since we return the
// final response rather than throwing.
const RETRYABLE_STATUS = new Set([401, 429, 500, 502, 503, 504]);

/** Strip CR/LF so user-controlled values can't forge extra log lines. */
const safeLog = (v: unknown): string => String(v).replace(/\n/g, "").replace(/\r/g, "");

interface EspoContact {
  email: string;
  firstname?: string;
  lastname?: string;
  company?: string;
  phone?: string;
  service_interest?: string;
  message?: string;
  lead_source?: string;
}

/** Resolve EspoCRM base URL + API key from env or SSM. Throws if unset. */
async function getEspoConfig(): Promise<{ baseUrl: string; apiKey: string }> {
  const cfg = await getIntegrationsAsync();
  const baseUrl = cfg.ESPOCRM_BASE_URL;
  const apiKey = cfg.ESPOCRM_API_KEY;
  if (!baseUrl || !apiKey) {
    throw new Error("EspoCRM not configured (ESPOCRM_BASE_URL/API_KEY missing in env+SSM)");
  }
  return { baseUrl: baseUrl.replace(/\/$/, ""), apiKey };
}

async function espoFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const { baseUrl, apiKey } = await getEspoConfig();
  const url = `${baseUrl}/api/v1${path}`;
  const headers = {
    "Content-Type": "application/json",
    "X-Api-Key": apiKey,
    ...((init.headers ?? {}) as Record<string, string>),
  };
  let lastErr: unknown;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise<void>((r) => setTimeout(r, 200 * 2 ** (attempt - 1)));
    }
    try {
      const res = await fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!RETRYABLE_STATUS.has(res.status)) return res;
      if (attempt === MAX_RETRIES - 1) return res;
      if (res.status === 429) {
        const after = parseInt(res.headers.get("Retry-After") ?? "", 10);
        if (Number.isFinite(after) && after > 0 && after < 60) {
          await new Promise<void>((r) => setTimeout(r, after * 1_000));
        }
      }
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRIES - 1) throw err;
    }
  }
  throw lastErr ?? new Error("espoFetch exhausted retries");
}

/**
 * Walk a paginated EspoCRM list endpoint. EspoCRM uses `offset`+`maxSize` not
 * cursor pagination, so we stride by PAGE_SIZE until the page returns fewer
 * than that many results.
 */
async function espoListAll<T = unknown>(
  entity: string,
  baseParams: Record<string, string> = {}
): Promise<T[]> {
  const all: T[] = [];
  // createdAt ties are common after bulk imports, and offset pagination over
  // a non-deterministic sort re-reads rows across page boundaries (inserts
  // during the walk shift desc-ordered pages forward). Dedupe by id so a
  // re-read row never double-counts in funnel/communication metrics (sentry).
  const seen = new Set<string>();
  // The dedupe key must survive the select projection: EspoCRM drops
  // unselected fields, so a caller selecting only e.g. emailAddress would
  // silently strip id and disable dedupe (sentry follow-up).
  const params0 = { ...baseParams };
  if (typeof params0.select === "string" && !/(^|,)\s*id\s*(,|$)/.test(params0.select)) {
    params0.select = `${params0.select},id`;
  }
  let offset = 0;
  do {
    const params = new URLSearchParams({
      offset: String(offset),
      maxSize: String(PAGE_SIZE),
      ...params0,
    });
    const res = await espoFetch(`/${entity}?${params.toString()}`);
    if (!res.ok)
      throw new Error(`EspoCRM ${entity} list page (offset ${offset}) failed: ${res.status}`);
    const data = (await res.json()) as { list: T[]; total: number };
    for (const row of data.list) {
      const id = (row as { id?: unknown }).id;
      if (typeof id === "string") {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      all.push(row);
    }
    if (data.list.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  } while (true);
  return all;
}

/**
 * Walk a paginated EspoCRM list endpoint with a where clause, using the
 * searchParams JSON format (nested where arrays are unreliable as flat URL
 * params — see findContactByEmail). Same id-dedupe walk as espoListAll.
 */
async function espoListAllWhere<T = unknown>(
  entity: string,
  where: Array<Record<string, unknown>>,
  select: string[]
): Promise<T[]> {
  const all: T[] = [];
  const seen = new Set<string>();
  const sel = select.includes("id") ? select : [...select, "id"];
  let offset = 0;
  do {
    const searchParams = encodeURIComponent(
      JSON.stringify({ offset, maxSize: PAGE_SIZE, select: sel, where })
    );
    const res = await espoFetch(`/${entity}?searchParams=${searchParams}`);
    if (!res.ok)
      throw new Error(`EspoCRM ${entity} list page (offset ${offset}) failed: ${res.status}`);
    const data = (await res.json()) as { list: T[]; total: number };
    for (const row of data.list) {
      const id = (row as { id?: unknown }).id;
      if (typeof id === "string") {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      all.push(row);
    }
    if (data.list.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  } while (true);
  return all;
}

/** Date-only bounds expand to cover the full day — EspoCRM datetimes are
 *  "YYYY-MM-DD HH:mm:ss", so a bare end date would exclude that whole day. */
function espoDayBound(date: string, endOfDay: boolean): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? `${date} ${endOfDay ? "23:59:59" : "00:00:00"}`
    : date;
}

function createdAtRangeWhere(range: {
  since?: string;
  until?: string;
}): Array<Record<string, unknown>> {
  const where: Array<Record<string, unknown>> = [];
  if (range.since)
    where.push({
      type: "greaterThanOrEquals",
      attribute: "createdAt",
      value: espoDayBound(range.since, false),
    });
  if (range.until)
    where.push({
      type: "lessThanOrEquals",
      attribute: "createdAt",
      value: espoDayBound(range.until, true),
    });
  return where;
}

/**
 * Map a EspoCRM-shaped contact onto EspoCRM Contact fields. EspoCRM stores
 * `accountId` not `company` name — we leave company as a free-text custom
 * field (cAccountName) on initial create; an admin can wire it to a real
 * Account record later via Workflow.
 */
function toEspoContactPayload(c: EspoContact, includePhone = true): Record<string, unknown> {
  // EspoCRM validates phone numbers strictly. Only send if it looks like a
  // real phone number (international or local format with 7+ digits).
  // Test/fake numbers like "+30 555 0000" fail the "valid" validator and
  // cause the entire contact creation to 400.
  const rawPhone = c.phone?.replace(/[\s\-()]/g, "") || "";
  const digitCount = rawPhone.replace(/\D/g, "").length;
  const phone = includePhone && digitCount >= 7 ? rawPhone : undefined;
  return {
    emailAddress: c.email,
    firstName: c.firstname ?? "",
    lastName: c.lastname || c.email.split("@")[0],
    accountName: c.company ?? undefined,
    phoneNumber: phone,
    description: [c.message, c.service_interest && `Service: ${c.service_interest}`]
      .filter(Boolean)
      .join("\n\n"),
    leadSource: mapLeadSource(c.lead_source),
  };
}

function mapLeadSource(s?: string): string | undefined {
  if (!s) return undefined;
  switch (s) {
    case "website_contact_form":
    case "contact_form":
    case "chat":
      return "Web Site";
    case "newsletter_signup":
      return "Email";
    case "newsletter_unsubscribed":
      return "Email";
    default:
      return s; // EspoCRM treats unknown values as Other
  }
}

/** Create or update a contact (uniqueness by email). Links to a real Account
 *  when contact.company is set (calls upsertCompany internally). */
/**
 * Search for a contact by email. Uses the searchParams JSON format
 * (more reliable than where[0][type]=... URL params for nested arrays).
 * Tries exact email first, then base email without + alias.
 */
async function findContactByEmail(email: string): Promise<string | null> {
  const candidates = [email];
  // Strip + alias: user+tag@domain.com → user@domain.com
  const plusIdx = email.indexOf("+");
  const atIdx = email.indexOf("@");
  if (plusIdx > 0 && atIdx > plusIdx) {
    candidates.push(email.slice(0, plusIdx) + email.slice(atIdx));
  }
  // A failed lookup is not evidence of absence — a candidate whose searches
  // all errored was never actually checked, so callers must not treat the
  // result as "contact not found" (that would mask a CRM outage or a
  // per-candidate HTTP error as a clean miss / no-op).
  let allChecked = true;
  for (const candidate of candidates) {
    let candidateOk = false;
    // Try searchParams JSON format
    const searchParams = JSON.stringify({
      maxSize: 5,
      select: ["id", "emailAddress"],
      where: [
        {
          type: "equals",
          attribute: "emailAddress",
          value: candidate,
        },
      ],
    });
    const res = await espoFetch(`/Contact?searchParams=${encodeURIComponent(searchParams)}`);
    if (res.ok) {
      candidateOk = true;
      const data = (await res.json()) as { list: { id: string }[]; total: number };
      if (data.list?.[0]) return data.list[0].id;
    }
    // Fallback: textFilter search (searches across all text fields including email)
    const textParams = JSON.stringify({
      maxSize: 5,
      select: ["id", "emailAddress"],
      textFilter: candidate,
    });
    const textRes = await espoFetch(`/Contact?searchParams=${encodeURIComponent(textParams)}`);
    if (textRes.ok) {
      candidateOk = true;
      const data = (await textRes.json()) as {
        list: { id: string; emailAddress?: string }[];
        total: number;
      };
      // Verify the match is by email, not just name
      const match = data.list?.find((c) => c.emailAddress === candidate);
      if (match) return match.id;
    }
    if (!candidateOk) allChecked = false;
  }
  if (!allChecked) {
    throw new Error("EspoCRM contact lookup failed — not every candidate returned OK");
  }
  return null;
}

/**
 * PUT our payload onto a contact that EspoCRM reported as a duplicate. The
 * contact already exists, so upsertContact still returns its id, but a
 * rejected update (4xx/5xx or transport error) is logged instead of being
 * silently dropped.
 */
async function updateConflictContact(
  id: string,
  body: Record<string, unknown>
): Promise<{ ok: boolean; detail: string }> {
  const res = await espoFetch(`/Contact/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }).catch((err: unknown) => {
    console.warn("[EspoCRM] upsertContact: follow-up update errored for", id, err);
    return null;
  });
  if (res && !res.ok) {
    const detail = await res.text().catch(() => "");
    console.warn(
      "[EspoCRM] upsertContact: follow-up update failed for",
      id,
      res.status,
      detail.slice(0, 300)
    );
    return { ok: false, detail };
  }
  return { ok: !!res, detail: "" };
}

export interface UpsertContactOptions {
  /**
   * Never modify an already-existing contact — only create missing ones.
   *
   * Required for untrusted/unauthenticated sources (e.g. the public chat
   * widget): without it, anyone who types a known customer's address into a
   * public form would overwrite that contact's name, description and
   * leadSource with low-confidence values. With it, the existing record is
   * returned untouched and the caller can append a Note instead.
   */
  skipExisting?: boolean;
}

type EspoConflictContact = { id: string; emailAddress?: string };

function parseConflictContacts(text: string): EspoConflictContact[] {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/** Compute base email (without + alias) for conflict matching. */
function contactBaseEmail(email: string): string {
  const plusIdx = email.indexOf("+");
  const atIdx = email.indexOf("@");
  return plusIdx > 0 && atIdx > plusIdx ? email.slice(0, plusIdx) + email.slice(atIdx) : email;
}

type ApplyContactUpdate = (
  id: string,
  body: Record<string, unknown>
) => Promise<{ ok: boolean; detail: string }>;

/** Resolve a 409 on the initial Contact create. Every path returns an id or
 *  null — the caller never falls through to the phone-retry block. */
async function resolveInitialContactConflict(
  contact: EspoContact,
  conflictText: string,
  payload: Record<string, unknown>,
  applyUpdate: ApplyContactUpdate,
  skipExisting: boolean
): Promise<string | null> {
  // EspoCRM's 409 returns a JSON array of duplicate contact records.
  const conflictContacts = parseConflictContacts(conflictText);
  // Try to find a contact in the 409 array that matches our email
  const match = conflictContacts.find(
    (c) => c.emailAddress === contact.email || c.emailAddress === contactBaseEmail(contact.email)
  );
  if (match) {
    await applyUpdate(match.id, payload);
    void invalidateEspoContactCaches(match.id);
    return match.id;
  }
  // 409 body didn't have our contact — try email search as fallback.
  // A lookup failure must not abort the conflict resolution below.
  let conflictId: string | null = null;
  try {
    conflictId = await findContactByEmail(contact.email);
  } catch {
    // Lookup incomplete — fall through to the conflictContacts fallback
  }
  if (conflictId) {
    await applyUpdate(conflictId, payload);
    void invalidateEspoContactCaches(conflictId);
    return conflictId;
  }
  // The 409 is a "duplicates exist" response — EspoCRM found a duplicate
  // by name or other field, not email. Use the first contact from the
  // 409 array and update it with our data (including the new email).
  // A skipExisting caller must not claim (or touch) a record that only
  // matched on name — bail out instead.
  if (skipExisting) {
    console.warn(
      "[EspoCRM] upsertContact: skipExisting — 409 matched on name only, not writing for",
      safeLog(contact.email)
    );
    return null;
  }
  if (conflictContacts[0]?.id) {
    const dup = conflictContacts[0];
    await updateConflictContact(dup.id, payload);
    void invalidateEspoContactCaches(dup.id);
    return dup.id;
  }
  console.error(
    "[EspoCRM] upsertContact: 409 conflict but could not resolve contact for",
    safeLog(contact.email)
  );
  return null;
}

/** Resolve a 409 on the phone-less retry create. */
async function resolveRetryContactConflict(
  contact: EspoContact,
  retryConflictText: string,
  retryPayload: Record<string, unknown>,
  applyUpdate: ApplyContactUpdate,
  skipExisting: boolean
): Promise<string | null> {
  const retryContacts = parseConflictContacts(retryConflictText);
  // Use the first contact from the 409 array. Update it with the
  // phone-less payload: the original one was just rejected for its
  // phone number and would fail the same validation on PUT.
  if (retryContacts[0]?.id && !skipExisting) {
    const dup = retryContacts[0];
    await updateConflictContact(dup.id, retryPayload);
    void invalidateEspoContactCaches(dup.id);
    return dup.id;
  }
  // Fallback to email search
  const conflictId = await findContactByEmail(contact.email);
  if (conflictId) {
    await applyUpdate(conflictId, retryPayload);
    void invalidateEspoContactCaches(conflictId);
    return conflictId;
  }
  console.error(
    "[EspoCRM] upsertContact: 409 after phone retry but could not resolve contact for",
    safeLog(contact.email)
  );
  return null;
}

/** POST /Contact with the phone-less retry + 409 resolution. Returns the
 *  created/resolved id or null; every 409 path is delegated to the
 *  resolve*ContactConflict helpers. */
async function createContactRecord(
  contact: EspoContact,
  payload: Record<string, unknown>,
  accountId: string | undefined,
  applyUpdate: ApplyContactUpdate,
  skipExisting: boolean
): Promise<string | null> {
  // Use X-Skip-Duplicate-Check to avoid EspoCRM's name-based duplicate
  // check, which returns 409 for any contact with the same first+last name
  // even if the email is different. We already search by email above.
  let create = await espoFetch("/Contact", {
    method: "POST",
    headers: { "X-Skip-Duplicate-Check": "true" },
    body: JSON.stringify(payload),
  });
  // Check for 409 conflict FIRST, before any body-consuming logic.
  // EspoCRM's 409 returns a JSON array of duplicate contact records.
  if (create.status === 409) {
    const conflictText = await create.text().catch(() => "");
    return resolveInitialContactConflict(contact, conflictText, payload, applyUpdate, skipExisting);
  }
  // A Response body can only be read once: keep the text of the failed
  // create so the final error log still has it after the phone check.
  let createErrBody: string | undefined;
  if (!create.ok && contact.phone) {
    // Retry without phone — EspoCRM's phone validator is strict and may
    // reject numbers that are technically valid but don't match its
    // expected format. The contact is more important than the phone.
    createErrBody = await create.text().catch(() => "");
    if (createErrBody.includes("phoneNumber")) {
      createErrBody = undefined; // `create` is replaced by the retry below
      const retryPayload = toEspoContactPayload(contact, false);
      if (accountId) Object.assign(retryPayload, { accountId, accountName: undefined });
      create = await espoFetch("/Contact", {
        method: "POST",
        headers: { "X-Skip-Duplicate-Check": "true" },
        body: JSON.stringify(retryPayload),
      });
      // The retry may also hit a 409 — parse the conflict body.
      if (create.status === 409) {
        const retryConflictText = await create.text().catch(() => "");
        return resolveRetryContactConflict(
          contact,
          retryConflictText,
          retryPayload,
          applyUpdate,
          skipExisting
        );
      }
    }
  }
  if (!create.ok) {
    const errBody = createErrBody ?? (await create.text().catch(() => ""));
    console.error("[EspoCRM] upsertContact create failed:", create.status, errBody.slice(0, 300));
    return null;
  }
  const created = (await create.json()) as { id: string };
  void invalidateEspoContactCaches(created.id);
  return created.id;
}

export async function upsertContact(
  contact: EspoContact,
  options: UpsertContactOptions = {}
): Promise<string | null> {
  const { skipExisting = false } = options;
  // No-op stand-in for updateConflictContact when the caller is not allowed
  // to modify existing records.
  const applyUpdate = async (
    id: string,
    body: Record<string, unknown>
  ): Promise<{ ok: boolean; detail: string }> =>
    skipExisting ? { ok: true, detail: "" } : updateConflictContact(id, body);
  try {
    // Resolve Account id before building payload so the Contact links to a real
    // Account record rather than a free-text accountName string.
    const accountId = contact.company
      ? ((await upsertCompany(contact.company)) ?? undefined)
      : undefined;
    const basePayload = toEspoContactPayload(contact);
    const payload = accountId ? { ...basePayload, accountId, accountName: undefined } : basePayload;
    // EspoCRM has no upsert primitive — search first, then POST or PATCH.
    const existingId = await findContactByEmail(contact.email);
    if (existingId) {
      // Check the update like the 409 paths do: a returning contact whose
      // phone fails EspoCRM's validator gets a 400 — retry once without it
      // rather than silently keeping stale data.
      const updated = await applyUpdate(existingId, payload);
      if (!updated.ok && updated.detail.includes("phoneNumber")) {
        const noPhone = toEspoContactPayload(contact, false);
        await applyUpdate(
          existingId,
          accountId ? { ...noPhone, accountId, accountName: undefined } : noPhone
        );
      }
      void invalidateEspoContactCaches(existingId);
      return existingId;
    }
    return await createContactRecord(contact, payload, accountId, applyUpdate, skipExisting);
  } catch (err) {
    console.error("[EspoCRM] upsertContact error:", err);
    return null;
  }
}

/** Fetch every newsletter subscriber email. We treat leadSource=Email as
 *  the subscribed state. Mirrors the EspoCRM newsletter_signup convention. */
export async function listNewsletterSubscribers(): Promise<string[]> {
  try {
    const all = await espoListAll<{ emailAddress?: string }>("Contact", {
      "where[0][type]": "equals",
      "where[0][attribute]": "leadSource",
      "where[0][value]": "Email",
      select: "emailAddress",
    });
    return [...new Set(all.map((c) => c.emailAddress).filter((e): e is string => Boolean(e)))];
  } catch (err) {
    console.error("[EspoCRM] listNewsletterSubscribers error:", err);
    return [];
  }
}

/** Count active newsletter subscribers — Contacts with leadSource=Email,
 * the same convention listNewsletterSubscribers/setNewsletterStatus use.
 * Returns null on upstream failure so callers can distinguish "zero
 * subscribers" from "EspoCRM unreachable" (matters for cache layers: a
 * genuine 0 may be cached, a failure must not be). */
export async function countNewsletterSubscribers(): Promise<number | null> {
  try {
    const res = await espoFetch(
      `/Contact?` +
        new URLSearchParams({
          "where[0][type]": "equals",
          "where[0][attribute]": "leadSource",
          "where[0][value]": "Email",
          maxSize: "1",
          select: "id",
        }).toString()
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { total: number };
    return data.total ?? 0;
  } catch {
    return null;
  }
}

/** Count LinkedIn newsletter subscribers — EspoCRM Leads carrying the
 *  `LI-URN:` marker the SocialAuto newsletter-subs-sync stamps into the
 *  Lead description. The user's real newsletter lives on LinkedIn
 *  ("The Cloudless Build Log"); synced subs are Leads, not Contacts, so
 *  leadSource=Email never sees them. Returns null on upstream failure. */
export async function countLinkedInNewsletterSubscribers(): Promise<number | null> {
  try {
    const res = await espoFetch(
      `/Lead?` +
        new URLSearchParams({
          "where[0][type]": "contains",
          "where[0][attribute]": "description",
          "where[0][value]": "LI-URN:",
          maxSize: "1",
          select: "id",
        }).toString()
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { total: number };
    return data.total ?? 0;
  } catch {
    return null;
  }
}

/** Flip a contact's newsletter state. Maps to leadSource = Email / Other. */
export async function setNewsletterStatus(
  email: string,
  status: "newsletter_signup" | "newsletter_unsubscribed"
): Promise<boolean> {
  try {
    const existingId = await findContactByEmail(email);
    if (existingId) {
      const upd = await espoFetch(`/Contact/${existingId}`, {
        method: "PUT",
        body: JSON.stringify({
          leadSource: status === "newsletter_signup" ? "Email" : "Other",
        }),
      });
      return upd.ok;
    }
    if (status === "newsletter_unsubscribed") return true; // unknown email + unsub = no-op
    const create = await espoFetch("/Contact", {
      method: "POST",
      headers: { "X-Skip-Duplicate-Check": "true" },
      body: JSON.stringify({
        emailAddress: email,
        lastName: email.split("@")[0],
        leadSource: "Email",
      }),
    });
    return create.ok;
  } catch {
    return false;
  }
}

function clampLimit(limit: number, fallback = 20): number {
  return Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT) : fallback;
}

/**
 * Cheap liveness probe — GET /App/user returns the API-key's user record.
 * listContacts/listLeads swallow fetch errors and return [], so callers that
 * need to distinguish "empty" from "down" should ping first.
 */
export async function pingEspoCRM(): Promise<boolean> {
  try {
    const res = await espoFetch("/App/user");
    return res.ok;
  } catch {
    return false;
  }
}

export async function listLeads(limit = 20): Promise<unknown[]> {
  const clamped = clampLimit(limit);
  const { value } = await readThrough(
    "espocrm:listLeads",
    { limit: clamped },
    async () => {
      try {
        const res = await espoFetch(
          `/Lead?` +
            new URLSearchParams({
              maxSize: String(clamped),
              orderBy: "createdAt",
              order: "desc",
            }).toString()
        );
        if (!res.ok) return [];
        return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
      } catch {
        return [];
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
  );
  return value;
}

// Canonical implementation lives in @/lib/espo-date so client components can
// use it without bundling this server-only module.
export { espoDateToMs } from "@/lib/espo-date";

/**
 * Every Lead record, newest first. listLeads caps at MAX_LIMIT (100) — the
 * EspoCRM Lead table already holds 700+ rows, so single-page callers silently
 * lose older emailable leads. The admin Lead Inbox needs the full set; it
 * filters out email-less rows itself.
 */
export async function listAllLeads(): Promise<unknown[]> {
  try {
    const { value } = await readThrough(
      "espocrm:listAllLeads",
      {},
      // Let fetch errors throw out of the fetcher: readThrough then serves the
      // stale cache instead of caching a bogus empty list for the full TTL.
      () =>
        espoListAll("Lead", {
          orderBy: "createdAt",
          order: "desc",
          select:
            "id,emailAddress,firstName,lastName,accountName,source,status,description,createdAt",
        }),
      { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
    );
    return value;
  } catch (err) {
    // Genuine outages must surface: returning [] here makes admin surfaces
    // render an empty inbox with HTTP 200 while EspoCRM is down. Both callers
    // already handle throws (Promise.allSettled / route try-catch -> 5xx).
    if (err instanceof Error && !/not configured/i.test(err.message)) throw err;
    return [];
  }
}

/**
 * Every user-authored Note attached to a Lead, newest first — the per-lead
 * communication log both LinkedIn nurture lanes write into. Filtered to
 * type=Post: EspoCRM also stores system stream entries (create/assign/
 * status/email-receipt) on the Lead, which are not communications.
 * Powers the funnel communications surface; paginated like every other
 * full-set read.
 */
export async function listAllLeadNotes(): Promise<unknown[]> {
  try {
    const { value } = await readThrough(
      "espocrm:listAllLeadNotes",
      {},
      () =>
        espoListAll("Note", {
          orderBy: "createdAt",
          order: "desc",
          select: "id,parentId,post,createdAt",
          "where[0][type]": "equals",
          "where[0][attribute]": "parentType",
          "where[0][value]": "Lead",
          "where[1][type]": "equals",
          "where[1][attribute]": "type",
          "where[1][value]": "Post",
        }),
      { ttlSeconds: ESPO_CACHE_TTL.leadNotes, acceptStaleSeconds: 300 }
    );
    return value;
  } catch (err) {
    // Same contract as listAllLeads: a genuine outage must surface (route
    // -> 5xx) rather than silently report every lead as "never
    // contacted" and trigger spurious follow-up mail. Only the
    // unconfigured case degrades to an empty log.
    if (err instanceof Error && !/not configured/i.test(err.message)) throw err;
    return [];
  }
}

/**
 * Every Contact record, newest first — single-page callers silently lose
 * rows once the table outgrows the maxSize cap. Admin surfaces and counts
 * need the full set.
 */
export async function listAllContacts(): Promise<unknown[]> {
  try {
    const { value } = await readThrough(
      "espocrm:listAllContacts",
      {},
      // Let fetch errors throw out of the fetcher: readThrough then serves the
      // stale cache instead of caching a bogus empty list for the full TTL.
      () =>
        espoListAll("Contact", {
          orderBy: "createdAt",
          order: "desc",
          // NB: Contact has no source/status fields in this EspoCRM — unknown
          // select fields are silently ignored. leadSource is a custom varchar
          // (added 2026-12-04, cloudless.gr#2540) carrying newsletter/source state.
          select:
            "id,name,emailAddress,firstName,lastName,accountName,description,leadSource,createdAt",
        }),
      { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
    );
    return value;
  } catch {
    return [];
  }
}

export async function getContact(id: string): Promise<Record<string, unknown> | null> {
  if (!isEspoRecordId(id)) return null;
  const { value } = await readThrough(
    "espocrm:getContact",
    { id },
    async () => {
      try {
        const res = await espoFetch(`/Contact/${encodeURIComponent(id)}`);
        if (!res.ok) return null;
        return (await res.json()) as Record<string, unknown>;
      } catch {
        return null;
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.contact, acceptStaleSeconds: 300 }
  );
  return value;
}

/**
 * Delete a Contact record (`DELETE /Contact/{id}` — EspoCRM returns `true`).
 * Returns false for invalid ids, non-ok responses, or transport errors.
 * Clears the contact + list caches so admin surfaces reflect the removal.
 */
export async function deleteContact(id: string): Promise<boolean> {
  if (!isEspoRecordId(id)) return false;
  try {
    const res = await espoFetch(`/Contact/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) {
      // A retried DELETE can 404 because the first (dropped-response) attempt
      // already removed the record — either way it is absent now, so clear the
      // caches before reporting the miss.
      if (res.status === 404) {
        await invalidateEspoContactCaches(id).catch(() => {});
      }
      console.warn("[EspoCRM] deleteContact failed for", safeLog(id), res.status);
      return false;
    }
    await invalidateEspoContactCaches(id).catch(() => {});
    return true;
  } catch (err) {
    console.error("[EspoCRM] deleteContact error:", err instanceof Error ? err.message : err);
    return false;
  }
}
async function listContactLink(contactId: string, link: string): Promise<unknown[]> {
  if (!isEspoRecordId(contactId)) return [];
  const pk =
    link === "opportunities"
      ? "espocrm:listContactOpportunities"
      : link === "cases"
        ? "espocrm:listContactCases"
        : "espocrm:listContactNotes";
  const { value } = await readThrough(
    pk,
    { id: contactId },
    async () => {
      try {
        const res = await espoFetch(
          `/Contact/${encodeURIComponent(contactId)}/${link}?maxSize=${MAX_LIMIT}`
        );
        if (!res.ok) return [];
        return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
      } catch {
        return [];
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.contact, acceptStaleSeconds: 300 }
  );
  return value;
}

export async function listContactOpportunities(contactId: string): Promise<unknown[]> {
  return listContactLink(contactId, "opportunities");
}

export async function listContactCases(contactId: string): Promise<unknown[]> {
  return listContactLink(contactId, "cases");
}

export async function listContactNotes(contactId: string): Promise<unknown[]> {
  return listContactLink(contactId, "notes");
}

export async function listTickets(limit = 20): Promise<unknown[]> {
  const clamped = clampLimit(limit);
  const { value } = await readThrough(
    "espocrm:listTickets",
    { limit: clamped },
    async () => {
      try {
        const res = await espoFetch(`/Case?maxSize=${clamped}`);
        if (!res.ok) return [];
        return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
      } catch {
        return [];
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
  );
  return value;
}

export interface TicketData {
  name: string;
  description: string;
  status?: string;
  priority?: "Low" | "Normal" | "High" | "Urgent";
}

/** Create an EspoCRM Case (support ticket). */
export async function createTicket(
  data: TicketData,
  contactId?: string
): Promise<{ id: string } | null> {
  const body: Record<string, unknown> = {
    name: data.name,
    description: data.description,
    status: data.status ?? "New",
    priority: data.priority ?? "Normal",
    contactId: contactId ?? undefined,
  };
  const res = await espoFetch("/Case", { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await res.text().catch(() => "");
    throw new Error(`EspoCRM Case create failed ${res.status}: ${err.slice(0, 200)}`);
  }
  const created = (await res.json()) as { id: string };
  void invalidateEspoListCaches();
  if (contactId) void invalidateEspoContactCaches(contactId);
  return { id: created.id };
}

/**
 * Return a single-pipeline shape compatible with EspoCRM's getPipelines() so
 * the admin pipeline UI doesn't have to branch on backend. The OSS EspoCRM
 * Opportunity module has one pipeline backed by the `stage` enum.
 */
export async function getPipelines(_objectType = "deals"): Promise<unknown[]> {
  return [
    {
      id: "default",
      label: "Sales Pipeline",
      stages: [
        { id: "Prospecting", label: "Prospecting", probability: 10 },
        { id: "Qualification", label: "Qualification", probability: 20 },
        { id: "Proposal", label: "Proposal/Price Quote", probability: 50 },
        { id: "Negotiation", label: "Negotiation/Review", probability: 75 },
        { id: "Closed Won", label: "Closed Won", probability: 100 },
        { id: "Closed Lost", label: "Closed Lost", probability: 0 },
      ],
    },
  ];
}

export async function listCompanies(limit = 20): Promise<unknown[]> {
  const clamped = clampLimit(limit);
  const { value } = await readThrough(
    "espocrm:listCompanies",
    { limit: clamped },
    async () => {
      try {
        const res = await espoFetch(`/Account?maxSize=${clamped}`);
        if (!res.ok) return [];
        return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
      } catch {
        return [];
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
  );
  return value;
}

/**
 * Find or create an EspoCRM Account by exact name. Returns the Account id, or
 * null on failure. Called by upsertContact so Contacts link to a real Account
 * record rather than a free-text accountName string.
 */
export async function upsertCompany(name: string): Promise<string | null> {
  try {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const search = await espoFetch(
      `/Account?` +
        new URLSearchParams({
          "where[0][type]": "equals",
          "where[0][attribute]": "name",
          "where[0][value]": trimmed,
          maxSize: "1",
          select: "id",
        }).toString()
    );
    if (search.ok) {
      const data = (await search.json()) as { list: { id: string }[] };
      const existing = data.list[0];
      if (existing) return existing.id;
    }
    const create = await espoFetch("/Account", {
      method: "POST",
      body: JSON.stringify({ name: trimmed }),
    });
    if (!create.ok) return null;
    const created = (await create.json()) as { id: string };
    void invalidateEspoListCaches();
    return created.id;
  } catch (err) {
    console.error("[EspoCRM] upsertCompany error:", err);
    return null;
  }
}

export async function listDeals(limit = 20): Promise<unknown[]> {
  const clamped = clampLimit(limit);
  const { value } = await readThrough(
    "espocrm:listDeals",
    { limit: clamped },
    async () => {
      try {
        const res = await espoFetch(`/Opportunity?maxSize=${clamped}`);
        if (!res.ok) return [];
        return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
      } catch {
        return [];
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
  );
  return value;
}

export async function listOwners(): Promise<unknown[]> {
  const { value } = await readThrough(
    "espocrm:listOwners",
    {},
    async () => {
      try {
        const res = await espoFetch(
          `/User?` +
            new URLSearchParams({
              "where[0][type]": "equals",
              "where[0][attribute]": "type",
              "where[0][value]": "regular",
              maxSize: "100",
            }).toString()
        );
        if (!res.ok) return [];
        return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
      } catch {
        return [];
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.list, acceptStaleSeconds: 300 }
  );
  return value;
}

/** Search Contacts by an attribute (e.g. emailAddress). Property names map:
 *  EspoCRM `email` -> EspoCRM `emailAddress`; firstname/lastname unchanged. */
export async function searchContacts(
  propertyName: string,
  value: string
): Promise<{
  total: number;
  results: Array<{ id: string; properties: Record<string, string> }>;
}> {
  const espoAttr =
    propertyName === "email"
      ? "emailAddress"
      : propertyName === "firstname"
        ? "firstName"
        : propertyName === "lastname"
          ? "lastName"
          : propertyName;
  const searchParams = JSON.stringify({
    maxSize: 100,
    where: [
      {
        type: "equals",
        attribute: espoAttr,
        value: value,
      },
    ],
  });
  const res = await espoFetch(`/Contact?searchParams=${encodeURIComponent(searchParams)}`);
  if (!res.ok) {
    throw new Error(`EspoCRM search failed ${res.status}`);
  }
  const data = (await res.json()) as {
    list: Array<Record<string, unknown> & { id: string }>;
    total: number;
  };
  return {
    total: data.total,
    results: data.list.map((c) => ({
      id: c.id,
      properties: Object.fromEntries(
        Object.entries(c).map(([k, v]) => [k, v == null ? "" : String(v)])
      ),
    })),
  };
}

export async function isEspoCRMConfigured(): Promise<boolean> {
  // Single canonical name (PR #1133 collapsed the legacy `isHubSpotConfigured`
  // alias into this one — both used to coexist, with the alias delegating here).
  try {
    await getEspoConfig();
    return true;
  } catch {
    return false;
  }
}

/* ─── Lead automation (campaign-driven funnel ingress) ──────────────────── */

export interface LeadData {
  emailAddress: string;
  firstName?: string;
  lastName?: string;
  phoneNumber?: string;
  /** Extra free-text lines added to Lead.description (used for webhook ingests). */
  description?: string;
  /** Campaign slug (e.g., "shop-online") — stored in description for
   *  campaign-attributed Lead aggregation in `countLeadsForCampaign`. */
  campaignSlug?: string;
  /** Tier id selected on the landing page (e.g., "essential"). */
  tier?: string | null;
  /** Stripe checkout session ID, calendar booking id, etc — provides
   *  idempotency when this lead is later associated with an Opportunity. */
  orderId?: string | null;
  /** EspoCRM Lead.source enum value (Web Site / Email / Cold Call / Other / etc). */
  source?: string;
  /** UTM source (e.g., "linkedin") — appended to description for reporting and
   *  written to the Lead's native utmSource custom field. */
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  /** Which gated asset captured the lead (e.g. "12-automation-checklist") —
   *  stored on the native leadMagnet custom field. */
  leadMagnet?: string;
  /** TargetList display names to enrol the lead into on ingest (resolved to
   *  ids at write time; missing lists are skipped, never created). */
  targetListNames?: string[];
}

/**
 * Create an EspoCRM Lead. Lead is the right shape for unqualified inbound —
 * e.g., a LinkedIn ad click that converted on the landing page. Once
 * qualified, the operator converts the Lead to a Contact + Opportunity via
 * the EspoCRM UI (or another lib helper).
 *
 * Fires the `Lead.create` webhook → SlackClient → `#leads` channel
 * automatically (PR #1030).
 *
 * Returns the new Lead id, or null on failure. Never throws — safe to call
 * fire-and-forget from a request handler.
 */
/** Resolve TargetList display names → ids. Unknown names are skipped so an
 *  ingest never fails (or silently creates lists) over a typo. */
async function resolveTargetListIds(names: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const name of names) {
    const params = JSON.stringify({
      maxSize: 1,
      select: ["id"],
      where: [{ type: "equals", attribute: "name", value: name }],
    });
    const res = await espoFetch(`/TargetList?searchParams=${encodeURIComponent(params)}`);
    if (res.ok) {
      const data = (await res.json()) as { list?: { id: string }[] };
      const row = data.list?.[0];
      if (row?.id) ids.push(row.id);
    }
  }
  return ids;
}

export type LeadCreateFailure = "permanent" | "transient";

export interface LeadCreateResult {
  id: string | null;
  /** Set when id is null: "permanent" = retrying can't help (EspoCRM 4xx),
   *  "transient" = worth retrying (5xx, network). */
  failure?: LeadCreateFailure;
}

/** Update an existing Lead on re-ingest: union target-list memberships,
 *  never regress status, merge description lines instead of replacing. */
async function updateExistingLeadRecord(
  existing: { id: string; description?: string },
  payload: Record<string, unknown>,
  targetListIds: string[],
  data: LeadData
): Promise<void> {
  // targetListsIds is set-replacing and NOT selectable via searchParams —
  // read current memberships through the relation endpoint, then union
  // so a re-ingest doesn't drop lists the lead already belongs to. If the
  // read fails, leave memberships untouched rather than wiping them.
  if (targetListIds.length) {
    const rel = await espoFetch(`/Lead/${existing.id}/targetLists?select=id`);
    if (rel.ok) {
      const current = (((await rel.json()) as { list?: { id: string }[] }).list ?? []).map(
        (r) => r.id
      );
      payload.targetListsIds = [...new Set([...current, ...targetListIds])];
    } else {
      delete payload.targetListsIds;
    }
  }
  // Never regress status on a re-ingest — an In Process / Converted
  // lead keeps its stage, and empty-string values must not overwrite
  // stored fields (e.g. firstName). JSON.stringify drops undefined keys.
  const updatePayload = Object.fromEntries(
    Object.entries(payload).filter(([k, v]) => k !== "status" && v !== "" && v !== undefined)
  );
  // lastName falls back to the email prefix on create — on update only
  // send it when the caller actually supplied a name.
  if (!data.lastName) delete updatePayload.lastName;
  // Description accumulates context per ingest — merge lines instead of
  // replacing, preserving existing campaign/UTM history.
  if (existing.description && updatePayload.description) {
    const merged = new Set([
      ...existing.description.split("\n"),
      ...String(updatePayload.description).split("\n"),
    ]);
    updatePayload.description = [...merged].filter(Boolean).join("\n");
  } else if (existing.description && !updatePayload.description) {
    delete updatePayload.description;
  }
  await espoFetch(`/Lead/${existing.id}`, {
    method: "PUT",
    body: JSON.stringify(updatePayload),
  });
}

/** Build the Lead create/update payload — description lines mirror the
 *  native UTM custom fields for back-compat with description-based
 *  lead scoring and countLeadsForCampaign. */
function buildLeadPayload(data: LeadData): Record<string, unknown> {
  const descLines = [
    data.description,
    data.campaignSlug && `Campaign: ${data.campaignSlug}`,
    data.tier && `Tier: ${data.tier}`,
    data.orderId && `Order: ${data.orderId}`,
    data.utmSource && `utm_source: ${data.utmSource}`,
    data.utmMedium && `utm_medium: ${data.utmMedium}`,
    data.utmCampaign && `utm_campaign: ${data.utmCampaign}`,
    data.utmContent && `utm_content: ${data.utmContent}`,
    data.utmTerm && `utm_term: ${data.utmTerm}`,
    data.leadMagnet && `lead_magnet: ${data.leadMagnet}`,
  ].filter(Boolean);
  return {
    emailAddress: data.emailAddress,
    firstName: data.firstName ?? "",
    lastName: data.lastName || data.emailAddress.split("@")[0],
    phoneNumber: data.phoneNumber ?? undefined,
    source: data.source ?? "Web Site",
    status: "New",
    description: descLines.length ? descLines.join("\n") : undefined,
    // Native custom fields (deployed via custom entityDefs, 2026-10) —
    // the same values stay in description for back-compat with
    // `countLeadsForCampaign` and description-line lead scoring.
    utmSource: data.utmSource,
    utmMedium: data.utmMedium,
    utmCampaign: data.utmCampaign,
    utmContent: data.utmContent,
    utmTerm: data.utmTerm,
    leadMagnet: data.leadMagnet,
  };
}

/** Dedup lookup: EspoCRM has no unique-email constraint on Lead, so search
 *  before creating. Returns the existing record's id+description or null. */
async function findLeadByEmail(
  email: string
): Promise<{ id: string; description?: string } | null> {
  const leadSearchParams = JSON.stringify({
    maxSize: 1,
    select: ["id", "description"],
    where: [{ type: "equals", attribute: "emailAddress", value: email }],
  });
  const dupSearch = await espoFetch(`/Lead?searchParams=${encodeURIComponent(leadSearchParams)}`);
  if (!dupSearch.ok) return null;
  const dupData = (await dupSearch.json()) as {
    list: { id: string; description?: string }[];
  };
  return dupData.list[0] ?? null;
}

/** createLead variant that distinguishes permanent vs transient failures so
 *  webhook callers can decide whether a provider redelivery could succeed. */
export async function createLeadDetailed(data: LeadData): Promise<LeadCreateResult> {
  try {
    const payload = buildLeadPayload(data);
    const targetListIds = data.targetListNames?.length
      ? await resolveTargetListIds(data.targetListNames)
      : [];
    if (targetListIds.length) payload.targetListsIds = targetListIds;
    // Dedup: if a Lead with this email already exists, update it instead of
    // creating a second record.
    const existing = await findLeadByEmail(data.emailAddress);
    if (existing) {
      await updateExistingLeadRecord(existing, payload, targetListIds, data);
      return { id: existing.id };
    }
    const res = await espoFetch("/Lead", {
      method: "POST",
      headers: { "X-Skip-Duplicate-Check": "true" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error("[EspoCRM] createLead failed:", res.status);
      // 4xx (except 408/429) means EspoCRM rejected the payload — redelivery
      // will fail identically. 5xx/408/429/network are worth retrying.
      const permanent =
        res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      return { id: null, failure: permanent ? "permanent" : "transient" };
    }
    const created = (await res.json()) as { id: string };
    return { id: created.id };
  } catch (err) {
    console.error("[EspoCRM] createLead error:", err);
    return { id: null, failure: "transient" };
  }
}

export async function createLead(data: LeadData): Promise<string | null> {
  return (await createLeadDetailed(data)).id;
}

/**
 * Count Leads attributed to a given cloudless.gr campaign slug. Cheap
 * `like '%Campaign: <slug>%'` scan on Lead.description — fine for our volume
 * (tens to low hundreds of leads per campaign). If counts grow into the
 * thousands, promote campaign to a dedicated `cCampaignSlug` custom field
 * on Lead and index it.
 */
/** Count Leads with an exact EspoCRM `source` value (e.g. "Newsletter").
 * Used for honest social-proof counters — returns 0 on any failure so pages
 * degrade to hiding the counter rather than showing a fake number. */
export async function countLeadsBySource(source: string): Promise<number> {
  try {
    const res = await espoFetch(
      `/Lead?` +
        new URLSearchParams({
          "where[0][type]": "equals",
          "where[0][attribute]": "source",
          "where[0][value]": source,
          maxSize: "1",
          select: "id",
        }).toString()
    );
    if (!res.ok) return 0;
    const data = (await res.json()) as { total: number };
    return data.total ?? 0;
  } catch {
    return 0;
  }
}

export async function countLeadsForCampaign(campaignSlug: string): Promise<number> {
  try {
    const res = await espoFetch(
      `/Lead?` +
        new URLSearchParams({
          "where[0][type]": "contains",
          "where[0][attribute]": "description",
          "where[0][value]": `Campaign: ${campaignSlug}`,
          maxSize: "1",
          select: "id",
        }).toString()
    );
    if (!res.ok) return 0;
    const data = (await res.json()) as { total: number };
    return data.total ?? 0;
  } catch {
    return 0;
  }
}

/* ─── Opportunity automation (EspoCRM "deal" equivalents) ────────────────── */

export type DealSource = "stripe_checkout" | "calendar_booking" | "contact_form";

export interface DealData {
  dealname: string;
  amount?: number;
  currency?: string;
  dealstage?: string;
  pipeline?: string;
  closedate?: string;
  lead_source?: DealSource;
  description?: string;
  service_interest?: string;
}

export interface DealUpdateFields {
  dealname?: string;
  dealstage?: string;
  amount?: number | string;
  closedate?: string;
  [key: string]: unknown;
}

function toEspoOpportunityPayload(data: DealData): Record<string, unknown> {
  return {
    name: data.dealname,
    amount: data.amount ?? undefined,
    amountCurrency: (data.currency ?? "EUR").toUpperCase(),
    stage: data.dealstage ?? (data.amount !== undefined ? "Closed Won" : "Prospecting"),
    closeDate: (data.closedate ?? new Date().toISOString()).slice(0, 10),
    leadSource: mapLeadSource(data.lead_source),
    description: [data.description, data.service_interest && `Service: ${data.service_interest}`]
      .filter(Boolean)
      .join("\n\n"),
  };
}

export async function createDeal(data: DealData): Promise<string | null> {
  try {
    const res = await espoFetch("/Opportunity", {
      method: "POST",
      body: JSON.stringify(toEspoOpportunityPayload(data)),
    });
    if (!res.ok) {
      console.error("[EspoCRM] createDeal failed:", res.status);
      return null;
    }
    const created = (await res.json()) as { id: string };
    void invalidateEspoListCaches();
    return created.id;
  } catch (err) {
    console.error("[EspoCRM] createDeal error:", err);
    return null;
  }
}

export async function updateDeal(
  id: string,
  data: DealUpdateFields
): Promise<{ id: string } | null> {
  try {
    // EspoCRM uses snake_case property names; EspoCRM uses camelCase. Map the
    // common ones; pass anything else through (custom fields use whatever name
    // the operator created them with).
    const mapped: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === "dealname") mapped.name = v;
      else if (k === "dealstage") mapped.stage = v;
      else if (k === "amount") mapped.amount = v;
      else if (k === "closedate") mapped.closeDate = String(v).slice(0, 10);
      else mapped[k] = v;
    }
    const res = await espoFetch(`/Opportunity/${id}`, {
      method: "PUT",
      body: JSON.stringify(mapped),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { id: string };
    void invalidateEspoListCaches();
    return { id: j.id };
  } catch {
    return null;
  }
}

export async function moveDealStage(id: string, stageId: string): Promise<{ id: string } | null> {
  const pipelines = (await getPipelines()) as Array<{ stages: { id: string }[] }>;
  const knownStages = pipelines[0]?.stages.map((s) => s.id) ?? [];
  if (!knownStages.includes(stageId)) {
    console.error(
      `[EspoCRM] moveDealStage: unrecognized stageId (${knownStages.length} valid stages exist)`
    );
    return null;
  }
  return updateDeal(id, { dealstage: stageId });
}

export async function getDealsByStage(): Promise<Record<string, unknown[]>> {
  const { value } = await readThrough(
    "espocrm:getDealsByStage",
    {},
    async () => {
      try {
        const all = await espoListAll<{ stage: string }>("Opportunity", {
          select: "name,amount,stage,closeDate,createdAt,probability",
        });
        return Object.groupBy(all, (d) => d.stage ?? "Unknown") as Record<string, unknown[]>;
      } catch {
        return {};
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.pipeline, acceptStaleSeconds: 300 }
  );
  return value;
}

/* ─── Notes ───────────────────────────────────────────────────────────────── */

/** Create a Note (Stream post) on an Opportunity. */
export async function createNote(dealId: string, body: string): Promise<{ id: string } | null> {
  try {
    const res = await espoFetch("/Note", {
      method: "POST",
      body: JSON.stringify({
        type: "Post",
        post: body,
        parentType: "Opportunity",
        parentId: dealId,
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { id: string };
    void invalidateEspoListCaches();
    return { id: j.id };
  } catch {
    return null;
  }
}

/** Create a Note on a Contact's stream. */
export async function createContactNote(
  contactId: string,
  body: string
): Promise<{ id: string } | null> {
  try {
    const res = await espoFetch("/Note", {
      method: "POST",
      body: JSON.stringify({
        type: "Post",
        post: body,
        parentType: "Contact",
        parentId: contactId,
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { id: string };
    void invalidateEspoContactCaches(contactId);
    return { id: j.id };
  } catch {
    return null;
  }
}

/** List notes for an Opportunity. */
export async function listNotes(dealId: string): Promise<unknown[]> {
  try {
    const res = await espoFetch(
      `/Opportunity/${dealId}/notes?` +
        new URLSearchParams({ maxSize: "100", select: "post,createdAt,type" }).toString()
    );
    if (!res.ok) return [];
    return (((await res.json()) as { list: unknown[] }).list ?? []) as unknown[];
  } catch {
    return [];
  }
}

/** Pipeline stats: count + total value per stage. */
export async function getPipelineStats(range?: {
  since?: string;
  until?: string;
}): Promise<{
  totalDeals: number;
  totalValue: number;
  byStage: Record<string, { count: number; value: number }>;
}> {
  const empty = {
    totalDeals: 0,
    totalValue: 0,
    byStage: {} as Record<string, { count: number; value: number }>,
  };
  const hasRange = Boolean(range?.since || range?.until);
  const { value } = await readThrough(
    `espocrm:getPipelineStats:${range?.since ?? ""}:${range?.until ?? ""}`,
    {},
    async () => {
      try {
        const all = hasRange
          ? await espoListAllWhere<{ stage: string; amount: number | null }>(
              "Opportunity",
              createdAtRangeWhere(range ?? {}),
              ["stage", "amount"]
            )
          : await espoListAll<{ stage: string; amount: number | null }>("Opportunity", {
              select: "stage,amount",
            });
        const byStage: Record<string, { count: number; value: number }> = {};
        let totalValue = 0;
        for (const d of all) {
          const stage = d.stage ?? "Unknown";
          const val = Number(d.amount ?? 0) || 0;
          if (!byStage[stage]) byStage[stage] = { count: 0, value: 0 };
          byStage[stage].count++;
          byStage[stage].value += val;
          totalValue += val;
        }
        return { totalDeals: all.length, totalValue, byStage };
      } catch {
        return empty;
      }
    },
    { ttlSeconds: ESPO_CACHE_TTL.pipeline, acceptStaleSeconds: 300 }
  );
  return value;
}

/**
 * Associate an Opportunity with a Contact. EspoCRM uses link-based relations;
 * the `contacts` link on Opportunity is many-to-many, so we POST to the link.
 */
export async function associateDealWithContact(dealId: string, contactId: string): Promise<void> {
  try {
    await espoFetch(`/Opportunity/${dealId}/contacts`, {
      method: "POST",
      body: JSON.stringify({ id: contactId }),
    });
  } catch (err) {
    console.error("[EspoCRM] associateDealWithContact error:", err);
  }
}

/* ─── Funnel audit (Tolstova stage counts) ────────────────────────────────── */

export interface FunnelLeadRow {
  status?: string | null;
  source?: string | null;
  description?: string | null;
  emailAddress?: string | null;
}

export interface FunnelOpportunityRow {
  stage?: string | null;
}

export interface FunnelStageData {
  leads: FunnelLeadRow[] | null;
  opportunities: FunnelOpportunityRow[] | null;
}

/**
 * Raw rows for the admin funnel audit — Lead status/source and Opportunity
 * stage across the whole CRM (paginated). Returns null per entity on
 * failure so the caller can distinguish "CRM down" from "zero rows".
 * Mirrors cu130-slim funnel_audit.py semantics.
 */
export async function getFunnelStageData(): Promise<FunnelStageData> {
  const [leads, opportunities] = await Promise.all([
    espoListAll<FunnelLeadRow>("Lead", { select: "status,source,description,emailAddress" }).catch(
      (err) => {
        console.warn("[EspoCRM] getFunnelStageData Lead fetch failed:", err);
        return null;
      }
    ),
    espoListAll<FunnelOpportunityRow>("Opportunity", { select: "stage" }).catch((err) => {
      console.warn("[EspoCRM] getFunnelStageData Opportunity fetch failed:", err);
      return null;
    }),
  ]);
  return { leads, opportunities };
}
