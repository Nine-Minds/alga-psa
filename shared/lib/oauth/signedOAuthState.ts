/**
 * Provider-agnostic signed OAuth state (mechanism A).
 *
 * Wire format: `base64url(payloadJson).base64url(hmacSha256)`. The payload binds
 * tenant, initiating user, purpose, record id, OAuth client id and canonical
 * redirect URI, plus a random nonce and expiry. Single-use is enforced by the
 * caller atomically consuming the nonce (see the integrations nonce store).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface SignedOAuthStatePayload {
  purpose: string;
  tenant: string;
  userId: string;
  recordId?: string;
  clientId?: string;
  redirectUri?: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  /** Optional non-secret provider-specific context. */
  context?: Record<string, string | number | boolean | null>;
}

export const SIGNED_OAUTH_STATE_TTL_SECONDS = 10 * 60;

function b64u(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

export function signOAuthStateSegment(payloadEncoded: string, secret: string): string {
  return b64u(createHmac('sha256', secret).update(payloadEncoded).digest());
}

/** Sign an arbitrary JSON-serialisable payload. Returns `payload.signature`. */
export function signStateToken(payload: unknown, secret: string): string {
  if (!secret || !secret.trim()) {
    throw new Error('OAuth state signing secret is not configured');
  }
  const payloadEncoded = b64u(JSON.stringify(payload));
  return `${payloadEncoded}.${signOAuthStateSegment(payloadEncoded, secret)}`;
}

/** Verify signature and return the raw parsed payload, or null. */
export function verifyStateTokenSignature(
  token: string | null | undefined,
  secret: string | null | undefined
): unknown | null {
  if (!token || !secret) return null;
  const [payloadEncoded, signature, extra] = token.split('.');
  if (!payloadEncoded || !signature || extra) return null;
  const expected = Buffer.from(signOAuthStateSegment(payloadEncoded, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  try {
    return JSON.parse(Buffer.from(payloadEncoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function createSignedOAuthState(input: {
  purpose: string;
  tenant: string;
  userId: string;
  recordId?: string;
  clientId?: string;
  redirectUri?: string;
  context?: SignedOAuthStatePayload['context'];
  secret: string;
  ttlSeconds?: number;
}): { token: string; payload: SignedOAuthStatePayload } {
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload: SignedOAuthStatePayload = {
    purpose: input.purpose,
    tenant: input.tenant,
    userId: input.userId,
    ...(input.recordId ? { recordId: input.recordId } : {}),
    ...(input.clientId ? { clientId: input.clientId } : {}),
    ...(input.redirectUri ? { redirectUri: new URL(input.redirectUri).toString() } : {}),
    ...(input.context ? { context: input.context } : {}),
    nonce: randomBytes(24).toString('hex'),
    issuedAt,
    expiresAt: issuedAt + (input.ttlSeconds ?? SIGNED_OAUTH_STATE_TTL_SECONDS),
  };
  return { token: signStateToken(payload, input.secret), payload };
}

/**
 * Verify signature, shape, expiry and (optionally) the expected purpose.
 * Returns null on any failure.
 */
export function validateSignedOAuthState(input: {
  token: string | null | undefined;
  secret: string | null | undefined;
  expectedPurpose?: string;
  now?: number;
}): SignedOAuthStatePayload | null {
  const raw = verifyStateTokenSignature(input.token, input.secret) as Partial<SignedOAuthStatePayload> | null;
  if (!raw || typeof raw !== 'object') return null;
  if (
    typeof raw.purpose !== 'string' ||
    typeof raw.tenant !== 'string' ||
    typeof raw.userId !== 'string' ||
    typeof raw.nonce !== 'string' ||
    typeof raw.issuedAt !== 'number' ||
    typeof raw.expiresAt !== 'number'
  ) {
    return null;
  }
  if (input.expectedPurpose !== undefined && raw.purpose !== input.expectedPurpose) return null;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (raw.issuedAt > now + 60 || raw.expiresAt <= now) return null;
  return raw as SignedOAuthStatePayload;
}
