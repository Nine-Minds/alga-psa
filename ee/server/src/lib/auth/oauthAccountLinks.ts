import logger from '@alga-psa/core/logger';
import {
  MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
  resolveEffectiveMicrosoftProviderAccountId,
} from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';
import { tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin';

export type OAuthLinkProvider = 'google' | 'microsoft' | 'keycloak';

export interface OAuthAccountLinkInput {
  tenant: string;
  userId: string;
  provider: OAuthLinkProvider;
  providerAccountId: string;
  providerEmail?: string | null;
  metadata?: Record<string, unknown> | null;
  lastUsedAt?: Date | string | null;
}

export interface OAuthAccountLinkRecord {
  tenant: string;
  user_id: string;
  provider: OAuthLinkProvider;
  provider_account_id: string;
  provider_email: string | null;
  metadata: Record<string, unknown>;
  linked_at: Date;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export class OAuthAccountLinkConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthAccountLinkConflictError';
  }
}

const TABLE_NAME = 'user_auth_accounts';
const OAUTH_ACCOUNT_LINK_DISCOVERY_TENANT = 'oauth-account-link-discovery';

type KnexLike = Awaited<ReturnType<typeof getAdminConnection>>;

function normalizeEmail(email?: string | null): string | null {
  if (!email) {
    return null;
  }
  return email.trim().toLowerCase();
}

function normalizeProviderAccountIdForLookup(
  provider: OAuthLinkProvider,
  providerAccountId: string,
): string {
  const trimmed = providerAccountId.trim();
  return provider === 'microsoft' ? trimmed.toLowerCase() : trimmed;
}

function parseMetadataRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      return {};
    }
  }
  return {};
}

