/**
 * Legacy Microsoft OAuth link identity helpers.
 *
 * Prior to f638e51380 (2026-04-24), `extractProviderAccountId` stored NextAuth's
 * fallback `account.providerAccountId` (which equaled the user's own Alga `user_id`)
 * into `user_auth_accounts.provider_account_id`. Such rows are legacy placeholders
 * rather than verified Microsoft Entra object IDs (`oid`) and must be treated as
 * unlinked so existing users are not locked out as identity conflicts and authorized
 * linking flows can upgrade the row in place.
 */

function toTrimmedNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Returns true iff `providerAccountId` and `userId` are both non-empty strings
 * that match case-insensitively after trimming.
 */
export function isLegacyMicrosoftPlaceholderAccountId(
  providerAccountId: unknown,
  userId: unknown,
): boolean {
  const stored = toTrimmedNonEmptyString(providerAccountId);
  const ownUserId = toTrimmedNonEmptyString(userId);
  if (!stored || !ownUserId) {
    return false;
  }
  return stored.toLowerCase() === ownUserId.toLowerCase();
}

/**
 * Returns the trimmed stored Microsoft `provider_account_id`, or `undefined` when
 * the value is empty or is a legacy placeholder equal to `userId`.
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
