import type { EntraSyncUser } from './types';
import { randomBytes } from 'node:crypto';
import {
  MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL,
  resolveEffectiveMicrosoftProviderAccountId,
} from '@alga-psa/auth/lib/sso/microsoftOAuthLinkIdentity';
import { hashPassword } from '@alga-psa/core/encryption';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import {
  addUserRoles,
  assertClientPortalContactAvailable,
  lockClientPortalMutations,
  resolveInitialPortalRoleId,
  setUserRoles,
  syncContactClientAdminFlagsForUserLinkChange,
  tenantDb,
} from '@alga-psa/db';
import { UserSession } from '@alga-psa/db/models/UserSession';
import type { Knex } from 'knex';
import {
  OAuthAccountLinkConflictError,
  upsertOAuthAccountLink,
} from '@ee/lib/auth/oauthAccountLinks';
import { normalizeEntraId } from '../ownership';

export interface ClientPortalProvisioningContext {
  tenantId: string;
  clientId: string;
  managedTenantId: string | null;
  mappingId?: string | null;
  contactNameId: string;
  defaultRoleName?: string;
}

export interface ClientPortalProvisioningConfig {
  provisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
  groupId: string | null;
  membershipMode: 'direct' | 'transitive';
}

export interface ClientPortalProvisioningEligibility {
  eligible: boolean;
  reason:
    | 'eligible'
    | 'mode_disabled'
    | 'workflow_managed'
    | 'missing_group'
    | 'missing_identity'
    | 'account_disabled'
    | 'missing_entitlement';
}

export interface ClientPortalProvisioningResult {
  outcome: 'provisioned' | 'skipped_conflict';
  reason?: 'contact_conflict' | 'email_conflict' | 'oauth_link_conflict' | 'role_conflict';
}

export interface ClientPortalLifecycleResult {
  outcome: 'none' | 'deactivated' | 'reactivated';
  reason?: 'missing_entitlement' | 'account_disabled';
}

type EntraMetadata = {
  managed?: boolean;
  clientId?: string | null;
  mappingId?: string | null;
  managedTenantId?: string | null;
  entraTenantId?: string | null;
  entraObjectId?: string | null;
  lifecycle?: {
    state?: string;
    owner?: string;
    reason?: string;
    updatedAt?: string;
  };
  [key: string]: unknown;
};

function normalizeOptionalId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function detectMetadataIdentityConflict(
  metadataRaw: unknown,
  expected: {
    clientId: string;
    entraTenantId: string;
    entraObjectId: string;
  }
): 'email_conflict' | 'oauth_link_conflict' | null {
  const metadata = parseEntraMetadata(metadataRaw);
  const existingObjectId = normalizeEntraId(
    typeof metadata.entraObjectId === 'string' ? metadata.entraObjectId : null
  );
  const expectedObjectId = normalizeEntraId(expected.entraObjectId);
  if (existingObjectId && expectedObjectId && existingObjectId !== expectedObjectId) {
    return 'oauth_link_conflict';
  }

  const existingEntraTenantId = normalizeEntraId(
    typeof metadata.entraTenantId === 'string' ? metadata.entraTenantId : null
  );
  const expectedEntraTenantId = normalizeEntraId(expected.entraTenantId);
  if (existingEntraTenantId && expectedEntraTenantId && existingEntraTenantId !== expectedEntraTenantId) {
    return 'oauth_link_conflict';
  }

  const existingClientId = normalizeOptionalId(metadata.clientId);
  const expectedClientId = normalizeOptionalId(expected.clientId);
  if (existingClientId && expectedClientId && existingClientId !== expectedClientId) {
    return 'email_conflict';
  }

  return null;
}

function matchesOwningClientScope(
  row: { contact_id?: unknown; client_portal_entra_metadata?: unknown },
  context: { clientId: string; contactNameId?: string | null }
): boolean {
  const metadata = parseEntraMetadata(row.client_portal_entra_metadata);
  const metaClientId = normalizeOptionalId(metadata.clientId);
  const expectedClientId = normalizeOptionalId(context.clientId);
  if (metaClientId && expectedClientId && metaClientId !== expectedClientId) {
    return false;
  }

  const expectedContactId = normalizeOptionalId(context.contactNameId);
  const rowContactId = normalizeOptionalId(row.contact_id);
  if (expectedContactId && rowContactId && rowContactId !== expectedContactId) {
    return false;
  }

  return true;
}