function mergeOAuthAccountMetadata(
  existingRaw: unknown,
  incoming?: Record<string, unknown> | null,
): Record<string, unknown> {
  const merged = parseMetadataRecord(existingRaw);
  if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
    for (const [key, value] of Object.entries(incoming)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

async function assertProviderAccountAvailableForUser(
  knex: KnexLike,
  input: OAuthAccountLinkInput,
): Promise<Record<string, unknown> | undefined> {
  const normalizedAccountId = normalizeProviderAccountIdForLookup(
    input.provider,
    input.providerAccountId,
  );
  const reverseQuery = tenantDb(knex, input.tenant)
    .table<OAuthAccountLinkRecord>(TABLE_NAME)
    .where({ provider: input.provider });

  if (input.provider === 'microsoft' && typeof (reverseQuery as any).andWhereRaw === 'function') {
    (reverseQuery as any).andWhereRaw(MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL, [normalizedAccountId]);
  } else {
    reverseQuery.where({ provider_account_id: normalizedAccountId });
  }

  const conflictingLink = await reverseQuery
    .whereNot('user_id', input.userId)
    .first(['user_id']);

  if (conflictingLink?.user_id) {
    throw new OAuthAccountLinkConflictError(
      `Provider account ${input.provider}:${input.providerAccountId} is already linked.`,
    );
  }

  const existingUserLink = await tenantDb(knex, input.tenant)
    .table<OAuthAccountLinkRecord>(TABLE_NAME)
    .where({
      provider: input.provider,
      user_id: input.userId,
    })
    .first(['provider_account_id', 'metadata']);

  if (input.provider === 'microsoft') {
    const storedProviderAccountId = resolveEffectiveMicrosoftProviderAccountId(
      existingUserLink?.provider_account_id,
      input.userId,
    );
    const incomingProviderAccountId = input.providerAccountId.trim();
    const matchesExisting =
      storedProviderAccountId !== undefined &&
      storedProviderAccountId.toLowerCase() === incomingProviderAccountId.toLowerCase();

    if (storedProviderAccountId && !matchesExisting) {
      throw new OAuthAccountLinkConflictError(
        `User ${input.userId} is already linked to a different ${input.provider} account.`,
      );
    }
  }

  return existingUserLink ? parseMetadataRecord(existingUserLink.metadata) : undefined;
}

async function withProviderAccountLock<T>(
  knex: KnexLike,
  input: OAuthAccountLinkInput,
  callback: (trx: KnexLike) => Promise<T>,
  startTransaction = true
): Promise<T> {
  const run = async (trx: KnexLike): Promise<T> => {
    if (typeof (trx as any).raw === 'function') {
      // Acquire advisory locks in a fixed hierarchy (user slot -> provider account)
      // so concurrent upgrades/first-time links for the same user cannot race or deadlock.
      const userSlotLockKey = `${input.tenant}:${input.provider}:${input.userId.trim().toLowerCase()}`;
      await (trx as any).raw(
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link_user', userSlotLockKey]
      );

      const normalizedAccountId = normalizeProviderAccountIdForLookup(
        input.provider,
        input.providerAccountId,
      );
      const lockKey = `${input.tenant}:${input.provider}:${normalizedAccountId}`;
      await (trx as any).raw(
        'select pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['oauth_account_link', lockKey]
      );
    }

    return callback(trx);
  };

  if (startTransaction && typeof (knex as any).transaction === 'function') {
    return (knex as any).transaction((trx: KnexLike) => run(trx));
  }

  return run(knex);
}

export async function upsertOAuthAccountLink(
  input: OAuthAccountLinkInput,
  connection?: KnexLike
): Promise<void> {
  const knex = connection ?? (await getAdminConnection());
  const providerEmail = normalizeEmail(input.providerEmail);

  try {
    const writeLink = async (trx: KnexLike) => {
      const existingMetadata = await assertProviderAccountAvailableForUser(trx, input);
      const mergedMetadata = mergeOAuthAccountMetadata(existingMetadata, input.metadata);
      const normalizedAccountId = normalizeProviderAccountIdForLookup(
        input.provider,
        input.providerAccountId,
      );

      await tenantDb(trx, input.tenant)
        .table(TABLE_NAME)
        .insert({
          tenant: input.tenant,
          user_id: input.userId,
          provider: input.provider,
          provider_account_id: normalizedAccountId,
          provider_email: providerEmail,
          metadata: mergedMetadata,
          last_used_at: input.lastUsedAt ?? trx.fn.now(),
        })
        .onConflict(['tenant', 'user_id', 'provider'])
        .merge({
          provider_account_id: normalizedAccountId,
          provider_email: providerEmail,
          metadata: mergedMetadata,
          last_used_at: input.lastUsedAt ?? new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
    };

    const shouldStartTransaction = !connection || !(connection as any).isTransaction;
    await withProviderAccountLock(knex, input, writeLink, shouldStartTransaction);
  } catch (error: any) {
    if (error?.code === '23505') {
      logger.warn('[oauthAccountLinks] conflict while linking account', {
        tenant: input.tenant,
        userId: input.userId,
        provider: input.provider,
        providerAccountId: input.providerAccountId,
      });
      throw new OAuthAccountLinkConflictError(
        `Provider account ${input.provider}:${input.providerAccountId} is already linked.`,
      );
    }

    logger.error('[oauthAccountLinks] failed to upsert account link', {
      tenant: input.tenant,
      userId: input.userId,
      provider: input.provider,
      providerAccountId: input.providerAccountId,
      error,
    });
    throw error;
  }
}

export async function findOAuthAccountLink(
  provider: OAuthLinkProvider,
  providerAccountId: string,
  tenant?: string,
): Promise<OAuthAccountLinkRecord | undefined> {
  const knex = await getAdminConnection();
  // When the caller already knows the tenant we stay tenant-scoped; otherwise the
  // provider account id is the only handle we have and we must discover the owner.
  const query = tenant
    ? tenantDb(knex, tenant).table<OAuthAccountLinkRecord>(TABLE_NAME)
    : tenantDb(knex, OAUTH_ACCOUNT_LINK_DISCOVERY_TENANT)
        .unscoped<OAuthAccountLinkRecord>(
          TABLE_NAME,
          'OAuth account sign-in discovers the owning tenant from provider account id before tenant context exists',
        );

  const normalizedAccountId = normalizeProviderAccountIdForLookup(provider, providerAccountId);
  const filteredQuery = query.where({ provider });
  if (provider === 'microsoft' && typeof (filteredQuery as any).andWhereRaw === 'function') {
    (filteredQuery as any).andWhereRaw(MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL, [normalizedAccountId]);
  } else {
    filteredQuery.where({ provider_account_id: normalizedAccountId });
  }

  const record = await filteredQuery
    .orderBy('updated_at', 'desc')
    .first();

  return record ?? undefined;
}

export async function listOAuthAccountLinksForUser(
  tenant: string,
  userId: string,
): Promise<OAuthAccountLinkRecord[]> {
  const knex = await getAdminConnection();
  return tenantDb(knex, tenant).table<OAuthAccountLinkRecord>(TABLE_NAME)
    .where({ user_id: userId })
    .orderBy('linked_at', 'desc');
}
