/**
 * authserv-ids whose topmost Authentication-Results block we accept as written by the
 * provider's own receiving MTA rather than by the sender. Compared exactly and
 * case-insensitively after the header is unfolded and comments are stripped.
 */

/**
 * Gmail: Google stamps `Authentication-Results: mx.google.com; spf=...; dkim=...; dmarc=...`
 * at the top of every delivered message. Source: Google Workspace Admin Help, "Message
 * headers" / "Read the full message header" (Authentication-Results line).
 */
export const GOOGLE_TRUSTED_AUTHSERV_IDS: readonly string[] = ['mx.google.com'];

/**
 * Microsoft 365 / Exchange Online (Graph and MIME fetch). Sources:
 *  - `mx.microsoft.com`: authserv-id Microsoft's inbound edge writes in
 *    `ARC-Authentication-Results: i=1; mx.microsoft.com 1; spf=...` and in
 *    `Authentication-Results` on Exchange Online / outlook.com delivered mail.
 *  - Exchange Online frequently writes `Authentication-Results: spf=pass (...) ...` with NO
 *    authserv-id (Microsoft Learn Q&A "Authentication-results header written by Outlook
 *    violates RFC"; Learn "Anti-spam message headers in Microsoft 365"). That form is
 *    accepted for Microsoft providers only via MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID, and
 *    still only as the topmost block.
 * Completeness of this list has NOT been confirmed against Microsoft documentation.
 */
export const MICROSOFT_TRUSTED_AUTHSERV_IDS: readonly string[] = ['mx.microsoft.com'];
export const MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID = true;

/**
 * Per-mailbox trusted authserv-ids (IMAP `trusted_authserv_ids`). This is the single
 * normalizer: ingestion reads the stored column through it, and the settings action
 * validates admin input through it, so the two can never disagree about what an id is.
 */
export const MAX_TRUSTED_AUTHSERV_IDS = 20;
export const MAX_TRUSTED_AUTHSERV_ID_LENGTH = 253;
/** One RFC 8601 authserv-id token: no whitespace, `;`, `=`, comment/quote/list punctuation. */
const AUTHSERV_ID_TOKEN = /^[^\s;=()"'<>,\\]+$/;

export interface TrustedAuthservIdsPartition {
  /** Trimmed, lower-cased, de-duplicated, plausible ids (at most MAX_TRUSTED_AUTHSERV_IDS). */
  ids: string[];
  /** Non-empty entries that are not a plausible authserv-id token. */
  invalid: string[];
  /** More distinct valid ids were supplied than the cap allows. */
  overflow: boolean;
}

export function partitionTrustedAuthservIds(value: unknown): TrustedAuthservIdsPartition {
  let list: unknown = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return { ids: [], invalid: [], overflow: false }; }
  }
  const ids: string[] = [];
  const invalid: string[] = [];
  let overflow = false;
  if (!Array.isArray(list)) return { ids, invalid, overflow };
  for (const item of list) {
    if (typeof item !== 'string') { invalid.push(String(item)); continue; }
    const id = item.trim().toLowerCase();
    if (!id) continue;
    if (id.length > MAX_TRUSTED_AUTHSERV_ID_LENGTH || !AUTHSERV_ID_TOKEN.test(id)) { invalid.push(item); continue; }
    if (ids.includes(id)) continue;
    if (ids.length >= MAX_TRUSTED_AUTHSERV_IDS) { overflow = true; continue; }
    ids.push(id);
  }
  return { ids, invalid, overflow };
}

/** Lenient read path: anything implausible is dropped, so a bad stored value trusts nothing extra. */
export function normalizeTrustedAuthservIds(value: unknown): string[] {
  return partitionTrustedAuthservIds(value).ids;
}

/**
 * Write path (settings action / provider service): same normalizer, but implausible input is
 * an error rather than silently dropped, so an admin never believes an id is trusted when it
 * was discarded. Returns the canonical list to store.
 */
export function parseTrustedAuthservIdsForWrite(value: unknown): string[] {
  if (value !== null && value !== undefined && !Array.isArray(value)) {
    throw new Error('Trusted authserv-ids must be a list of strings');
  }
  const { ids, invalid, overflow } = partitionTrustedAuthservIds(value ?? []);
  if (invalid.length > 0) {
    throw new Error(
      `Invalid trusted authserv-id: ${invalid.map((v) => JSON.stringify(v)).join(', ')}. ` +
      'An authserv-id is a single hostname-like token with no spaces, ";" or "=".'
    );
  }
  if (overflow) {
    throw new Error(`At most ${MAX_TRUSTED_AUTHSERV_IDS} trusted authserv-ids are allowed`);
  }
  return ids;
}

/** Settings-form text <-> list: entries are comma/newline separated (never split on spaces, which are invalid inside an id). */
export function splitTrustedAuthservIdsInput(text: string | null | undefined): string[] {
  return String(text ?? '').split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean);
}

export function joinTrustedAuthservIds(ids: ReadonlyArray<string> | null | undefined): string {
  return (ids ?? []).join(', ');
}