function parseEntraMetadata(value: unknown): EntraMetadata {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as EntraMetadata;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as EntraMetadata;
      }
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Returns true strictly when a client portal user row represents an account
 * cleanly released from a prior client by S10 transfer block
 * (`is_inactive = true`, `contact_id = null`, `clientId = null`,
 * `lifecycle = { state: 'deactivated', owner: 'entra_sync', reason: 'transferred_out' }`,
 * and matching Entra tenant + object IDs).
 */
export function isReleasedTransferredOutPortalUser(
  row: {
    is_inactive?: unknown;
    contact_id?: unknown;
    client_portal_entra_metadata?: unknown;
  },
  expected: {
    entraTenantId: string;
    entraObjectId: string;
  }
): boolean {
  if (!Boolean(row.is_inactive)) {
    return false;
  }
  if (normalizeOptionalId(row.contact_id) !== null) {
    return false;
  }

  const metadata = parseEntraMetadata(row.client_portal_entra_metadata);
  if (metadata.managed !== true) {
    return false;
  }
  if (normalizeOptionalId(metadata.clientId) !== null) {
    return false;
  }
  if (
    metadata.lifecycle?.state !== 'deactivated' ||
    metadata.lifecycle?.owner !== 'entra_sync' ||
    metadata.lifecycle?.reason !== 'transferred_out'
  ) {
    return false;
  }

  const existingTenantId = normalizeEntraId(
    typeof metadata.entraTenantId === 'string' ? metadata.entraTenantId : null
  );
  const expectedTenantId = normalizeEntraId(expected.entraTenantId);
  if (!existingTenantId || !expectedTenantId || existingTenantId !== expectedTenantId) {
    return false;
  }

  const existingObjectId = normalizeEntraId(
    typeof metadata.entraObjectId === 'string' ? metadata.entraObjectId : null
  );
  const expectedObjectId = normalizeEntraId(expected.entraObjectId);
  if (!existingObjectId || !expectedObjectId || existingObjectId !== expectedObjectId) {
    return false;
  }

  return true;
}

/**
 * Clears `client_portal_user_billing_profiles` rows for a client portal user
 * scoped either to `clientId` (`mode: 'for_client'`) or to every client OTHER
 * than `clientId` (`mode: 'not_for_client'`).
 */
export async function clearBillingProfileRestrictionsInTrx(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    userId: string;
    mode: 'for_client' | 'not_for_client';
    clientId: string;
  }
): Promise<number> {
  const db = tenantDb(trx, params.tenantId);
  const query = db
    .table('client_portal_user_billing_profiles as access')
    .where({ 'access.user_id': params.userId })
    .select(['access.billing_profile_id']);
  db.tenantJoin(
    query,
    'client_billing_profiles as p',
    'p.billing_profile_id',
    'access.billing_profile_id',
    { rootTenantColumn: 'access.tenant' }
  );
  if (params.mode === 'for_client') {
    query.where({ 'p.client_id': params.clientId });
  } else {
    query.whereNot('p.client_id', params.clientId);
  }

  const rows = (await query) as Array<{ billing_profile_id?: unknown }>;
  const profileIds = Array.from(
    new Set(
      (Array.isArray(rows) ? rows : [])
        .map((row) => normalizeOptionalId(row?.billing_profile_id))
        .filter((id): id is string => id !== null)
    )
  );
  if (profileIds.length === 0) {
    return 0;
  }

  const deleted = await db
    .table('client_portal_user_billing_profiles')
    .where({ user_id: params.userId })
    .whereIn('billing_profile_id', profileIds)
    .del();

  return typeof deleted === 'number' ? deleted : profileIds.length;
}

function shouldReactivateUser(isInactive: boolean, metadataRaw: unknown): boolean {
  if (!isInactive) {
    return false;
  }
  const metadata = parseEntraMetadata(metadataRaw);
  return metadata.lifecycle?.state === 'deactivated' && metadata.lifecycle?.owner === 'entra_sync';
}

function normalizeStoredEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

async function createUnusablePasswordHash(): Promise<string> {
  return hashPassword(`entra-sso:${randomBytes(32).toString('hex')}`);
}

export function evaluateClientPortalProvisioningEligibility(
  user: EntraSyncUser,
  config: ClientPortalProvisioningConfig | undefined
): ClientPortalProvisioningEligibility {
  if (!config || config.provisioningMode === 'disabled') {
    return { eligible: false, reason: 'mode_disabled' };
  }
  if (config.provisioningMode === 'workflow_managed') {
    return { eligible: false, reason: 'workflow_managed' };
  }
  if (!config.groupId) {
    return { eligible: false, reason: 'missing_group' };
  }
  if (!user.email && !user.userPrincipalName) {
    return { eligible: false, reason: 'missing_identity' };
  }
  if (!user.accountEnabled) {
    return { eligible: false, reason: 'account_disabled' };
  }
  if (user.clientPortalEntitlement?.isMember !== true) {
    return { eligible: false, reason: 'missing_entitlement' };
  }
  return { eligible: true, reason: 'eligible' };
}

/**
 * Revokes all active durable sessions for a client portal user via the owning
 * `UserSession` service (`UserSession.revokeAllForUser`), purges any
 * unconsumed one-time portal domain session tokens (`portal_domain_session_otts`),
 * and invalidates any unused `password_reset_tokens` rows inside the caller's
 * transaction so neither a pending OTT nor an older password-reset token can
 * mint a fresh session or regain access after revocation or re-activation.
 */
export async function revokeClientPortalUserSessionsInTrx(
  trx: Knex.Transaction,
  tenantId: string,
  userId: string,
  deps?: {
    revokeAllSessionsForUser?: (
      tenantId: string,
      userId: string,
      trx: Knex.Transaction
    ) => Promise<number>;
  }
): Promise<{
  sessionsRevoked: number;
  ottsCleared: number;
  passwordResetTokensInvalidated: number;
}> {
  const revokeSessions =
    deps?.revokeAllSessionsForUser ??
    ((tenant: string, uid: string, tx: Knex.Transaction) =>
      UserSession.revokeAllForUser(tenant, uid, tx));

  const sessionsRevoked = await revokeSessions(tenantId, userId, trx);
  const db = tenantDb(trx, tenantId);
  const deletedOtts = await db
    .table('portal_domain_session_otts')
    .where({ user_id: userId })
    .whereNull('consumed_at')
    .del();

  const openResetTokens = (await db
    .table('password_reset_tokens')
    .where({ user_id: userId })
    .whereNull('used_at')
    .select(['token_id', 'metadata'])) as Array<{ token_id?: unknown; metadata?: unknown }>;

  let passwordResetTokensInvalidated = 0;
  if (Array.isArray(openResetTokens) && openResetTokens.length > 0) {
    const nowIso = new Date().toISOString();
    for (const tokenRow of openResetTokens) {
      const tokenId = normalizeOptionalId(tokenRow?.token_id);
      if (!tokenId) {
        continue;
      }
      const mergedMetadata = {
        ...parseEntraMetadata(tokenRow.metadata),
        invalidated: true,
        invalidated_at: nowIso,
        reason: 'entra_portal_access_revoked',
      };
      const updated = await db
        .table('password_reset_tokens')
        .where({ token_id: tokenId, user_id: userId })
        .whereNull('used_at')
        .update({
          used_at: trx.fn.now(),
          metadata: trx.raw('?::jsonb', [JSON.stringify(mergedMetadata)]),
        });
      passwordResetTokensInvalidated += typeof updated === 'number' ? updated : 1;
    }
  }

  return {
    sessionsRevoked: Number(sessionsRevoked || 0),
    ottsCleared: typeof deletedOtts === 'number' ? deletedOtts : 0,
    passwordResetTokensInvalidated,
  };
}

