import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import { normalizeEntraId } from '../ownership/criteria';
import { buildEntraCoManagedSeatEffectDedupeKey } from './coManagedSeatTransitionEffect';
import { buildEntraClientPortalEffectDedupeKey } from './clientPortalTransitionEffect';
import { recordEntraContactLinkTransition } from './contactTransitionHistory';
import {
  EntraContactLinkGuardError,
  type EntraExpectedSiblingMapping,
  acquireEntraIdentityTransitionLock,
  assertNotPendingReconciliation,
  isEntraContactLinkGuardError,
  lockAndValidateManagedDirectoryMappings,
  normalizeJsonbObject,
  selectCanonicalEntraLinkForUpdate,
} from './transitionCommitGuards';
import {
  type EntraTransitionEffectRegistry,
  defaultEntraTransitionEffectRegistry,
  persistPlannedEntraTransitionEffectsInTrx,
} from './transitionEffectsLedger';
import {
  collectNormalizedIdentityEmails,
  recordSuspectLegacyCoManagedSeatReviewsInTrx,
} from './legacyCoManagedSeatReview';

export interface EntraIdentityRef {
  entraTenantId: string;
  entraObjectId: string;
  email?: string | null;
  userPrincipalName?: string | null;
  displayName?: string | null;
}

export interface EntraLegacyInactivationPendingIssue {
  identity: EntraIdentityRef;
  code: 'PENDING_RECONCILIATION';
  message: string;
  details?: Record<string, unknown>;
}

export interface EntraLegacyInactivationIdentityError {
  identity: EntraIdentityRef;
  operation: 'disabled' | 'deleted' | 'excluded';
  error: unknown;
}

export interface EntraLegacyInactivationOptions {
  managedTenantId?: string | null;
  mappingId?: string | null;
  expectedMappingRevision?: number;
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  effectRegistry?: EntraTransitionEffectRegistry;
  syncRunId?: string | null;
  issues?: EntraLegacyInactivationPendingIssue[];
  onPendingReconciliation?: (issue: EntraLegacyInactivationPendingIssue) => void;
  onIdentityError?: (failure: EntraLegacyInactivationIdentityError) => void;
}

