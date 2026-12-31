export interface CheckoutUserHolderIdentity {
  /** Primary key presented in Configure (email lowercase, else external id, else display name). */
  key: string | null;
  rawEmail: string | null;
  emailLower: string | null;
  extId: string | null;
  extLower: string | null;
  name: string | null;
  nameLower: string | null;
}

function asTrimmedNonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts normalized MSP user holder identity fields from a staged checkout
 * payload so Configure, preflight planning, and apply resolve `userMapping`
 * keys identically.
 */
export function extractCheckoutUserHolderIdentity(
  payload: Record<string, unknown>,
): CheckoutUserHolderIdentity {
  const rawEmail = asTrimmedNonEmpty(payload.holder_user_email);
  const emailLower = rawEmail ? rawEmail.toLowerCase() : null;
  const extId = asTrimmedNonEmpty(payload.holder_external_identifier);
  const extLower = extId ? extId.toLowerCase() : null;
  const name = asTrimmedNonEmpty(payload.holder_name);
  const nameLower = name ? name.toLowerCase() : null;
  const key = emailLower ?? extId ?? name;

  return {
    key,
    rawEmail,
    emailLower,
    extId,
    extLower,
    name,
    nameLower,
  };
}

function readOwnMapping(
  userMapping: Record<string, string>,
  key: string | null,
): string | null {
  if (!key || !Object.prototype.hasOwnProperty.call(userMapping, key)) {
    return null;
  }
  return asTrimmedNonEmpty(userMapping[key]);
}

/**
 * Looks up an operator-configured MSP user mapping for a staged checkout
 * holder, checking email (normalized/raw), external identifier, and display
 * name in priority order.
 */
export function lookupMappedCheckoutUserId(
  userMapping: Record<string, string> | undefined,
  payload: Record<string, unknown>,
): string | null {
  if (!userMapping) return null;
  const identity = extractCheckoutUserHolderIdentity(payload);

  const direct =
    readOwnMapping(userMapping, identity.emailLower) ??
    readOwnMapping(userMapping, identity.rawEmail) ??
    readOwnMapping(userMapping, identity.extId) ??
    readOwnMapping(userMapping, identity.extLower) ??
    readOwnMapping(userMapping, identity.name) ??
    readOwnMapping(userMapping, identity.nameLower);
  if (direct) return direct;

  const normalizedCandidates = [identity.emailLower, identity.extLower, identity.nameLower].filter(
    (candidate): candidate is string => candidate !== null,
  );
  if (normalizedCandidates.length === 0) return null;

  for (const candidate of normalizedCandidates) {
    for (const [rawKey, rawValue] of Object.entries(userMapping)) {
      if (rawKey.trim().toLowerCase() === candidate) {
        const mapped = asTrimmedNonEmpty(rawValue);
        if (mapped) return mapped;
      }
    }
  }

  return null;
}
