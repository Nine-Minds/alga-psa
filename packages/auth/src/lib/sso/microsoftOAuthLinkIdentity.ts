/**
 * Microsoft OAuth link identity helpers.
 *
 * A stored Microsoft `user_auth_accounts.provider_account_id` counts as a genuine
 * Entra object ID (`oid`) only when it has canonical GUID shape (8-4-4-4-12 hex,
 * case-insensitive after trimming) and does not equal the row's own Alga `user_id`.
 *
 * Legacy rows written prior to f638e51380 (storing the user's own `user_id`),
 * bulk-SSO/backfill rows (storing a lower-cased email address), and pairwise OIDC
 * `sub` values are unverified placeholders rather than verified Microsoft Entra
 * object IDs and must be treated as unlinked so existing users are not locked out
 * as identity conflicts and authorized linking flows can upgrade the row in place.
 */

const CANONICAL_GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * PostgreSQL + Citus-safe (`IMMUTABLE`, locale-independent) SQL predicate that
 * normalizes `user_auth_accounts.provider_account_id` consistently with
 * JavaScript's `String.prototype.trim().toLowerCase()`.
 *
 * Bare PostgreSQL `trim(text)` strips only ASCII space (`U+0020`), so a legacy
 * `provider_account_id` padded with `\t`, `\n`, `\r`, `\f`, `\v` (`\u000b`),
 * NBSP (`\u00a0`), BOM (`\ufeff`), or other Unicode whitespace would count as a
 * genuine Entra OID in JS while escaping SQL reverse-ownership checks.
 *
 * PostgreSQL `E'...'` escape strings treat `\v` as literal `'v'`, so vertical
 * tab is explicitly encoded as `\u000b`.
 */
export const MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL =
  "lower(trim(both E' \\t\\n\\r\\f\\u000b\\u00a0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff' from provider_account_id)) = ?";

function toTrimmedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isCanonicalEntraObjectIdShape(value: string): boolean {
  return CANONICAL_GUID_PATTERN.test(value);
}

/**
 * Returns true iff `providerAccountId` is a non-empty placeholder value rather than
 * a genuine Microsoft Entra object ID (`oid`) — i.e., it does not have canonical
 * 8-4-4-4-12 GUID shape (such as a bulk-SSO email or pairwise `sub`) or it matches
 * `userId` case-insensitively after trimming.
 */
export function isLegacyMicrosoftPlaceholderAccountId(
  providerAccountId: unknown,
  userId: unknown,
): boolean {
  const stored = toTrimmedNonEmptyString(providerAccountId);
  if (!stored) {
    return false;
  }
  if (!isCanonicalEntraObjectIdShape(stored)) {
    return true;
  }
  const ownUserId = toTrimmedNonEmptyString(userId);
  if (!ownUserId) {
    return false;
  }
  return stored.toLowerCase() === ownUserId.toLowerCase();
}

/**
 * Returns the trimmed stored Microsoft `provider_account_id` iff it can be a
 * genuine Entra object ID (canonical 8-4-4-4-12 GUID shape and not equal to
 * `userId`, case-insensitively after trimming); otherwise returns `undefined`.
 */
export function resolveEffectiveMicrosoftProviderAccountId(
  providerAccountId: unknown,
  userId: unknown,
): string | undefined {
  const stored = toTrimmedNonEmptyString(providerAccountId);
  if (!stored) {
    return undefined;
  }
  if (isLegacyMicrosoftPlaceholderAccountId(stored, userId)) {
    return undefined;
  }
  return stored;
}