const LEGACY_INACTIVATION_REPLAY_KEYS_METADATA_FIELD = 'legacyInactivationReplayKeys';
const MAX_LEGACY_INACTIVATION_REPLAY_KEYS = 25;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function normalizeLegacySyncRunId(syncRunId: string | null | undefined): string | null {
  if (typeof syncRunId !== 'string') {
    return null;
  }
  const trimmed = syncRunId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function buildLegacyInactivationReplayKey(params: {
  syncRunId: string;
  transitionKind: 'departure' | 'exclusion';
  entraTenantId: string;
  entraObjectId: string;
  clientId: string;
  contactNameId: string;
}): string {
  const normalizedTenant =
    normalizeEntraId(params.entraTenantId) ?? params.entraTenantId.trim().toLowerCase();
  const normalizedObject =
    normalizeEntraId(params.entraObjectId) ?? params.entraObjectId.trim().toLowerCase();
  return [
    params.syncRunId.trim(),
    params.transitionKind,
    normalizedTenant,
    normalizedObject,
    params.clientId.trim(),
    params.contactNameId.trim(),
  ].join(':');
}

function hasLegacyInactivationReplayMarker(metadata: unknown, replayKey: string): boolean {
  const normalized = normalizeJsonbObject(metadata);
  const entries = normalized[LEGACY_INACTIVATION_REPLAY_KEYS_METADATA_FIELD];
  return Array.isArray(entries) && entries.includes(replayKey);
}

function appendLegacyInactivationReplayMarker(
  metadata: unknown,
  replayKey: string
): Record<string, unknown> {
  const normalized = normalizeJsonbObject(metadata);
  const existing = Array.isArray(normalized[LEGACY_INACTIVATION_REPLAY_KEYS_METADATA_FIELD])
    ? (normalized[LEGACY_INACTIVATION_REPLAY_KEYS_METADATA_FIELD] as unknown[]).filter(
        (entry): entry is string => typeof entry === 'string' && entry.trim().length > 0
      )
    : [];
  const next = existing.includes(replayKey)
    ? existing
    : [...existing, replayKey].slice(-MAX_LEGACY_INACTIVATION_REPLAY_KEYS);
  return {
    ...normalized,
    [LEGACY_INACTIVATION_REPLAY_KEYS_METADATA_FIELD]: next,
  };
}

/**
 * Durable replay check for legacy `disableHandler` requests carrying a non-empty
 * `syncRunId`. Executes strictly plain read-only `SELECT`s (`ACCESS SHARE` only
 * — never `FOR UPDATE` / `FOR SHARE`) under the caller's Step 3 advisory lock and
 * Step 4 `entra_contact_links FOR UPDATE` lock.
 *
 * Checks:
 *   1. Fast in-memory marker in `entra_contact_links.metadata.legacyInactivationReplayKeys`.
 *   2. Durable transition history (`entra_contact_link_transitions`) by replay key
 *      or UUID `sync_run_id` (protects even contacts that held zero seats on run R1
 *      and survives eviction beyond 25 JSON metadata markers).
 *   3. Durable transition effects ledger (`entra_transition_pending_effects`) by
 *      O(1) `dedupe_key` unique index or UUID `sync_run_id`.
 */
async function hasCompletedLegacyInactivationReplayInTrx(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    transitionKind: 'departure' | 'exclusion';
    entraTenantId: string;
    entraObjectId: string;
    clientId: string;
    contactNameId: string;
    syncRunId: string;
    replayKey: string;
    existingLinkMetadata: unknown;
  }
): Promise<boolean> {
  if (hasLegacyInactivationReplayMarker(params.existingLinkMetadata, params.replayKey)) {
    return true;
  }

  const db = tenantDb(trx, params.tenantId);
  const validUuidSyncRunId = isUuid(params.syncRunId) ? params.syncRunId : null;

  const priorTransition = await db
    .table('entra_contact_link_transitions')
    .where({
      entra_tenant_id: params.entraTenantId,
      entra_object_id: params.entraObjectId,
      transition_kind: params.transitionKind,
      from_client_id: params.clientId,
      from_contact_name_id: params.contactNameId,
    })
    .andWhere((qb) => {
      qb.whereRaw(`metadata->>'legacyInactivationReplayKey' = ?`, [params.replayKey]);
      if (validUuidSyncRunId) {
        qb.orWhere('sync_run_id', validUuidSyncRunId);
      }
    })
    .first(['transition_id']);
  if (priorTransition?.transition_id) {
    return true;
  }

  const legacyDedupeKey = buildEntraCoManagedSeatEffectDedupeKey({
    transitionId: null,
    transitionKind: params.transitionKind,
    entraTenantId: params.entraTenantId,
    entraObjectId: params.entraObjectId,
    sourceClientId: params.clientId,
    sourceContactNameId: params.contactNameId,
    syncRunId: params.syncRunId,
    metadata: { legacySyncRunReplay: true },
  });

  const priorEffectByDedupe = await db
    .table('entra_transition_pending_effects')
    .where({ dedupe_key: legacyDedupeKey })
    .first(['effect_id']);
  if (priorEffectByDedupe?.effect_id) {
    return true;
  }

  const legacyPortalDedupeKey = buildEntraClientPortalEffectDedupeKey(
    {
      transitionId: null,
      transitionKind: params.transitionKind,
      entraTenantId: params.entraTenantId,
      entraObjectId: params.entraObjectId,
      sourceClientId: params.clientId,
      sourceContactNameId: params.contactNameId,
      syncRunId: params.syncRunId,
      metadata: { legacySyncRunReplay: true },
    },
    'block'
  );

  const priorPortalEffectByDedupe = await db
    .table('entra_transition_pending_effects')
    .where({ dedupe_key: legacyPortalDedupeKey })
    .first(['effect_id']);
  if (priorPortalEffectByDedupe?.effect_id) {
    return true;
  }

  if (validUuidSyncRunId) {
    const priorEffectBySyncRun = await db
      .table('entra_transition_pending_effects')
      .where({
        entra_tenant_id: params.entraTenantId,
        entra_object_id: params.entraObjectId,
        transition_kind: params.transitionKind,
        source_client_id: params.clientId,
        source_contact_name_id: params.contactNameId,
        sync_run_id: validUuidSyncRunId,
      })
      .first(['effect_id']);
    if (priorEffectBySyncRun?.effect_id) {
      return true;
    }
  }

  return false;
}

