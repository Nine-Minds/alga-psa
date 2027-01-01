import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { LICENSE_PUBLIC_KEYS } from './license-keys';
import type { LicenseClaims, LicenseVerifyResult } from './license-types';

/** Clock-skew tolerance in seconds. */
const CLOCK_SKEW_SECONDS = 60;

/** Expected JWT issuer. */
const EXPECTED_ISSUER = 'nineminds-license';

// A normal ES256 license contains a compact header and a small fixed claim set.
// Allow up to 16 KiB for customer identifiers and future signed claim additions.
export const MAX_LICENSE_TOKEN_LENGTH = 16 * 1024;
export const LICENSE_VERIFY_CACHE_CAPACITY = 256;
const VERIFY_CACHE_TTL_MS = 5 * 60 * 1000;

const verifyCache = new Map<string, { result: LicenseVerifyResult; expiresAt: number }>();

/**
 * Clears the in-process verification cache.
 * Call this after storing a new license token so the next request re-verifies.
 */
export function clearLicenseVerifyCache(): void {
  verifyCache.clear();
}

/**
 * Verifies an offline license token (ES256 signed JWT).
 *
 * Checks: signature (against baked-in public keys keyed by kid), issuer,
 * expiry (with clock-skew tolerance), and tier validity.
 *
 * Implemented directly on node:crypto rather than a JWT library. This package
 * is compiled into consumers' dist trees (e.g. the temporal worker), where a
 * third-party runtime dependency is not guaranteed to be installed — a bare
 * import here shipped as ERR_MODULE_NOT_FOUND in production. The verification
 * surface is deliberately narrow (ES256 only, fixed issuer, baked-in keys, no
 * algorithm negotiation), so stdlib verification is both sufficient and safer
 * to package. Keep it dependency-free.
 *
 * Valid results are cached up to their expiry and the cache TTL.
 */
export function verifyLicense(token: string): LicenseVerifyResult {
  if (typeof token !== 'string' || token.length > MAX_LICENSE_TOKEN_LENGTH) {
    return { valid: false, reason: 'malformed' };
  }
  const now = Date.now();
  const cached = verifyCache.get(token);
  if (cached) {
    verifyCache.delete(token);
    if (cached.expiresAt > now) {
      verifyCache.set(token, cached);
      return cached.result;
    }
  }

  const result = verifyLicenseUncached(token);
  if (result.valid) {
    const expiresAt = Math.min(now + VERIFY_CACHE_TTL_MS, (result.claims.exp + CLOCK_SKEW_SECONDS) * 1000);
    if (verifyCache.size >= LICENSE_VERIFY_CACHE_CAPACITY) {
      const oldest = verifyCache.keys().next();
      if (!oldest.done) verifyCache.delete(oldest.value);
    }
    verifyCache.set(token, { result, expiresAt });
  }
  return result;
}

/** Per-kid parsed key cache (createPublicKey is not free). */
const keyCache = new Map<string, KeyObject>();

function publicKeyFor(kid: string): KeyObject | null {
  const cached = keyCache.get(kid);
  if (cached) return cached;
  const pem = Object.hasOwn(LICENSE_PUBLIC_KEYS, kid) ? LICENSE_PUBLIC_KEYS[kid] : undefined;
  if (!pem) return null;
  const key = createPublicKey(pem);
  keyCache.set(kid, key);
  return key;
}

/** Strict base64url segment → parsed JSON object, or null. */
function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function verifyLicenseUncached(token: string): LicenseVerifyResult {
  if (typeof token !== 'string') {
    return { valid: false, reason: 'malformed' };
  }

  const segments = token.split('.');
  if (segments.length !== 3) {
    return { valid: false, reason: 'malformed' };
  }
  const [headerSegment, payloadSegment, signatureSegment] = segments;

  const header = decodeJsonSegment(headerSegment);
  if (!header) {
    return { valid: false, reason: 'malformed' };
  }

  // kid is resolved before anything else: without it there is no key to
  // verify against, and 'unknown_kid' is the more actionable failure.
  const kid = header.kid;
  if (typeof kid !== 'string' || !kid) {
    return { valid: false, reason: 'unknown_kid' };
  }
  const publicKey = publicKeyFor(kid);
  if (!publicKey) {
    return { valid: false, reason: 'unknown_kid' };
  }

  // ES256 only — no algorithm negotiation.
  if (header.alg !== 'ES256') {
    return { valid: false, reason: 'bad_signature' };
  }

  if (!signatureSegment || !/^[A-Za-z0-9_-]+$/.test(signatureSegment)) {
    return { valid: false, reason: 'bad_signature' };
  }
  const signature = Buffer.from(signatureSegment, 'base64url');
  const signingInput = Buffer.from(`${headerSegment}.${payloadSegment}`);
  let signatureOk = false;
  try {
    // JWS ES256 signatures are the raw r||s (IEEE P1363) form, not DER.
    signatureOk = cryptoVerify(
      'sha256',
      signingInput,
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      signature
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return { valid: false, reason: 'bad_signature' };
  }

  const payload = decodeJsonSegment(payloadSegment);
  if (!payload) {
    return { valid: false, reason: 'malformed' };
  }

  if (payload.iss !== EXPECTED_ISSUER) {
    return { valid: false, reason: 'malformed' };
  }

  const nowSeconds = Date.now() / 1000;
  if (typeof payload.nbf === 'number' && nowSeconds + CLOCK_SKEW_SECONDS < payload.nbf) {
    return { valid: false, reason: 'malformed' };
  }
  if (typeof payload.exp === 'number' && nowSeconds - CLOCK_SKEW_SECONDS >= payload.exp) {
    return {
      valid: false,
      reason: 'expired',
      expiredAt: payload.exp,
      ...(typeof payload.aud === 'string' && payload.aud.trim() ? { aud: payload.aud } : {}),
    };
  }

  // Validate required claims.
  const { sub, cust, tier: encodedTier, iat, exp } = payload;
  if (
    typeof sub !== 'string' || !sub ||
    typeof cust !== 'string' || !cust ||
    (encodedTier !== 'pro' && encodedTier !== 'premium') ||
    typeof iat !== 'number' || !Number.isFinite(iat) ||
    typeof exp !== 'number' || !Number.isFinite(exp)
  ) {
    return { valid: false, reason: 'malformed' };
  }

  if (
    (payload.aud !== undefined && (typeof payload.aud !== 'string' || !payload.aud.trim())) ||
    (payload.co_managed_seats !== undefined && (
      typeof payload.co_managed_seats !== 'number' ||
      !Number.isSafeInteger(payload.co_managed_seats) ||
      payload.co_managed_seats < 0
    ))
  ) {
    return { valid: false, reason: 'malformed' };
  }

  const claims: LicenseClaims = {
    iss: EXPECTED_ISSUER,
    sub,
    cust,
    // Premium licenses issued before the tier consolidation retain their
    // entitlement, but Premium is never exposed as an active LicenseTier.
    tier: 'pro',
    iat,
    exp,
    ...(typeof payload.seats === 'number' ? { seats: payload.seats } : {}),
    ...(typeof payload.aud === 'string' ? { aud: payload.aud } : {}),
    ...(typeof payload.co_managed_seats === 'number' ? { co_managed_seats: payload.co_managed_seats } : {}),
  };

  return { valid: true, claims };
}
