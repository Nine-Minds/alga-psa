import crypto from 'crypto';
import type { Knex } from 'knex';

/**
 * Remember-device ("known device") 2FA skip.
 *
 * The device is recognised by a random 256-bit token held in an HttpOnly cookie, NOT by the
 * User-Agent (which any caller can replay). Only the SHA-256 of the token is stored, bound to
 * (tenant, user) with an expiry and revocation. The token is minted only after a successful TOTP.
 * Decision: lifetime 30 days, dedicated table `remember_device_tokens`.
 */
export const REMEMBER_DEVICE_COOKIE = 'alga_remember_device';
export const REMEMBER_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TABLE = 'remember_device_tokens';

export function hashRememberDeviceToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateRememberDeviceToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function parseCookieHeader(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim();
      return value || undefined;
    }
  }
  return undefined;
}

/** Store a new token for (tenant, user); returns the raw token to put in the cookie. */
export async function issueRememberDeviceToken(
  knex: Knex,
  params: { tenant: string; userId: string; userAgent?: string | null; now?: Date },
): Promise<{ token: string; expiresAt: Date }> {
  const now = params.now ?? new Date();
  const token = generateRememberDeviceToken();
  const expiresAt = new Date(now.getTime() + REMEMBER_DEVICE_TTL_MS);
  await knex(TABLE).insert({
    tenant: params.tenant,
    user_id: params.userId,
    token_hash: hashRememberDeviceToken(token),
    user_agent: params.userAgent ? params.userAgent.slice(0, 512) : null,
    created_at: now,
    expires_at: expiresAt,
  });
  return { token, expiresAt };
}

/** True only for an unexpired, unrevoked token issued to exactly this tenant and user. */
export async function verifyRememberDeviceToken(
  knex: Knex,
  params: { tenant: string; userId: string; token: string | undefined; now?: Date },
): Promise<boolean> {
  if (!params.token) return false;
  const now = params.now ?? new Date();
  const updated = await knex(TABLE)
    .where({ tenant: params.tenant, user_id: params.userId, token_hash: hashRememberDeviceToken(params.token) })
    .whereNull('revoked_at')
    .where('expires_at', '>', now)
    .update({ last_used_at: now });
  return Number(updated) === 1;
}

export async function revokeRememberDeviceTokensForUser(
  knex: Knex,
  params: { tenant: string; userId: string; now?: Date },
): Promise<number> {
  const n = await knex(TABLE)
    .where({ tenant: params.tenant, user_id: params.userId })
    .whereNull('revoked_at')
    .update({ revoked_at: params.now ?? new Date() });
  return Number(n);
}