function requireClientId(clientId: string): string {
  const trimmed = typeof clientId === 'string' ? clientId.trim() : '';
  if (!trimmed) {
    throw new Error('clientId is required for Entra disable and exclusion operations.');
  }
  return trimmed;
}

async function lockAndValidateLegacyClientMapping(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    clientId: string;
    entraTenantId: string;
    options?: EntraLegacyInactivationOptions;
  }
): Promise<{ managedTenantId: string | null; mappingId: string }> {
  const { options } = params;
  const mappingId = typeof options?.mappingId === 'string' ? options.mappingId.trim() : '';
  const hasMappingId = mappingId.length > 0;
  const hasExpectedRevision = options?.expectedMappingRevision !== undefined;

  // Strict total lock order Steps 1 & 2:
  //   1. entra_managed_tenants (FOR SHARE)
  //   2. entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE)
  // Acquired BEFORE Step 3 (advisory lock) and Step 4 (entra_contact_links FOR UPDATE).
  const { managedTenantId, activeMappings } = await lockAndValidateManagedDirectoryMappings(trx, {
    tenantId: params.tenantId,
    managedTenantId: options?.managedTenantId,
    entraTenantId: params.entraTenantId,
    expectedSiblingMappings: options?.expectedSiblingMappings,
  });

  const matchingMapping = activeMappings.find(
    (row) => row.clientId === params.clientId && (!hasMappingId || row.mappingId === mappingId)
  );
  if (!matchingMapping) {
    throw new EntraContactLinkGuardError(
      'INACTIVE_MAPPING',
      'No active confirmed Entra mapping matches this client and directory.',
      {
        clientId: params.clientId,
        managedTenantId,
        mappingId: hasMappingId ? mappingId : null,
        entraTenantId: params.entraTenantId,
      }
    );
  }

  const actualRevision = matchingMapping.revision;
  if (hasExpectedRevision) {
    if (!Number.isInteger(actualRevision) || actualRevision !== options.expectedMappingRevision) {
      throw new EntraContactLinkGuardError(
        'STALE_MAPPING_REVISION',
        `Entra mapping revision ${actualRevision} does not match expected revision ${options.expectedMappingRevision}.`,
        {
          clientId: params.clientId,
          mappingId: matchingMapping.mappingId,
          expectedMappingRevision: options.expectedMappingRevision,
          actualMappingRevision: actualRevision,
        }
      );
    }
  }
  if (!Number.isInteger(actualRevision) || actualRevision < 1) {
    throw new EntraContactLinkGuardError(
      'INACTIVE_MAPPING',
      `Entra mapping ${matchingMapping.mappingId} has an invalid revision.`,
      {
        clientId: params.clientId,
        mappingId: matchingMapping.mappingId,
        actualMappingRevision: actualRevision,
      }
    );
  }

  return {
    managedTenantId: managedTenantId ?? options?.managedTenantId ?? null,
    mappingId: matchingMapping.mappingId,
  };
}

async function runLegacyInactivationIdentity(
  tenantId: string,
  clientId: string,
  identity: EntraIdentityRef,
  operation: 'disabled' | 'deleted' | 'excluded',
  options: EntraLegacyInactivationOptions | undefined,
  run: () => Promise<number>
): Promise<number> {
  try {
    return await run();
  } catch (error) {
    if (isEntraContactLinkGuardError(error) && error.code === 'PENDING_RECONCILIATION') {
      const issue: EntraLegacyInactivationPendingIssue = {
        identity,
        code: 'PENDING_RECONCILIATION',
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      };
      logger.warn('Entra legacy inactivation skipped identity pending reconciliation', {
        tenantId,
        clientId,
        operation,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
        code: error.code,
        error: error.message,
      });
      options?.issues?.push(issue);
      options?.onPendingReconciliation?.(issue);
      return 0;
    }
    if (options?.onIdentityError) {
      options.onIdentityError({ identity, operation, error });
      return 0;
    }
    throw error;
  }
}