export async function handleIneligibleClientPortalLifecycle(
  context: ClientPortalProvisioningContext,
  user: EntraSyncUser,
  eligibility: ClientPortalProvisioningEligibility,
  options?: { deactivateOnEntitlementRemoval?: boolean }
): Promise<ClientPortalLifecycleResult> {
  const shouldDeactivateForReason =
    eligibility.reason === 'account_disabled' ||
    (eligibility.reason === 'missing_entitlement' &&
      (options?.deactivateOnEntitlementRemoval ?? true));
  if (!shouldDeactivateForReason) {
    return { outcome: 'none' };
  }

  const reason = eligibility.reason as 'missing_entitlement' | 'account_disabled';
  const expectedClientId = normalizeOptionalId(context.clientId);
  const expectedContactId = normalizeOptionalId(context.contactNameId);

  return runWithTenant(context.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return knex.transaction(async (trx) => {
      const existingQuery = trx('users')
        .where({
          tenant: context.tenantId,
          user_type: 'client',
        })
        .andWhereRaw("client_portal_entra_metadata->>'managed' = 'true'")
        .andWhereRaw("lower(client_portal_entra_metadata->>'entraTenantId') = lower(?)", [
          user.entraTenantId,
        ])
        .andWhereRaw("lower(client_portal_entra_metadata->>'entraObjectId') = lower(?)", [
          user.entraObjectId,
        ]);

      if (expectedClientId || expectedContactId) {
        existingQuery.andWhereRaw(
          `(
            (COALESCE(client_portal_entra_metadata->>'clientId', '') = ? AND ? <> '')
            OR (
              COALESCE(client_portal_entra_metadata->>'clientId', '') = ''
              AND (
                (? <> '' AND contact_id::text = ?)
                OR (
                  ? = ''
                  AND (
                    contact_id IS NULL
                    OR EXISTS (
                      SELECT 1 FROM contacts c
                      WHERE c.tenant = users.tenant
                        AND c.contact_name_id = users.contact_id
                        AND c.client_id::text = ?
                    )
                  )
                )
              )
            )
          )`,
          [
            expectedClientId ?? '',
            expectedClientId ?? '',
            expectedContactId ?? '',
            expectedContactId ?? '',
            expectedContactId ?? '',
            expectedClientId ?? '',
          ]
        );
      }

      const existing = await existingQuery
        .orderBy('updated_at', 'desc')
        .first(['user_id', 'contact_id', 'is_inactive', 'client_portal_entra_metadata']);

      if (!existing?.user_id) {
        return { outcome: 'none' } as ClientPortalLifecycleResult;
      }
      if (!matchesOwningClientScope(existing, context)) {
        return { outcome: 'none' } as ClientPortalLifecycleResult;
      }
      if (existing.is_inactive) {
        return { outcome: 'none' } as ClientPortalLifecycleResult;
      }

      const metadata = parseEntraMetadata(existing.client_portal_entra_metadata);
      const nextMetadata = {
        ...metadata,
        ...(expectedClientId && !metadata.clientId ? { clientId: expectedClientId } : {}),
        lifecycle: {
          state: 'deactivated',
          owner: 'entra_sync',
          reason,
          updatedAt: new Date().toISOString(),
        },
      };
      await revokeClientPortalUserSessionsInTrx(trx, context.tenantId, String(existing.user_id));

      await trx('users')
        .where({
          tenant: context.tenantId,
          user_id: String(existing.user_id),
        })
        .update({
          is_inactive: true,
          client_portal_entra_metadata: nextMetadata,
          updated_at: trx.fn.now(),
        });

      return {
        outcome: 'deactivated',
        reason,
      } as ClientPortalLifecycleResult;
    });
  });
}

