import crypto from 'crypto';
import { z } from 'zod';
import type { Knex } from 'knex';
import { TIER_FEATURES } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { getConnection } from '../db/db';
import { ApiKeyService, assertActiveInternalUser } from '@alga-psa/auth';
import { findUserByIdForApi } from '@alga-psa/users/actions';
import { runWithTenant } from '../db';

import { ForbiddenError, UnauthorizedError } from '../api/middleware/apiMiddleware';
import { isEnterpriseEdition } from '../features';
import { auditLog } from '../logging/auditLog';
import { enforceMobileOttExchangeLimit, enforceMobileRefreshLimit } from '../security/mobileAuthRateLimiting';
import { TierAccessError, assertTenantTierAccess } from '../tier-gating/assertTierAccess';

let connectionFactory = getConnection;
const MOBILE_AUTH_TENANT_DISCOVERY = 'tenant-discovery';

export function __setMobileAuthConnectionFactoryForTests(factory: typeof getConnection): void {
  connectionFactory = factory;
}

export function __resetMobileAuthTestState(): void {
  connectionFactory = getConnection;
}

export const mobileDeviceSchema = z
  .object({
    platform: z.string().optional(),
    appVersion: z.string().optional(),
    buildVersion: z.string().optional(),
    deviceId: z.string().optional(),
  })
  .optional();

export const exchangeOttSchema = z.object({
  ott: z.string().min(1),
  state: z.string().min(1),
  device: mobileDeviceSchema,
});

export const refreshSessionSchema = z.object({
  refreshToken: z.string().min(1),
  device: mobileDeviceSchema,
});

export const revokeSessionSchema = z.object({
  refreshToken: z.string().min(1),
});

export type MobileAuthConfig = {
  hostedDomainAllowlist: string[];
  ottTtlSec: number;
  accessTtlSec: number;
  refreshTtlSec: number;
};