async function markIdentityInactive(
  tenantId: string,
  clientId: string,
  identity: EntraIdentityRef,
  reason: string,
  accountEnabled = false,
  protectSharedMailboxes = false,
  options?: EntraLegacyInactivationOptions
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();

    return withTransaction(knex, async (trx) => {
      const db = tenantDb(trx, tenantId);
      const now = trx.fn.now();

      // Strict total lock order Steps 1 & 2: lock managed directory and active
      // confirmed client mappings (FOR SHARE) and validate live client mapping.
      const { managedTenantId: resolvedManagedTenantId, mappingId: resolvedMappingId } =
        await lockAndValidateLegacyClientMapping(trx, {
          tenantId,
          clientId: scopedClientId,
          entraTenantId: identity.entraTenantId,
          options,
        });

      // Strict total lock order Step 3: per-identity transaction-scoped advisory lock.
      await acquireEntraIdentityTransitionLock(trx, {
        tenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
      });

      // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
      const existingLink = await selectCanonicalEntraLinkForUpdate(
        trx,
        tenantId,
        identity.entraTenantId,
        identity.entraObjectId
      );

      // Refuse legacy mutations while the identity is mid-recovery.
      await assertNotPendingReconciliation(trx, {
        tenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
        existingLink,
      });

      if (!existingLink?.link_id) {
        const normalizedSyncRunId = normalizeLegacySyncRunId(options?.syncRunId);
        await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
          tenantId,
          managedTenantId: resolvedManagedTenantId,
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
          triggerKind: 'departure',
          clientIds: [scopedClientId],
          candidateEmails: collectNormalizedIdentityEmails({
            email: identity.email,
            userPrincipalName: identity.userPrincipalName,
          }),
          linkId: null,
          sourceClientId: scopedClientId,
          sourceContactNameId: null,
          entraDisplayName: identity.displayName ?? null,
          entraEmail: identity.email ?? null,
          entraUserPrincipalName: identity.userPrincipalName ?? null,
          syncRunId: normalizedSyncRunId,
          reason,
        });
        return 0;
      }

      if (String(existingLink.client_id ?? '') !== scopedClientId) {
        return 0;
      }

      const contactNameId = String(existingLink.contact_name_id);
      const normalizedSyncRunId = normalizeLegacySyncRunId(options?.syncRunId);
      const replayKey = normalizedSyncRunId
        ? buildLegacyInactivationReplayKey({
            syncRunId: normalizedSyncRunId,
            transitionKind: 'departure',
            entraTenantId: identity.entraTenantId,
            entraObjectId: identity.entraObjectId,
            clientId: scopedClientId,
            contactNameId,
          })
        : null;
      if (
        normalizedSyncRunId &&
        replayKey &&
        (await hasCompletedLegacyInactivationReplayInTrx(trx, {
          tenantId,
          transitionKind: 'departure',
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
          clientId: scopedClientId,
          contactNameId,
          syncRunId: normalizedSyncRunId,
          replayKey,
          existingLinkMetadata: existingLink.metadata,
        }))
      ) {
        return 0;
      }

      const contactQuery = db
        .table('contacts')
        .where({
          client_id: scopedClientId,
          contact_name_id: contactNameId,
        });
      if (protectSharedMailboxes) {
        contactQuery.whereRaw('contact_kind IS DISTINCT FROM ?', ['shared_mailbox']);
      }
      const eligibleContact = await contactQuery.first([
        'contact_name_id',
        'email',
        'entra_user_principal_name',
        'full_name',
      ]);
      if (!eligibleContact?.contact_name_id) {
        return 0;
      }

      // Step 4 write before Step 5 write: update entra_contact_links before contacts.
      await db
        .table('entra_contact_links')
        .where({
          link_id: existingLink.link_id,
          client_id: scopedClientId,
          entra_tenant_id: identity.entraTenantId,
          entra_object_id: identity.entraObjectId,
          contact_name_id: contactNameId,
        })
        .update({
          is_active: false,
          link_status: 'inactive',
          last_synced_at: now,
          ...(replayKey
            ? {
                metadata: trx.raw('?::jsonb', [
                  JSON.stringify(
                    appendLegacyInactivationReplayMarker(existingLink.metadata, replayKey)
                  ),
                ]),
              }
            : {}),
          updated_at: now,
        });

      await trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], () =>
        db
          .table('contacts')
          .where({
            client_id: scopedClientId,
            contact_name_id: contactNameId,
          })
          .update({
            is_inactive: true,
            entra_account_enabled: accountEnabled,
            entra_sync_status: 'inactive',
            entra_sync_status_reason: reason,
            last_entra_sync_at: now,
            updated_at: now,
          })
      );

      const persistedSyncRunId = isUuid(normalizedSyncRunId) ? normalizedSyncRunId : null;
      const transitionId = randomUUID();
      await recordEntraContactLinkTransition(trx, {
        transitionId,
        tenantId,
        linkId: String(existingLink.link_id),
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
        transitionKind: 'departure',
        reason,
        fromClientId: scopedClientId,
        fromContactNameId: contactNameId,
        fromMappingId: resolvedMappingId,
        toClientId: null,
        toContactNameId: null,
        toMappingId: null,
        sourceDeactivated: true,
        discrepancySurfaced: false,
        syncRunId: persistedSyncRunId,
        metadata: {
          legacyDisableHandler: true,
          ...(replayKey
            ? {
                legacyInactivationReplayKey: replayKey,
                legacySyncRunId: normalizedSyncRunId,
              }
            : {}),
        },
      });

      const effectRegistry = options?.effectRegistry ?? defaultEntraTransitionEffectRegistry;
      const effectPlanContext = {
        tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
        transitionKind: 'departure' as const,
        transitionId,
        linkId: String(existingLink.link_id),
        sourceClientId: scopedClientId,
        sourceContactNameId: contactNameId,
        sourceMappingId: resolvedMappingId,
        destinationClientId: null,
        destinationContactNameId: null,
        destinationMappingId: null,
        sourceDeactivated: true,
        reason,
        syncRunId: normalizedSyncRunId,
        ...(normalizedSyncRunId ? { metadata: { legacySyncRunReplay: true } } : {}),
      };
      const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
      await persistPlannedEntraTransitionEffectsInTrx(trx, {
        context: {
          ...effectPlanContext,
          syncRunId: persistedSyncRunId,
        },
        plannedEffects,
      });

      await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
        tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
        triggerKind: 'departure',
        clientIds: [scopedClientId],
        candidateEmails: collectNormalizedIdentityEmails({
          email: identity.email,
          userPrincipalName: identity.userPrincipalName,
          contactEmails: [
            eligibleContact.email ? String(eligibleContact.email) : null,
            eligibleContact.entra_user_principal_name
              ? String(eligibleContact.entra_user_principal_name)
              : null,
          ],
        }),
        transitionId,
        linkId: String(existingLink.link_id),
        sourceClientId: scopedClientId,
        sourceContactNameId: contactNameId,
        entraDisplayName:
          identity.displayName ??
          (eligibleContact.full_name ? String(eligibleContact.full_name) : null),
        entraEmail:
          identity.email ?? (eligibleContact.email ? String(eligibleContact.email) : null),
        entraUserPrincipalName:
          identity.userPrincipalName ??
          (eligibleContact.entra_user_principal_name
            ? String(eligibleContact.entra_user_principal_name)
            : null),
        syncRunId: normalizedSyncRunId,
        reason,
      });

      return 1;
    });
  });
}