export async function handleEligibleClientPortalProvisioning(
  context: ClientPortalProvisioningContext,
  user: EntraSyncUser
): Promise<ClientPortalProvisioningResult> {
  try {
    const result = await runWithTenant(context.tenantId, async () => {
      const { knex } = await createTenantKnex();
      const normalizedEmail = (user.email || user.userPrincipalName || '').trim().toLowerCase();
      const normalizedMappingId = normalizeOptionalId(context.mappingId);
      const entraManagedMetadata = {
        managed: true,
        clientId: context.clientId,
        ...(normalizedMappingId ? { mappingId: normalizedMappingId } : {}),
        managedTenantId: context.managedTenantId,
        entraTenantId: user.entraTenantId,
        entraObjectId: user.entraObjectId,
        entitlementSource: {
          type: 'group',
          groupId: user.clientPortalEntitlement?.groupId ?? null,
          membershipMode: user.clientPortalEntitlement?.membershipMode ?? null,
        },
        updatedBy: 'entra_sync',
      };

      return knex.transaction(async (trx) => {
        await lockClientPortalMutations(trx, context.tenantId);
        const existingForContact = await trx('users')
          .where({
            tenant: context.tenantId,
            user_type: 'client',
            contact_id: context.contactNameId,
          })
          .select(['user_id', 'email', 'is_inactive', 'client_portal_entra_metadata'])
          .orderBy('updated_at', 'desc');
        if (existingForContact.length > 1) {
          return {
            outcome: 'skipped_conflict',
            reason: 'contact_conflict',
          } as ClientPortalProvisioningResult;
        }

        let userId: string | null = existingForContact[0]?.user_id
          ? String(existingForContact[0].user_id)
          : null;
        let matchedUserRow = existingForContact[0] ?? null;
        let attachMatchedUserToContact = false;
        let isReleasedTransferAdoption = false;

        if (matchedUserRow) {
          const contactUserMetadataConflict = detectMetadataIdentityConflict(
            matchedUserRow.client_portal_entra_metadata,
            {
              clientId: context.clientId,
              entraTenantId: user.entraTenantId,
              entraObjectId: user.entraObjectId,
            }
          );
          if (contactUserMetadataConflict) {
            return {
              outcome: 'skipped_conflict',
              reason: contactUserMetadataConflict,
            } as ClientPortalProvisioningResult;
          }
        }

        if (!userId) {
          const byEmailRows = normalizedEmail
            ? await trx('users')
                .where({
                  tenant: context.tenantId,
                  user_type: 'client',
                })
                .andWhereRaw('lower(email) = ?', [normalizedEmail])
                .select(['user_id', 'email', 'contact_id', 'is_inactive', 'client_portal_entra_metadata'])
                .orderBy('updated_at', 'desc')
            : [];

          if (byEmailRows.length > 1) {
            return {
              outcome: 'skipped_conflict',
              reason: 'email_conflict',
            } as ClientPortalProvisioningResult;
          }
          const safeByEmailMatch =
            byEmailRows.length === 1 &&
            (!byEmailRows[0].contact_id || String(byEmailRows[0].contact_id) === context.contactNameId);
          if (byEmailRows.length === 1 && !safeByEmailMatch) {
            return {
              outcome: 'skipped_conflict',
              reason: 'email_conflict',
            } as ClientPortalProvisioningResult;
          }

          if (safeByEmailMatch) {
            const adoptionMetadataConflict = detectMetadataIdentityConflict(
              byEmailRows[0].client_portal_entra_metadata,
              {
                clientId: context.clientId,
                entraTenantId: user.entraTenantId,
                entraObjectId: user.entraObjectId,
              }
            );
            if (adoptionMetadataConflict) {
              return {
                outcome: 'skipped_conflict',
                reason: adoptionMetadataConflict,
              } as ClientPortalProvisioningResult;
            }
            userId = String(byEmailRows[0].user_id);
            matchedUserRow = byEmailRows[0];
            attachMatchedUserToContact = true;
            isReleasedTransferAdoption = isReleasedTransferredOutPortalUser(byEmailRows[0], {
              entraTenantId: user.entraTenantId,
              entraObjectId: user.entraObjectId,
            });
          }
        }

        const normalizedExpectedTenantId = normalizeEntraId(user.entraTenantId);
        const normalizedExpectedObjectId = normalizeEntraId(user.entraObjectId);

        // If still unmatched (e.g., email changed between an unentitled A -> B transfer
        // and later destination entitlement), locate a verified released transferred-out
        // client portal user for this exact Entra identity.
        if (!userId && normalizedExpectedTenantId && normalizedExpectedObjectId) {
          const releasedByProvenanceRows = await trx('users')
            .where({
              tenant: context.tenantId,
              user_type: 'client',
              is_inactive: true,
            })
            .andWhereRaw(
              `contact_id IS NULL
                AND client_portal_entra_metadata->>'managed' = 'true'
                AND COALESCE(client_portal_entra_metadata->>'clientId', '') = ''
                AND lower(client_portal_entra_metadata->>'entraTenantId') = ?
                AND lower(client_portal_entra_metadata->>'entraObjectId') = ?
                AND client_portal_entra_metadata->'lifecycle'->>'state' = 'deactivated'
                AND client_portal_entra_metadata->'lifecycle'->>'owner' = 'entra_sync'
                AND client_portal_entra_metadata->'lifecycle'->>'reason' = 'transferred_out'`,
              [normalizedExpectedTenantId, normalizedExpectedObjectId]
            )
            .select(['user_id', 'email', 'contact_id', 'is_inactive', 'client_portal_entra_metadata'])
            .orderBy('updated_at', 'desc');

          if (Array.isArray(releasedByProvenanceRows) && releasedByProvenanceRows.length > 1) {
            return {
              outcome: 'skipped_conflict',
              reason: 'oauth_link_conflict',
            } as ClientPortalProvisioningResult;
          }
          if (
            Array.isArray(releasedByProvenanceRows) &&
            releasedByProvenanceRows.length === 1 &&
            isReleasedTransferredOutPortalUser(releasedByProvenanceRows[0], {
              entraTenantId: user.entraTenantId,
              entraObjectId: user.entraObjectId,
            })
          ) {
            userId = String(releasedByProvenanceRows[0].user_id);
            matchedUserRow = releasedByProvenanceRows[0];
            attachMatchedUserToContact = true;
            isReleasedTransferAdoption = true;
          }
        }

        // Guard both directions of Microsoft OAuth account links before mutating any
        // `users` row or calling `upsertOAuthAccountLink` (which merges on `(tenant, user_id, provider)`).
        if (userId) {
          const existingUserMicrosoftLink = await trx('user_auth_accounts')
            .where({
              tenant: context.tenantId,
              user_id: userId,
              provider: 'microsoft',
            })
            .first(['provider_account_id']);
          const existingProviderAccountId = normalizeEntraId(
            resolveEffectiveMicrosoftProviderAccountId(
              existingUserMicrosoftLink?.provider_account_id,
              userId
            ) ?? null
          );
          if (
            existingProviderAccountId &&
            normalizedExpectedObjectId &&
            existingProviderAccountId !== normalizedExpectedObjectId
          ) {
            return {
              outcome: 'skipped_conflict',
              reason: 'oauth_link_conflict',
            } as ClientPortalProvisioningResult;
          }
        }

        const existingMicrosoftLinkQuery = trx('user_auth_accounts')
          .where({
            tenant: context.tenantId,
            provider: 'microsoft',
          });
        if (
          normalizedExpectedObjectId &&
          typeof existingMicrosoftLinkQuery.andWhereRaw === 'function'
        ) {
          existingMicrosoftLinkQuery.andWhereRaw(MICROSOFT_PROVIDER_ACCOUNT_ID_MATCH_SQL, [
            normalizedExpectedObjectId,
          ]);
        } else {
          existingMicrosoftLinkQuery.where({
            provider_account_id: user.entraObjectId,
          });
        }
        if (userId) {
          existingMicrosoftLinkQuery.whereNot('user_id', userId);
        }

        const existingMicrosoftLink = await existingMicrosoftLinkQuery.first(['user_id']);
        if (existingMicrosoftLink?.user_id) {
          if (userId) {
            return {
              outcome: 'skipped_conflict',
              reason: 'oauth_link_conflict',
            } as ClientPortalProvisioningResult;
          }

          const oauthCandidateRows = await trx('users')
            .where({
              tenant: context.tenantId,
              user_id: String(existingMicrosoftLink.user_id),
              user_type: 'client',
            })
            .select(['user_id', 'email', 'contact_id', 'is_inactive', 'client_portal_entra_metadata'])
            .orderBy('updated_at', 'desc');
          const oauthCandidate = Array.isArray(oauthCandidateRows) ? oauthCandidateRows[0] : null;
          if (
            oauthCandidate &&
            isReleasedTransferredOutPortalUser(oauthCandidate, {
              entraTenantId: user.entraTenantId,
              entraObjectId: user.entraObjectId,
            })
          ) {
            userId = String(oauthCandidate.user_id);
            matchedUserRow = oauthCandidate;
            attachMatchedUserToContact = true;
            isReleasedTransferAdoption = true;
          } else {
            return {
              outcome: 'skipped_conflict',
              reason: 'oauth_link_conflict',
            } as ClientPortalProvisioningResult;
          }
        }

        if (
          userId &&
          normalizedEmail &&
          (attachMatchedUserToContact ||
            normalizeStoredEmail(matchedUserRow?.email) !== normalizedEmail)
        ) {
          const existingEmailOwner = await trx('users')
            .where({
              tenant: context.tenantId,
            })
            .andWhereRaw('lower(email) = ?', [normalizedEmail])
            .whereNot('user_id', userId)
            .first(['user_id']);
          if (existingEmailOwner?.user_id) {
            return {
              outcome: 'skipped_conflict',
              reason: 'email_conflict',
            } as ClientPortalProvisioningResult;
          }
        }

        if (userId && matchedUserRow) {
          const didReactivate = shouldReactivateUser(
            Boolean(matchedUserRow.is_inactive),
            matchedUserRow.client_portal_entra_metadata
          );
          const existingMetadata = parseEntraMetadata(
            matchedUserRow.client_portal_entra_metadata
          );

          // Resolve default portal role BEFORE mutating user/contact/sessions so an
          // unresolvable role returns `role_conflict` with zero partial state mutation.
          let roleIdToAssign: string | null = null;
          let replaceRoles = false;
          if (isReleasedTransferAdoption) {
            const defaultRoleName = (context.defaultRoleName || 'User').trim() || 'User';
            const resolvedRoleId = await resolveInitialPortalRoleId(
              trx,
              context.tenantId,
              null,
              defaultRoleName,
            );
            if (!resolvedRoleId) {
              return {
                outcome: 'skipped_conflict',
                reason: 'role_conflict',
              } as ClientPortalProvisioningResult;
            }
            roleIdToAssign = resolvedRoleId;
            replaceRoles = true;
          } else if (didReactivate) {
            const existingRole = await trx('user_roles')
              .where({
                tenant: context.tenantId,
                user_id: userId,
              })
              .first(['role_id']);
            if (!existingRole?.role_id) {
              const defaultRoleName = (context.defaultRoleName || 'User').trim() || 'User';
              const resolvedRoleId = await resolveInitialPortalRoleId(
                trx,
                context.tenantId,
                null,
                defaultRoleName,
              );
              if (!resolvedRoleId) {
                return {
                  outcome: 'skipped_conflict',
                  reason: 'role_conflict',
                } as ClientPortalProvisioningResult;
              }
              roleIdToAssign = resolvedRoleId;
            }
          }

          if (attachMatchedUserToContact) {
            await assertClientPortalContactAvailable(trx, context.tenantId, 'client', context.contactNameId, userId);
          }

          if (isReleasedTransferAdoption) {
            await revokeClientPortalUserSessionsInTrx(trx, context.tenantId, userId);
            await clearBillingProfileRestrictionsInTrx(trx, {
              tenantId: context.tenantId,
              userId,
              mode: 'not_for_client',
              clientId: context.clientId,
            });
          }

          await trx('users')
            .where({
              tenant: context.tenantId,
              user_id: userId,
            })
            .update({
              ...(attachMatchedUserToContact ? { contact_id: context.contactNameId } : {}),
              email: normalizedEmail || trx.raw('email'),
              username: normalizedEmail || trx.raw('username'),
              is_inactive: didReactivate ? false : trx.raw('is_inactive'),
              client_portal_entra_metadata: {
                ...entraManagedMetadata,
                lifecycle: didReactivate
                  ? {
                      state: 'active',
                      owner: 'entra_sync',
                      reason: isReleasedTransferAdoption ? 'transfer_entitled' : 'entitlement_restored',
                      updatedAt: new Date().toISOString(),
                    }
                  : existingMetadata.lifecycle ?? null,
              },
              updated_at: trx.fn.now(),
            });

          if (roleIdToAssign) {
            if (replaceRoles) {
              // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
              await setUserRoles(trx, context.tenantId, userId, [roleIdToAssign]);
            } else {
              // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
              await addUserRoles(trx, context.tenantId, userId, [roleIdToAssign]);
            }
            if (attachMatchedUserToContact) {
              await syncContactClientAdminFlagsForUserLinkChange(
                trx,
                context.tenantId,
                userId,
                matchedUserRow?.contact_id ?? null,
              );
            }
          } else if (attachMatchedUserToContact) {
            // Adopting an existing account for this contact changes the link
            // without writing a role, and the roles it already holds are what
            // the contact's portal-admin flag mirrors from now on
            // (alga-2026-0003347).
            await syncContactClientAdminFlagsForUserLinkChange(
              trx,
              context.tenantId,
              userId,
              matchedUserRow?.contact_id ?? null,
            );
          }
        }

        if (!userId) {
          const existingEmailOwner = normalizedEmail
            ? await trx('users')
                .where({
                  tenant: context.tenantId,
                })
                .andWhereRaw('lower(email) = ?', [normalizedEmail])
                .first(['user_id'])
            : null;
          if (existingEmailOwner?.user_id) {
            return {
              outcome: 'skipped_conflict',
              reason: 'email_conflict',
            } as ClientPortalProvisioningResult;
          }

          // The configured role wins over the contact's invitation pre-seed.
          const defaultRoleName = (context.defaultRoleName || 'User').trim() || 'User';
          const initialRoleId = await resolveInitialPortalRoleId(
            trx,
            context.tenantId,
            null,
            defaultRoleName,
          );
          if (!initialRoleId) {
            return {
              outcome: 'skipped_conflict',
              reason: 'role_conflict',
            } as ClientPortalProvisioningResult;
          }
          const hashedPassword = await createUnusablePasswordHash();

          await assertClientPortalContactAvailable(trx, context.tenantId, 'client', context.contactNameId);
          const inserted = await trx('users')
            .insert({
              tenant: context.tenantId,
              user_id: trx.raw('gen_random_uuid()'),
              username: normalizedEmail,
              email: normalizedEmail,
              hashed_password: hashedPassword,
              first_name: user.givenName?.trim() || user.displayName?.trim() || null,
              last_name: user.surname?.trim() || null,
              user_type: 'client',
              contact_id: context.contactNameId,
              is_inactive: false,
              two_factor_enabled: false,
              is_google_user: false,
              client_portal_entra_metadata: entraManagedMetadata,
              created_at: trx.fn.now(),
              updated_at: trx.fn.now(),
            })
            .returning(['user_id']);
          userId = String(inserted[0].user_id);

          // The role just resolved decides contacts.is_client_admin from here
          // on, replacing the contact's invitation pre-seed.
          // LEVERAGE: pattern user-roles-write — every user_roles writer goes through @alga-psa/db
          await addUserRoles(trx, context.tenantId, userId, [initialRoleId]);
        }

        await upsertOAuthAccountLink({
          tenant: context.tenantId,
          userId,
          provider: 'microsoft',
          providerAccountId: user.entraObjectId,
          providerEmail: normalizedEmail || null,
          metadata: {
            source: 'entra_sync',
            clientId: context.clientId,
            ...(normalizedMappingId ? { mappingId: normalizedMappingId } : {}),
            entraTenantId: user.entraTenantId,
            managedTenantId: context.managedTenantId,
            entitlementGroupId: user.clientPortalEntitlement?.groupId ?? null,
            entitlementMembershipMode: user.clientPortalEntitlement?.membershipMode ?? null,
          },
          lastUsedAt: new Date(),
        }, trx);

        return {
          outcome: 'provisioned',
        } as ClientPortalProvisioningResult;
      });
    });
    return result;
  } catch (error) {
    if (error instanceof OAuthAccountLinkConflictError) {
      return {
        outcome: 'skipped_conflict',
        reason: 'oauth_link_conflict',
      };
    }
    throw error;
  }
}