export function getMobileAuthConfig(): MobileAuthConfig {
  const parseNumber = (key: string, fallback: number) => {
    const raw = process.env[key];
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const allowlist = (process.env.ALGA_MOBILE_HOST_ALLOWLIST ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    hostedDomainAllowlist: allowlist,
    ottTtlSec: parseNumber('ALGA_MOBILE_OTT_TTL_SEC', 60),
    accessTtlSec: parseNumber('ALGA_MOBILE_ACCESS_TTL_SEC', 8 * 60 * 60),
    refreshTtlSec: parseNumber('ALGA_MOBILE_REFRESH_TTL_SEC', 30 * 24 * 60 * 60),
  };
}

function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export type IssuedOtt = { ott: string; expiresAtMs: number };

/**
 * Mobile access is for active internal (licensed MSP staff) users only. Re-read from the
 * database on every issue/exchange/refresh so a client user, a non-interactive user or a
 * deactivated internal user can never obtain or keep a mobile session. Fails closed.
 */
export async function assertMobileUserAllowed(tenantId: string, userId: string): Promise<void> {
  if (!(await assertActiveInternalUser(userId, tenantId))) {
    throw new ForbiddenError('Mobile app access is not available for this account');
  }
}

export async function issueMobileOtt(input: {
  tenantId: string;
  userId: string;
  sessionId?: string | null;
  state: string;
  metadata?: Record<string, unknown>;
}): Promise<IssuedOtt> {
  await assertMobileUserAllowed(input.tenantId, input.userId);

  const config = getMobileAuthConfig();

  const ott = generateOpaqueToken(24);
  const ottHash = sha256(ott);
  const expiresAt = new Date(Date.now() + config.ottTtlSec * 1000);

  const knex = await connectionFactory(null);
  const [row] = await tenantDb(knex, input.tenantId).table('mobile_auth_otts')
    .insert({
      tenant: input.tenantId,
      user_id: input.userId,
      session_id: input.sessionId ?? null,
      ott_hash: ottHash,
      state: input.state,
      expires_at: expiresAt,
      used_at: null,
      metadata: input.metadata ?? null,
    })
    .returning(['mobile_auth_ott_id']);

  const ottId = (row as any)?.mobile_auth_ott_id as string | undefined;
  if (ottId) {
    await safeAuditLog({
      tenantId: input.tenantId,
      userId: input.userId,
      operation: 'MOBILE_AUTH_OTT_ISSUED',
      recordId: ottId,
      details: {
        expiresAt: expiresAt.toISOString(),
        sessionId: input.sessionId ?? null,
      },
    });
  }

  return { ott, expiresAtMs: expiresAt.getTime() };
}

type ConsumedOtt = {
  mobile_auth_ott_id: string;
  tenant: string;
  user_id: string;
  session_id: string | null;
};

async function consumeMobileOtt(input: {
  ott: string;
  state: string;
  deviceId?: string;
}): Promise<ConsumedOtt | null> {
  const knex = await connectionFactory(null);
  const ottHash = sha256(input.ott);

  const rows = await tenantDb(knex, MOBILE_AUTH_TENANT_DISCOVERY)
    .unscoped('mobile_auth_otts', 'tenant discovery from mobile one-time token exchange')
    .where({ ott_hash: ottHash, state: input.state })
    .whereNull('used_at')
    .where('expires_at', '>', knex.fn.now())
    .update(
      {
        used_at: knex.fn.now(),
        device_id: input.deviceId ?? null,
      },
      ['mobile_auth_ott_id', 'tenant', 'user_id', 'session_id'],
    );

  const row = (rows as any[])[0] as ConsumedOtt | undefined;
  return row ?? null;
}

type RefreshTokenRow = {
  mobile_refresh_token_id: string;
  tenant: string;
  user_id: string;
  api_key_id: string | null;
  token_hash: string;
  expires_at: Date;
  revoked_at: Date | null;
  replaced_by_id: string | null;
};

async function getActiveRefreshTokenByHash(hash: string, trx?: Knex | Knex.Transaction): Promise<RefreshTokenRow | null> {
  const db = trx ?? await connectionFactory(null);
  let query = tenantDb(db, MOBILE_AUTH_TENANT_DISCOVERY)
    .unscoped('mobile_refresh_tokens', 'tenant discovery from mobile refresh token hash')
    .where({ token_hash: hash })
    .whereNull('revoked_at')
    .where('expires_at', '>', db.fn.now());

  if (trx) {
    query = query.forUpdate();
  }

  const row = await query.first();
  return (row as RefreshTokenRow) ?? null;
}

async function insertRefreshToken(input: {
  tenantId: string;
  userId: string;
  apiKeyId?: string | null;
  expiresAt: Date;
  deviceId?: string;
  device?: Record<string, unknown>;
}, trx?: Knex | Knex.Transaction): Promise<{ token: string; id: string }> {
  const token = generateOpaqueToken(32);
  const tokenHash = sha256(token);
  const db = trx ?? await connectionFactory(null);

  const [row] = await tenantDb(db, input.tenantId).table('mobile_refresh_tokens')
    .insert({
      tenant: input.tenantId,
      user_id: input.userId,
      api_key_id: input.apiKeyId ?? null,
      token_hash: tokenHash,
      expires_at: input.expiresAt,
      revoked_at: null,
      replaced_by_id: null,
      last_used_at: null,
      device_id: input.deviceId ?? null,
      device: input.device ?? null,
    })
    .returning(['mobile_refresh_token_id']);

  const id = (row as any)?.mobile_refresh_token_id as string | undefined;
  if (!id) throw new Error('Failed to create refresh token');

  return { token, id };
}

async function revokeRefreshToken(input: { id: string; tenantId: string; replacedById?: string | null }, trx?: Knex | Knex.Transaction): Promise<void> {
  const db = trx ?? await connectionFactory(null);
  await tenantDb(db, input.tenantId).table('mobile_refresh_tokens')
    .where({ mobile_refresh_token_id: input.id })
    .update({
      revoked_at: db.fn.now(),
      replaced_by_id: input.replacedById ?? null,
      last_used_at: db.fn.now(),
    });
}

async function setRefreshTokenLastUsed(id: string, tenantId: string): Promise<void> {
  const knex = await connectionFactory(null);
  await tenantDb(knex, tenantId).table('mobile_refresh_tokens')
    .where({ mobile_refresh_token_id: id })
    .update({ last_used_at: knex.fn.now() });
}

export type ExchangeOttResult = {
  accessToken: string;
  refreshToken: string;
  expiresInSec: number;
  tenantId: string;
  user?: { id: string; email?: string; name?: string; avatarUrl?: string };
};

export async function exchangeOttForSession(input: z.infer<typeof exchangeOttSchema>): Promise<ExchangeOttResult> {
  const config = getMobileAuthConfig();

  const consumed = await consumeMobileOtt({ ott: input.ott, state: input.state, deviceId: input.device?.deviceId });
  if (!consumed) {
    throw new UnauthorizedError('Invalid or expired one-time token');
  }

  const tenantId = consumed.tenant;
  const userId = consumed.user_id;

  await enforceMobileOttExchangeLimit(`${tenantId}:${userId}`);
  await assertMobileUserAllowed(tenantId, userId);

  if (consumed.session_id) {
    const tenantKnex = await connectionFactory(tenantId);
    const session = await tenantDb(tenantKnex, tenantId).table('sessions')
      .where({ session_id: consumed.session_id })
      .first();

    if (!session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now()) {
      throw new UnauthorizedError('Login session is no longer valid');
    }
  }

  await assertMobileAccess(tenantId);

  const accessExpiresAt = new Date(Date.now() + config.accessTtlSec * 1000);
  const refreshExpiresAt = new Date(Date.now() + config.refreshTtlSec * 1000);

  const apiKeyRecord = await ApiKeyService.createApiKey(
    userId,
    'Mobile session',
    accessExpiresAt,
    {
      tenantId,
      purpose: 'mobile_session',
      metadata: {
        device: input.device ?? null,
      },
    },
  );

  try {
    const { token: refreshToken } = await insertRefreshToken({
      tenantId,
      userId,
      apiKeyId: apiKeyRecord.api_key_id,
      expiresAt: refreshExpiresAt,
      deviceId: input.device?.deviceId,
      device: input.device ? { ...input.device } : undefined,
    });

    await safeAuditLog({
      tenantId,
      userId,
      operation: 'MOBILE_AUTH_EXCHANGE',
      recordId: apiKeyRecord.api_key_id,
      details: {
        ottId: consumed.mobile_auth_ott_id,
        accessExpiresAt: accessExpiresAt.toISOString(),
        refreshExpiresAt: refreshExpiresAt.toISOString(),
        deviceId: input.device?.deviceId ?? null,
      },
    });

    const user = await runWithTenant(tenantId, async () => findUserByIdForApi(userId, tenantId));
    const name =
      user && (user.first_name || user.last_name)
        ? [user.first_name, user.last_name].filter(Boolean).join(' ')
        : undefined;

    return {
      accessToken: apiKeyRecord.api_key,
      refreshToken,
      expiresInSec: config.accessTtlSec,
      tenantId,
      user: user ? { id: userId, email: user.email ?? undefined, name, avatarUrl: user.avatarUrl ?? undefined } : { id: userId },
    };
  } catch (e) {
    // Best-effort cleanup: don't leave an active API key if refresh token creation fails.
    await ApiKeyService.deactivateApiKey(apiKeyRecord.api_key_id, tenantId).catch(() => {});
    throw e;
  }
}

async function assertMobileAccess(tenantId: string): Promise<void> {
  // Tier gating no-ops on CE, so gate the edition explicitly: mobile sign-in
  // is licensed (Cloud / EE appliance), not an open-source self-host feature.
  if (!isEnterpriseEdition()) {
    throw new ForbiddenError('Mobile app access is not available on this edition');
  }

  try {
    await assertTenantTierAccess(tenantId, TIER_FEATURES.MOBILE_ACCESS);
  } catch (error) {
    if (error instanceof TierAccessError) {
      throw new ForbiddenError('Mobile app access is not available on your plan');
    }

    throw error;
  }
}

const ROTATED_ACCESS_KEY_GRACE_MS = 30_000;

export type RefreshSessionResult = {
  accessToken: string;
  refreshToken: string;
  expiresInSec: number;
};

export async function refreshMobileSession(input: z.infer<typeof refreshSessionSchema>): Promise<RefreshSessionResult> {
  const config = getMobileAuthConfig();
  const knex = await connectionFactory(null);

  // Use a transaction with FOR UPDATE to prevent concurrent refresh of the same token.
  // The second concurrent request will block on the row lock until the first commits,
  // then find the token already revoked and fail with UnauthorizedError.
  const result = await knex.transaction(async (trx) => {
    const hash = sha256(input.refreshToken);
    const existing = await getActiveRefreshTokenByHash(hash, trx);
    if (!existing) {
      throw new UnauthorizedError('Invalid or expired refresh token');
    }

    await enforceMobileRefreshLimit(`${existing.tenant}:${existing.user_id}`);
    await assertMobileUserAllowed(existing.tenant, existing.user_id);

    const accessExpiresAt = new Date(Date.now() + config.accessTtlSec * 1000);
    const refreshExpiresAt = new Date(Date.now() + config.refreshTtlSec * 1000);

    // API key creation uses its own tenant connection, not the transaction.
    const apiKeyRecord = await ApiKeyService.createApiKey(
      existing.user_id,
      'Mobile session (refresh)',
      accessExpiresAt,
      {
        tenantId: existing.tenant,
        purpose: 'mobile_session',
        metadata: {
          device: input.device ?? null,
          rotatedFrom: existing.mobile_refresh_token_id,
        },
      },
    );

    const { token: newRefreshToken, id: newRefreshId } = await insertRefreshToken({
      tenantId: existing.tenant,
      userId: existing.user_id,
      apiKeyId: apiKeyRecord.api_key_id,
      expiresAt: refreshExpiresAt,
      deviceId: input.device?.deviceId,
      device: input.device ? { ...input.device } : undefined,
    }, trx);

    await revokeRefreshToken({
      id: existing.mobile_refresh_token_id,
      tenantId: existing.tenant,
      replacedById: newRefreshId,
    }, trx);

    return { existing, apiKeyRecord, newRefreshToken, newRefreshId, accessExpiresAt, refreshExpiresAt };
  });

  // Best-effort cleanup and audit logging outside the transaction to minimize lock duration.
  // The old key keeps a short grace window rather than dying at once: the app
  // fires its resume fetches and the refresh together, so an immediate
  // deactivation turned every in-flight request into a 401 plus a retry.
  const [deactivateResult, auditResult] = await Promise.allSettled([
    result.existing.api_key_id
      ? ApiKeyService.expireApiKeyAfter(result.existing.api_key_id, ROTATED_ACCESS_KEY_GRACE_MS, result.existing.tenant)
      : Promise.resolve(),
    safeAuditLog({
      tenantId: result.existing.tenant,
      userId: result.existing.user_id,
      operation: 'MOBILE_AUTH_REFRESH',
      recordId: result.apiKeyRecord.api_key_id,
      details: {
        oldRefreshId: result.existing.mobile_refresh_token_id,
        newRefreshId: result.newRefreshId,
        accessExpiresAt: result.accessExpiresAt.toISOString(),
        refreshExpiresAt: result.refreshExpiresAt.toISOString(),
        deviceId: input.device?.deviceId ?? null,
      },
    }),
  ]);

  if (deactivateResult.status === 'rejected') {
    console.warn('[mobileAuth] failed to expire old API key', {
      apiKeyId: result.existing.api_key_id,
      error: deactivateResult.reason,
    });
  }
  if (auditResult.status === 'rejected') {
    console.warn('[mobileAuth] post-refresh audit log failed', { error: auditResult.reason });
  }

  // Probabilistic stale-key cleanup: run on ~5% of refreshes to avoid
  // unnecessary DB work on every token rotation.
  if (Math.random() < 0.05) {
    // Fire-and-forget: route through a promise so even a synchronous throw
    // cannot fail the (already successful) rotation.
    Promise.resolve()
      .then(() => ApiKeyService.cleanupStaleKeys(result.existing.user_id, result.existing.tenant))
      .catch((err) => {
        console.warn('[mobileAuth] stale key cleanup failed', { error: err });
      });
  }

  return {
    accessToken: result.apiKeyRecord.api_key,
    refreshToken: result.newRefreshToken,
    expiresInSec: config.accessTtlSec,
  };
}

export async function revokeMobileSession(input: z.infer<typeof revokeSessionSchema>): Promise<void> {
  const hash = sha256(input.refreshToken);
  const existing = await getActiveRefreshTokenByHash(hash);
  if (!existing) {
    // Avoid token enumeration: pretend success.
    return;
  }

  await revokeRefreshToken({
    id: existing.mobile_refresh_token_id,
    tenantId: existing.tenant,
    replacedById: null,
  });
  if (existing.api_key_id) {
    await ApiKeyService.deactivateApiKey(existing.api_key_id, existing.tenant).catch(() => {});
  }

  await safeAuditLog({
    tenantId: existing.tenant,
    userId: existing.user_id,
    operation: 'MOBILE_AUTH_REVOKE',
    recordId: existing.mobile_refresh_token_id,
    details: {
      deviceId: null,
      apiKeyId: existing.api_key_id ?? null,
    },
  });

  await setRefreshTokenLastUsed(existing.mobile_refresh_token_id, existing.tenant).catch(() => {});
}

async function safeAuditLog(input: {
  tenantId: string;
  userId: string;
  operation: string;
  recordId: string;
  details: Record<string, unknown>;
}): Promise<void> {
  try {
    await runWithTenant(input.tenantId, async () => {
      const knex = await connectionFactory(input.tenantId);
      await auditLog(knex, {
        tenant: input.tenantId,
        userId: input.userId,
        operation: input.operation,
        tableName: 'mobile_auth',
        recordId: input.recordId,
        changedData: {},
        details: input.details,
      });
    });
  } catch (error) {
    console.warn('[mobileAuth] audit log failed', error);
  }
}

export type MobileAuthCapabilities = {
  enabled: boolean;
  providers: { microsoft: boolean; google: boolean };
  hostedDomainAllowlist?: string[];
  accessTtlSec?: number;
  refreshTtlSec?: number;
  ottTtlSec?: number;
};

// Mirrors buildAuthOptions: a provider is available iff its OAuth client id
// and secret resolve (app secret with env fallback).
async function resolveConfiguredSsoProviders(): Promise<{ microsoft: boolean; google: boolean }> {
  try {
    const { getSecretProviderInstance } = await import('@alga-psa/core/secrets');
    const secretProvider = await getSecretProviderInstance();
    const [googleClientId, googleClientSecret, microsoftClientId, microsoftClientSecret] =
      await Promise.all([
        secretProvider.getAppSecret('GOOGLE_OAUTH_CLIENT_ID'),
        secretProvider.getAppSecret('GOOGLE_OAUTH_CLIENT_SECRET'),
        secretProvider.getAppSecret('MICROSOFT_OAUTH_CLIENT_ID'),
        secretProvider.getAppSecret('MICROSOFT_OAUTH_CLIENT_SECRET'),
      ]);
    return {
      google: Boolean(
        (googleClientId || process.env.GOOGLE_OAUTH_CLIENT_ID) &&
          (googleClientSecret || process.env.GOOGLE_OAUTH_CLIENT_SECRET),
      ),
      microsoft: Boolean(
        (microsoftClientId || process.env.MICROSOFT_OAUTH_CLIENT_ID) &&
          (microsoftClientSecret || process.env.MICROSOFT_OAUTH_CLIENT_SECRET),
      ),
    };
  } catch (error) {
    console.warn('[mobileAuth] failed to resolve SSO provider configuration', error);
    return { microsoft: true, google: true };
  }
}

export async function getCapabilitiesResponse(): Promise<MobileAuthCapabilities> {
  const config = getMobileAuthConfig();
  return {
    enabled: isEnterpriseEdition(),
    providers: await resolveConfiguredSsoProviders(),
    hostedDomainAllowlist: config.hostedDomainAllowlist.length ? config.hostedDomainAllowlist : undefined,
    accessTtlSec: config.accessTtlSec,
    refreshTtlSec: config.refreshTtlSec,
    ottTtlSec: config.ottTtlSec,
  };
}