/**
 * How many contacts marking these identities inactive would touch, without
 * touching any of them.
 *
 * F8: markDisabledEntraUsersInactive runs outside executeEntraSync and was not
 * dry-run guarded, so a "preview" would have deactivated real contacts. The
 * preflight calls this instead — same query that decides which contacts the
 * real run updates, minus the update.
 */
export async function countEntraIdentityLinkedContacts(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[]
): Promise<number> {
  const linked = await selectLinkedEntraIdentities(tenantId, clientId, identities);
  return linked.reduce((total, entry) => total + entry.linkedContactCount, 0);
}

export interface LinkedEntraIdentity<T extends EntraIdentityRef = EntraIdentityRef> {
  identity: T;
  linkedContactCount: number;
  contactNameIds?: string[];
}

/**
 * Which of these identities are actually linked to a contact, and to how many.
 *
 * The preview needs the *which*, not just the total: a disabled Microsoft
 * account that was never synced here has no contact to mark inactive, and
 * listing it under "Marked inactive" promises a change that will not happen.
 */
export async function selectLinkedEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<Array<LinkedEntraIdentity<T>>> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) {
    return [];
  }

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);

    const linked: Array<LinkedEntraIdentity<T>> = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const links = await query
        .where({
          'link.client_id': scopedClientId,
          'contact.client_id': scopedClientId,
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
        })
        .whereRaw('contact.contact_kind IS DISTINCT FROM ?', ['shared_mailbox'])
        .select('link.contact_name_id');

      if (links.length > 0) {
        linked.push({
          identity,
          linkedContactCount: links.length,
          contactNameIds: links.map((row: { contact_name_id: unknown }) =>
            String(row.contact_name_id)
          ),
        });
      }
    }

    return linked;
  });
}

/** Remove identities whose linked contact is a previously classified shared mailbox. */
export async function excludeSharedMailboxEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<T[]> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) return [];
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const safe: T[] = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const shared = await query
        .where({
          'link.client_id': scopedClientId,
          'contact.client_id': scopedClientId,
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
        })
        .where({ 'contact.contact_kind': 'shared_mailbox' })
        .first('contact.contact_name_id');
      if (!shared) safe.push(identity);
    }
    return safe;
  });
}

/**
 * Remove identities that already have a canonical `entra_contact_links` row owned
 * by a different client in the same Alga tenant.
 *
 * Strictly read-only, tenant-scoped via `tenantDb`, and lock-free. Matches the
 * live foreign-owner guard (`String(existingLink.client_id ?? '') !== scopedClientId`)
 * so dry-run departure previews never emit legacy co-managed seat review
 * candidates for identities canonically owned by another client.
 */
export async function excludeForeignOwnedEntraIdentitiesWithDb<T extends EntraIdentityRef>(
  knex: Knex,
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<T[]> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) return [];

  const objectIdsByTenant = new Map<string, Set<string>>();
  for (const identity of identities) {
    let objectIds = objectIdsByTenant.get(identity.entraTenantId);
    if (!objectIds) {
      objectIds = new Set<string>();
      objectIdsByTenant.set(identity.entraTenantId, objectIds);
    }
    objectIds.add(identity.entraObjectId);
  }

  const db = tenantDb(knex, tenantId);
  const foreignOwnedKeys = new Set<string>();
  for (const [entraTenantId, objectIdSet] of objectIdsByTenant.entries()) {
    const rows = (await db
      .table('entra_contact_links')
      .where({ entra_tenant_id: entraTenantId })
      .whereIn('entra_object_id', Array.from(objectIdSet))
      .select(['entra_tenant_id', 'entra_object_id', 'link_id', 'client_id'])) as Array<{
      entra_tenant_id?: unknown;
      entra_object_id?: unknown;
      link_id?: unknown;
      client_id?: unknown;
    }>;

    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.link_id && String(row.client_id ?? '') !== scopedClientId) {
        const rowTenant = String(row.entra_tenant_id ?? entraTenantId);
        const rowObject = String(row.entra_object_id ?? '');
        if (!rowObject) continue;
        foreignOwnedKeys.add(`${rowTenant}\0${rowObject}`);
      }
    }
  }

  return identities.filter(
    (identity) => !foreignOwnedKeys.has(`${identity.entraTenantId}\0${identity.entraObjectId}`)
  );
}

/**
 * Tenant-scoped wrapper around `excludeForeignOwnedEntraIdentitiesWithDb`.
 */
export async function excludeForeignOwnedEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<T[]> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) return [];
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return excludeForeignOwnedEntraIdentitiesWithDb(knex, tenantId, scopedClientId, identities);
  });
}

/** Contacts an exclusion can actually deactivate; keep preview aligned with the write guard. */
export async function selectDeactivatableExcludedEntraIdentities<T extends EntraIdentityRef>(
  tenantId: string,
  clientId: string,
  identities: T[]
): Promise<Array<LinkedEntraIdentity<T>>> {
  const scopedClientId = requireClientId(clientId);
  if (identities.length === 0) return [];

  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenantId);
    const eligible: Array<LinkedEntraIdentity<T>> = [];
    for (const identity of identities) {
      const query = db.table('entra_contact_links as link');
      db.tenantJoin(query, 'contacts as contact', 'link.contact_name_id', 'contact.contact_name_id');
      const links = await query
        .where({
          'link.client_id': scopedClientId,
          'contact.client_id': scopedClientId,
          'link.entra_tenant_id': identity.entraTenantId,
          'link.entra_object_id': identity.entraObjectId,
          'link.is_active': true,
          'contact.is_inactive': false,
        })
        .whereNull('contact.entra_sync_status_reason')
        .select('link.contact_name_id');
      if (links.length > 0) {
        eligible.push({
          identity,
          linkedContactCount: links.length,
          contactNameIds: links.map((row: { contact_name_id: unknown }) =>
            String(row.contact_name_id)
          ),
        });
      }
    }
    return eligible;
  });
}

export async function markDisabledEntraUsersInactive(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[],
  options?: EntraLegacyInactivationOptions
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  let updated = 0;
  for (const identity of identities) {
    updated += await runLegacyInactivationIdentity(
      tenantId,
      scopedClientId,
      identity,
      'disabled',
      options,
      () =>
        markIdentityInactive(
          tenantId,
          scopedClientId,
          identity,
          'disabled_upstream',
          false,
          true,
          options
        )
    );
  }
  return updated;
}

export async function markExcludedEntraUsersInactive(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[],
  options?: EntraLegacyInactivationOptions
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  let updated = 0;
  for (const identity of identities) {
    updated += await runLegacyInactivationIdentity(
      tenantId,
      scopedClientId,
      identity,
      'excluded',
      options,
      () =>
        runWithTenant(tenantId, async () => {
          const { knex } = await createTenantKnex();
          return withTransaction(knex, async (trx) => {
            const db = tenantDb(trx, tenantId);

            // Strict total lock order Steps 1 & 2: lock managed directory and active
            // confirmed client mappings (FOR SHARE) and validate live client mapping.
            const { managedTenantId: resolvedManagedTenantId, mappingId: resolvedMappingId } =
              await lockAndValidateLegacyClientMapping(trx, {
                tenantId,
                clientId: scopedClientId,
                entraTenantId: identity.entraTenantId,
                options,
              });

            // Strict total lock order Step 3: per-identity transaction-scoped advisory lock.
            await acquireEntraIdentityTransitionLock(trx, {
              tenantId,
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
            });

            // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
            const existingLink = await selectCanonicalEntraLinkForUpdate(
              trx,
              tenantId,
              identity.entraTenantId,
              identity.entraObjectId
            );

            if (!existingLink?.link_id) {
              return 0;
            }

            // Refuse legacy mutations while the identity is mid-recovery.
            await assertNotPendingReconciliation(trx, {
              tenantId,
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
              existingLink,
            });

            if (
              String(existingLink.client_id ?? '') !== scopedClientId ||
              !Boolean(existingLink.is_active)
            ) {
              return 0;
            }

            const contactNameId = String(existingLink.contact_name_id);
            const normalizedSyncRunId = normalizeLegacySyncRunId(options?.syncRunId);
            const replayKey = normalizedSyncRunId
              ? buildLegacyInactivationReplayKey({
                  syncRunId: normalizedSyncRunId,
                  transitionKind: 'exclusion',
                  entraTenantId: identity.entraTenantId,
                  entraObjectId: identity.entraObjectId,
                  clientId: scopedClientId,
                  contactNameId,
                })
              : null;
            if (
              normalizedSyncRunId &&
              replayKey &&
              (await hasCompletedLegacyInactivationReplayInTrx(trx, {
                tenantId,
                transitionKind: 'exclusion',
                entraTenantId: identity.entraTenantId,
                entraObjectId: identity.entraObjectId,
                clientId: scopedClientId,
                contactNameId,
                syncRunId: normalizedSyncRunId,
                replayKey,
                existingLinkMetadata: existingLink.metadata,
              }))
            ) {
              return 0;
            }

            const eligibleContact = await db
              .table('contacts')
              .where({
                client_id: scopedClientId,
                contact_name_id: contactNameId,
                is_inactive: false,
              })
              .whereNull('entra_sync_status_reason')
              .first(['contact_name_id', 'email', 'entra_user_principal_name', 'full_name']);
            if (!eligibleContact?.contact_name_id) {
              return 0;
            }

            const now = trx.fn.now();

            // Step 4 write before Step 5 write: update entra_contact_links before contacts.
            await db
              .table('entra_contact_links')
              .where({
                link_id: existingLink.link_id,
                client_id: scopedClientId,
                entra_tenant_id: identity.entraTenantId,
                entra_object_id: identity.entraObjectId,
                contact_name_id: contactNameId,
                is_active: true,
              })
              .update({
                is_active: false,
                link_status: 'inactive',
                last_synced_at: now,
                ...(replayKey
                  ? {
                      metadata: trx.raw('?::jsonb', [
                        JSON.stringify(
                          appendLegacyInactivationReplayMarker(existingLink.metadata, replayKey)
                        ),
                      ]),
                    }
                  : {}),
                updated_at: now,
              });

            await trackContactUpdates(trx, tenantId, [contactNameId], ['is_inactive'], () =>
              db
                .table('contacts')
                .where({
                  client_id: scopedClientId,
                  contact_name_id: contactNameId,
                  is_inactive: false,
                })
                .whereNull('entra_sync_status_reason')
                .update({
                  is_inactive: true,
                  entra_account_enabled: true,
                  entra_sync_status: 'inactive',
                  entra_sync_status_reason: 'excluded_by_filter',
                  last_entra_sync_at: now,
                  updated_at: now,
                })
            );

            const persistedSyncRunId = isUuid(normalizedSyncRunId) ? normalizedSyncRunId : null;
            const transitionId = randomUUID();
            await recordEntraContactLinkTransition(trx, {
              transitionId,
              tenantId,
              linkId: String(existingLink.link_id),
              managedTenantId: resolvedManagedTenantId,
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
              transitionKind: 'exclusion',
              reason: 'excluded_by_filter',
              fromClientId: scopedClientId,
              fromContactNameId: contactNameId,
              fromMappingId: resolvedMappingId,
              toClientId: null,
              toContactNameId: null,
              toMappingId: null,
              sourceDeactivated: true,
              discrepancySurfaced: false,
              syncRunId: persistedSyncRunId,
              metadata: {
                legacyDisableHandler: true,
                ...(replayKey
                  ? {
                      legacyInactivationReplayKey: replayKey,
                      legacySyncRunId: normalizedSyncRunId,
                    }
                  : {}),
              },
            });

            const effectRegistry = options?.effectRegistry ?? defaultEntraTransitionEffectRegistry;
            const effectPlanContext = {
              tenantId,
              managedTenantId: resolvedManagedTenantId,
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
              transitionKind: 'exclusion' as const,
              transitionId,
              linkId: String(existingLink.link_id),
              sourceClientId: scopedClientId,
              sourceContactNameId: contactNameId,
              sourceMappingId: resolvedMappingId,
              destinationClientId: null,
              destinationContactNameId: null,
              destinationMappingId: null,
              sourceDeactivated: true,
              reason: 'excluded_by_filter',
              syncRunId: normalizedSyncRunId,
              ...(normalizedSyncRunId ? { metadata: { legacySyncRunReplay: true } } : {}),
            };
            const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
            await persistPlannedEntraTransitionEffectsInTrx(trx, {
              context: {
                ...effectPlanContext,
                syncRunId: persistedSyncRunId,
              },
              plannedEffects,
            });

            await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
              tenantId,
              managedTenantId: resolvedManagedTenantId,
              entraTenantId: identity.entraTenantId,
              entraObjectId: identity.entraObjectId,
              triggerKind: 'exclusion',
              clientIds: [scopedClientId],
              candidateEmails: collectNormalizedIdentityEmails({
                email: identity.email,
                userPrincipalName: identity.userPrincipalName,
                contactEmails: [
                  eligibleContact.email ? String(eligibleContact.email) : null,
                  eligibleContact.entra_user_principal_name
                    ? String(eligibleContact.entra_user_principal_name)
                    : null,
                ],
              }),
              transitionId,
              linkId: String(existingLink.link_id),
              sourceClientId: scopedClientId,
              sourceContactNameId: contactNameId,
              entraDisplayName:
                identity.displayName ??
                (eligibleContact.full_name ? String(eligibleContact.full_name) : null),
              entraEmail:
                identity.email ??
                (eligibleContact.email ? String(eligibleContact.email) : null),
              entraUserPrincipalName:
                identity.userPrincipalName ??
                (eligibleContact.entra_user_principal_name
                  ? String(eligibleContact.entra_user_principal_name)
                  : null),
              syncRunId: normalizedSyncRunId,
              reason: 'excluded_by_filter',
            });

            return 1;
          });
        })
    );
  }
  return updated;
}

export async function markDeletedEntraUsersInactive(
  tenantId: string,
  clientId: string,
  identities: EntraIdentityRef[],
  options?: EntraLegacyInactivationOptions
): Promise<number> {
  const scopedClientId = requireClientId(clientId);
  let updated = 0;
  for (const identity of identities) {
    updated += await runLegacyInactivationIdentity(
      tenantId,
      scopedClientId,
      identity,
      'deleted',
      options,
      () =>
        markIdentityInactive(
          tenantId,
          scopedClientId,
          identity,
          'deleted_upstream',
          false,
          false,
          options
        )
    );
  }
  return updated;
}
