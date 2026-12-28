import { randomUUID } from 'crypto';
import type { ContactPhoneNumberInput } from '@alga-psa/types';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';
import {
  clearExcludedContactRetainedDiscrepanciesBatchWithDb,
  clearExcludedContactRetainedDiscrepanciesWithDb,
  queueExcludedContactRetainedDiscrepancyWithDb,
} from '../reconciliationQueueService';
import { buildContactFieldSyncPatch, buildEntraContactPhoneNumbers } from './contactFieldSync';
import { EntraContactLinkGuardError } from './contactLinkRepository';
import {
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  type EntraExpectedSiblingMapping,
  type EntraSnapshotFreshnessGuard,
  acquireEntraIdentityTransitionLock,
  assertNotPendingReconciliation,
  assertSnapshotFreshness,
  isEntraStaleTransitionError,
  lockAndValidateManagedDirectoryMappings,
  mergeSnapshotWatermarkIntoLinkMetadata,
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
import {
  executeEntraContactTransferWithDb,
  type ExecuteEntraContactTransferResult,
} from './contactTransferCommand';
import {
  canReactivateEntraContactOnSync,
  isExclusionReasonDeactivatable,
  recordEntraContactLinkTransition,
} from './contactTransitionHistory';
import {
  resolveMappingClientPortalPolicy,
  type ResolvedMappingClientPortalPolicy,
} from './clientPortalEntitlementResolution';
import { buildPortalTransitionUserSnapshot } from './clientPortalTransitionEffect';
import type {
  EntraDirectorySyncPlan,
  EntraPriorCanonicalLink,
  EntraSyncDepartureTransition,
  EntraSyncExclusionTransition,
  EntraSyncPlannedMapping,
  EntraSyncReturnTransition,
  EntraSyncTransferTransition,
} from './syncPlanner';
import type { EntraSyncUser, EntraSyncUserIssue } from './types';

function entraContactEventKeys(
  user: EntraSyncUser,
  fieldSyncConfig?: Record<string, unknown>
): string[] {
  return Array.from(
    new Set([
      ...Object.keys(buildContactFieldSyncPatch(user, fieldSyncConfig || {})),
      'is_inactive',
      'contact_kind',
    ])
  );
}

async function detectContactFieldChangesInConn(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  clientId: string,
  contactNameId: string,
  directContactPatch: Record<string, unknown>,
  phoneNumbers: ContactPhoneNumberInput[] | undefined
): Promise<boolean> {
  const db = tenantDb(conn, tenantId);
  const patchColumns = Object.keys(directContactPatch);

  if (patchColumns.length > 0) {
    const existing = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first(patchColumns);

    const changed = patchColumns.some((column) => {
      const nextValue = directContactPatch[column] ?? null;
      const currentValue = (existing as Record<string, unknown> | undefined)?.[column] ?? null;
      return nextValue !== currentValue;
    });
    if (changed) {
      return true;
    }
  }

  if (phoneNumbers === undefined) {
    return false;
  }

  const existingPhones = await db
    .table('contact_phone_numbers')
    .where({ contact_name_id: contactNameId })
    .orderBy('display_order')
    .select(['phone_number', 'canonical_type', 'extension']);

  const describe = (
    rows: Array<{ phone_number?: unknown; canonical_type?: unknown; extension?: unknown }>
  ): string =>
    JSON.stringify(
      rows.map((row) => [
        String(row.phone_number ?? ''),
        String(row.canonical_type ?? ''),
        String(row.extension ?? ''),
      ])
    );

  return describe(existingPhones) !== describe(phoneNumbers);
}

// ============================================================================
// F026: Confirmed Exclusion Reconciliation
// ============================================================================

export interface ApplyEntraContactExclusionInput {
  tenantId: string;
  managedTenantId?: string | null;
  transition: EntraSyncExclusionTransition;
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  snapshotCollectedAt?: string | null;
  snapshotComplete?: boolean;
  maxSnapshotAgeMs?: number | null;
  nowMs?: number;
  syncRunId?: string | null;
  effectRegistry?: EntraTransitionEffectRegistry;
}

export interface ApplyEntraContactExclusionResult {
  action: 'deactivated' | 'retained_discrepancy' | 'noop';
  deactivated: boolean;
  discrepancySurfaced: boolean;
  discrepancyAction?: 'inserted' | 'updated';
  queueItemId?: string;
  linkId?: string;
  contactNameId?: string;
  transitionId?: string;
  pendingEffectIds?: string[];
}

/**
 * Reconciles a confirmed exclusion transition (no destination, complete snapshot)
 * in one database transaction, honoring ONLY the prior mapping's effective
 * `deactivateExcludedContacts` policy (F026).
 */
export async function applyEntraContactExclusionWithDb(
  knex: Knex,
  input: ApplyEntraContactExclusionInput
): Promise<ApplyEntraContactExclusionResult> {
  const { transition } = input;
  const clientId = transition.targetClientId.trim();
  if (!clientId) {
    return { action: 'noop', deactivated: false, discrepancySurfaced: false };
  }

  const deactivatable = isExclusionReasonDeactivatable(
    transition.unassignedReason,
    transition.exclusionReason
  );
  if (!deactivatable) {
    return { action: 'noop', deactivated: false, discrepancySurfaced: false };
  }

  const shouldDeactivate =
    transition.deactivateExcludedContacts && transition.priorMappingDeactivatePolicy;

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, input.tenantId);

    // Strict total lock order Steps 1 & 2: lock entra_managed_tenants (FOR SHARE) and
    // active confirmed entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE)
    // BEFORE the per-identity advisory lock and entra_contact_links (FOR UPDATE).
    // Preserves no-op / non-throwing semantics when directory is absent and no
    // expectedSiblingMappings guard was requested.
    const { managedTenantId: lockedManagedTenantId } =
      await lockAndValidateManagedDirectoryMappings(trx, {
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        expectedSiblingMappings: input.expectedSiblingMappings,
        allowMissingDirectory: input.expectedSiblingMappings === undefined,
      });
    const resolvedManagedTenantId = lockedManagedTenantId || input.managedTenantId || null;

    // Strict total lock order Step 3: per-identity transaction-scoped advisory lock
    // (delegates to canonical lockEntraIdentityAdvisoryInTrx shared with S14).
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: input.tenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
    });

    // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
    const linkRow = await selectCanonicalEntraLinkForUpdate(
      trx,
      input.tenantId,
      transition.identity.entraTenantId,
      transition.identity.entraObjectId
    );

    await assertNotPendingReconciliation(trx, {
      tenantId: input.tenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      existingLink: linkRow,
    });

    if (linkRow?.link_id) {
      const actualClientId = linkRow.client_id ? String(linkRow.client_id) : null;
      const actualContactNameId = linkRow.contact_name_id ? String(linkRow.contact_name_id) : null;
      const actualLinkId = String(linkRow.link_id);
      if (
        actualClientId !== clientId ||
        (transition.priorOwner?.contactNameId &&
          actualContactNameId !== transition.priorOwner.contactNameId) ||
        (transition.priorOwner?.linkId && actualLinkId !== transition.priorOwner.linkId)
      ) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link for ${transition.identity.entraObjectId} no longer matches expected prior owner in client ${clientId}.`,
          {
            expectedClientId: clientId,
            expectedContactNameId: transition.priorOwner?.contactNameId ?? null,
            expectedLinkId: transition.priorOwner?.linkId ?? null,
            actualClientId,
            actualContactNameId,
            actualLinkId,
          }
        );
      }
    }

    if (!linkRow?.link_id || !Boolean(linkRow.is_active)) {
      if (input.expectedSiblingMappings !== undefined) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link for ${transition.identity.entraObjectId} in client ${clientId} is no longer active.`,
          {
            clientId,
            entraObjectId: transition.identity.entraObjectId,
            exists: Boolean(linkRow?.link_id),
            isActive: linkRow ? Boolean(linkRow.is_active) : false,
          }
        );
      }
      return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
    }

    const snapshotFreshness: EntraSnapshotFreshnessGuard | undefined =
      input.snapshotId !== undefined ||
      input.snapshotRevision !== undefined ||
      input.snapshotCollectedAt !== undefined ||
      input.snapshotComplete !== undefined ||
      input.maxSnapshotAgeMs !== undefined
        ? {
            snapshotId: input.snapshotId,
            snapshotRevision: input.snapshotRevision,
            snapshotCollectedAt: input.snapshotCollectedAt,
            snapshotComplete: input.snapshotComplete,
            maxSnapshotAgeMs: input.maxSnapshotAgeMs,
            nowMs: input.nowMs,
          }
        : undefined;

    assertSnapshotFreshness({
      existingMetadata: linkRow.metadata,
      freshness: snapshotFreshness,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
    });

    const linkId = String(linkRow.link_id);
    const contactNameId = String(linkRow.contact_name_id);

    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first([
        'contact_name_id',
        'is_inactive',
        'entra_sync_status_reason',
        'email',
        'entra_user_principal_name',
      ]);

    if (!contactRow?.contact_name_id) {
      return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
    }

    const now = trx.fn.now();
    const effectRegistry = input.effectRegistry ?? defaultEntraTransitionEffectRegistry;
    const nextLinkMetadata = snapshotFreshness
      ? mergeSnapshotWatermarkIntoLinkMetadata(linkRow.metadata, snapshotFreshness)
      : null;

    if (shouldDeactivate) {
      // Preserve manual-inactivity protection: only deactivate active contacts
      // without an existing sync status reason.
      if (contactRow.is_inactive || contactRow.entra_sync_status_reason !== null) {
        return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
      }

      await trackContactUpdates(trx, input.tenantId, [contactNameId], ['is_inactive'], () =>
        db
          .table('contacts')
          .where({
            contact_name_id: contactNameId,
            client_id: clientId,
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

      await db
        .table('entra_contact_links')
        .where({
          link_id: linkId,
          client_id: clientId,
          is_active: true,
        })
        .update({
          is_active: false,
          link_status: 'inactive',
          last_synced_at: now,
          ...(nextLinkMetadata
            ? { metadata: trx.raw('?::jsonb', [JSON.stringify(nextLinkMetadata)]) }
            : {}),
          updated_at: now,
        });

      await clearExcludedContactRetainedDiscrepanciesWithDb(trx, {
        tenantId: input.tenantId,
        clientId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        clearedReason: 'excluded_deactivated',
        snapshotId: input.snapshotId,
        snapshotRevision: input.snapshotRevision,
      });

      const transitionId = randomUUID();
      await recordEntraContactLinkTransition(trx, {
        transitionId,
        tenantId: input.tenantId,
        linkId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        transitionKind: 'exclusion',
        reason: transition.exclusionReason,
        fromClientId: clientId,
        fromContactNameId: contactNameId,
        fromMappingId: transition.targetMappingId,
        toClientId: null,
        toContactNameId: null,
        toMappingId: null,
        sourceDeactivated: true,
        discrepancySurfaced: false,
        snapshotId: input.snapshotId,
        snapshotRevision: input.snapshotRevision,
        syncRunId: input.syncRunId,
        metadata: {
          unassignedReason: transition.unassignedReason,
          exclusionReason: transition.exclusionReason,
          ...(input.snapshotCollectedAt ? { snapshotCollectedAt: input.snapshotCollectedAt } : {}),
        },
      });

      const effectPlanContext = {
        tenantId: input.tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        transitionKind: 'exclusion' as const,
        transitionId,
        linkId,
        sourceClientId: clientId,
        sourceContactNameId: contactNameId,
        sourceMappingId: transition.targetMappingId,
        destinationClientId: null,
        destinationContactNameId: null,
        destinationMappingId: null,
        sourceDeactivated: true,
        reason: transition.exclusionReason,
        snapshotId: input.snapshotId ?? null,
        snapshotRevision: input.snapshotRevision ?? null,
        syncRunId: input.syncRunId ?? null,
        metadata: {
          user: buildPortalTransitionUserSnapshot(transition.user),
        },
      };
      const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
      const persistedEffects = await persistPlannedEntraTransitionEffectsInTrx(trx, {
        context: effectPlanContext,
        plannedEffects,
      });

      // S12 (F038): Surface suspect legacy co-managed seats (`contact_id IS NULL`)
      // for manual review without revoking or mutating by email.
      await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
        tenantId: input.tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        triggerKind: 'exclusion',
        clientIds: [clientId],
        candidateEmails: collectNormalizedIdentityEmails({
          email: transition.user.email,
          userPrincipalName: transition.user.userPrincipalName,
          contactEmails: [
            contactRow.email ? String(contactRow.email) : null,
            contactRow.entra_user_principal_name
              ? String(contactRow.entra_user_principal_name)
              : null,
          ],
        }),
        transitionId,
        linkId,
        sourceClientId: clientId,
        sourceContactNameId: contactNameId,
        entraDisplayName: transition.user.displayName,
        entraEmail: transition.user.email,
        entraUserPrincipalName: transition.user.userPrincipalName,
        snapshotId: input.snapshotId ?? null,
        snapshotRevision: input.snapshotRevision ?? null,
        syncRunId: input.syncRunId ?? null,
        reason: transition.exclusionReason,
      });

      return {
        action: 'deactivated' as const,
        deactivated: true,
        discrepancySurfaced: false,
        linkId,
        contactNameId,
        transitionId,
        pendingEffectIds: persistedEffects.insertedEffectIds,
      };
    }

    // Effective policy is false (retain contact active) -> keep contact and link untouched,
    // persist/deduplicate client-scoped discrepancy queue entry, and record transition history
    // when first surfaced.
    if (contactRow.is_inactive) {
      return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
    }

    if (nextLinkMetadata) {
      await db
        .table('entra_contact_links')
        .where({
          link_id: linkId,
          client_id: clientId,
        })
        .update({
          metadata: trx.raw('?::jsonb', [JSON.stringify(nextLinkMetadata)]),
          updated_at: now,
        });
    }

    const discrepancy = await queueExcludedContactRetainedDiscrepancyWithDb(trx, {
      tenantId: input.tenantId,
      clientId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      userPrincipalName: transition.user.userPrincipalName,
      displayName: transition.user.displayName,
      email: transition.user.email,
      contactNameId,
      linkId,
      mappingId: transition.targetMappingId,
      mappingRevision: transition.targetMappingRevision,
      unassignedReason: transition.unassignedReason,
      exclusionReason: transition.exclusionReason,
      snapshotId: input.snapshotId,
      snapshotRevision: input.snapshotRevision,
    });

    let transitionId: string | undefined;
    if (discrepancy.action === 'inserted') {
      const recorded = await recordEntraContactLinkTransition(trx, {
        tenantId: input.tenantId,
        linkId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        transitionKind: 'exclusion',
        reason: transition.exclusionReason,
        fromClientId: clientId,
        fromContactNameId: contactNameId,
        fromMappingId: transition.targetMappingId,
        toClientId: null,
        toContactNameId: null,
        toMappingId: null,
        sourceDeactivated: false,
        discrepancySurfaced: true,
        snapshotId: input.snapshotId,
        snapshotRevision: input.snapshotRevision,
        syncRunId: input.syncRunId,
        metadata: {
          unassignedReason: transition.unassignedReason,
          exclusionReason: transition.exclusionReason,
          queueItemId: discrepancy.queueItemId,
          ...(input.snapshotCollectedAt ? { snapshotCollectedAt: input.snapshotCollectedAt } : {}),
        },
      });
      transitionId = recorded.transitionId;
    }

    return {
      action: 'retained_discrepancy' as const,
      deactivated: false,
      discrepancySurfaced: true,
      discrepancyAction: discrepancy.action,
      queueItemId: discrepancy.queueItemId,
      linkId,
      contactNameId,
      transitionId,
    };
  });
}

export async function applyEntraContactExclusion(
  input: ApplyEntraContactExclusionInput
): Promise<ApplyEntraContactExclusionResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return applyEntraContactExclusionWithDb(knex, input);
  });
}

// ============================================================================
// F008: Mapping-Retirement Orphaned Link Exclusion / Release
// ============================================================================

export interface ApplyEntraMappingRetirementLinkExclusionInput {
  tenantId: string;
  managedTenantId: string;
  clientId: string;
  mappingId: string;
  linkId: string;
  contactNameId: string;
  entraTenantId: string;
  entraObjectId: string;
  reason: 'mapping_unmapped' | 'mapping_remapped';
  deactivateContact: boolean;
  /** Optional hydrated Entra identity snapshot used when planning portal/seat effects. */
  user?: EntraSyncUser | null;
  /** Optional pre-resolved source mapping client-portal policy. */
  sourcePortalPolicy?: ResolvedMappingClientPortalPolicy | null;
  /** Optional effect registry override (defaults to `defaultEntraTransitionEffectRegistry`). */
  effectRegistry?: EntraTransitionEffectRegistry;
  /**
   * Internal flag for multi-link callers (`unmapEntraMappingWithDb`, `remapEntraMappingWithDb`)
   * that defer `excluded_contact_retained` queue cleanup to a single transaction-wide ascending
   * `queue_item_id` lock pass after all links are processed. Defaults to `false`.
   */
  skipQueueDiscrepancyCleanup?: boolean;
}

export interface ApplyEntraMappingRetirementLinkExclusionResult {
  linkId: string;
  contactNameId: string;
  entraObjectId: string;
  linkDeactivated: boolean;
  contactDeactivated: boolean;
  preservedManualInactivity: boolean;
  transitionId: string | null;
  pendingEffectIds: string[];
}

/**
 * Reconciles a single active `entra_contact_links` row orphaned by unmapping or
 * retargeting its owning mapping row inside the caller's transaction (F008).
 *
 * Always records an `exclusion` transition (never a `departure` transition and
 * never `disabled_upstream`/`deleted_upstream`). When `deactivateContact` is
 * `true`, deactivates sync-eligible active contacts with `excluded_by_filter`
 * via `trackContactUpdates` while preserving manual-inactivity protection,
 * plans portal and co-managed seat revocation effects in the transition ledger,
 * and surfaces suspect legacy co-managed seats for manual review. When
 * `deactivateContact` is `false`, leaves the local contact record untouched and
 * releases only the orphaned link.
 */
export async function applyEntraMappingRetirementLinkExclusionInTrx(
  trx: Knex.Transaction,
  input: ApplyEntraMappingRetirementLinkExclusionInput
): Promise<ApplyEntraMappingRetirementLinkExclusionResult> {
  const db = tenantDb(trx, input.tenantId);
  const now = trx.fn.now();

  const linkRow = (await db
    .table('entra_contact_links')
    .where({
      link_id: input.linkId,
      client_id: input.clientId,
      entra_tenant_id: input.entraTenantId,
      entra_object_id: input.entraObjectId,
    })
    .first([
      'link_id',
      'contact_name_id',
      'client_id',
      'is_active',
      'link_status',
      'metadata',
    ])) as
    | {
        link_id?: string;
        contact_name_id?: string;
        client_id?: string | null;
        is_active?: boolean;
        link_status?: string;
        metadata?: unknown;
      }
    | undefined;

  await assertNotPendingReconciliation(trx, {
    tenantId: input.tenantId,
    entraTenantId: input.entraTenantId,
    entraObjectId: input.entraObjectId,
    existingLink: linkRow?.link_id
      ? {
          link_id: String(linkRow.link_id),
          client_id: linkRow.client_id ? String(linkRow.client_id) : null,
          contact_name_id: String(linkRow.contact_name_id),
          is_active: Boolean(linkRow.is_active),
          link_status: String(linkRow.link_status || (linkRow.is_active ? 'active' : 'inactive')),
          metadata: linkRow.metadata,
        }
      : undefined,
  });

  if (!linkRow?.link_id || !Boolean(linkRow.is_active)) {
    return {
      linkId: input.linkId,
      contactNameId: input.contactNameId,
      entraObjectId: input.entraObjectId,
      linkDeactivated: false,
      contactDeactivated: false,
      preservedManualInactivity: false,
      transitionId: null,
      pendingEffectIds: [],
    };
  }

  const linkId = String(linkRow.link_id);
  const contactNameId = String(linkRow.contact_name_id);

  let contactDeactivated = false;
  let preservedManualInactivity = false;
  let contactRow:
    | {
        contact_name_id?: string;
        is_inactive?: boolean;
        entra_sync_status_reason?: string | null;
        full_name?: string | null;
        email?: string | null;
        entra_user_principal_name?: string | null;
        contact_kind?: string | null;
        entra_account_enabled?: boolean | null;
      }
    | undefined;

  if (input.deactivateContact) {
    contactRow = (await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: input.clientId,
      })
      .first([
        'contact_name_id',
        'is_inactive',
        'entra_sync_status_reason',
        'full_name',
        'email',
        'entra_user_principal_name',
        'contact_kind',
        'entra_account_enabled',
      ])) as typeof contactRow;

    if (contactRow?.contact_name_id) {
      if (!contactRow.is_inactive && contactRow.entra_sync_status_reason === null) {
        await trackContactUpdates(trx, input.tenantId, [contactNameId], ['is_inactive'], () =>
          db
            .table('contacts')
            .where({
              contact_name_id: contactNameId,
              client_id: input.clientId,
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
        contactDeactivated = true;
      } else if (contactRow.is_inactive && contactRow.entra_sync_status_reason === null) {
        // Preserve manual inactivity: never stamp a sync status reason onto a
        // contact an operator deactivated manually.
        preservedManualInactivity = true;
      }
    }
  }

  await db
    .table('entra_contact_links')
    .where({
      link_id: linkId,
      client_id: input.clientId,
      is_active: true,
    })
    .update({
      is_active: false,
      link_status: 'inactive',
      last_synced_at: now,
      updated_at: now,
    });

  if (input.deactivateContact && !input.skipQueueDiscrepancyCleanup) {
    await clearExcludedContactRetainedDiscrepanciesWithDb(trx, {
      tenantId: input.tenantId,
      clientId: input.clientId,
      entraTenantId: input.entraTenantId,
      entraObjectId: input.entraObjectId,
      clearedReason: input.reason,
    });
  }

  const transitionId = randomUUID();
  await recordEntraContactLinkTransition(trx, {
    transitionId,
    tenantId: input.tenantId,
    linkId,
    managedTenantId: input.managedTenantId,
    entraTenantId: input.entraTenantId,
    entraObjectId: input.entraObjectId,
    transitionKind: 'exclusion',
    reason: input.reason,
    fromClientId: input.clientId,
    fromContactNameId: contactNameId,
    fromMappingId: input.mappingId,
    toClientId: null,
    toContactNameId: null,
    toMappingId: null,
    sourceDeactivated: contactDeactivated,
    discrepancySurfaced: false,
    metadata: {
      reconciliationAction: input.deactivateContact
        ? 'deactivate_links_and_contacts'
        : 'retain_contacts_release_links',
      preservedManualInactivity,
    },
  });

  let pendingEffectIds: string[] = [];
  if (input.deactivateContact) {
    const linkMeta =
      linkRow.metadata && typeof linkRow.metadata === 'object' && !Array.isArray(linkRow.metadata)
        ? (linkRow.metadata as Record<string, unknown>)
        : {};
    const fallbackEmail =
      input.user?.email ??
      (contactRow?.email ? String(contactRow.email) : null) ??
      (typeof linkMeta.email === 'string' ? linkMeta.email : null);
    const fallbackUpn =
      input.user?.userPrincipalName ??
      (contactRow?.entra_user_principal_name ? String(contactRow.entra_user_principal_name) : null) ??
      (typeof linkMeta.userPrincipalName === 'string' ? linkMeta.userPrincipalName : null);
    const fallbackDisplayName =
      input.user?.displayName ??
      (contactRow?.full_name ? String(contactRow.full_name) : null) ??
      (typeof linkMeta.displayName === 'string' ? linkMeta.displayName : null);

    const userSnapshot = buildPortalTransitionUserSnapshot(
      input.user ?? {
        entraTenantId: input.entraTenantId,
        entraObjectId: input.entraObjectId,
        userPrincipalName: fallbackUpn,
        email: fallbackEmail,
        displayName: fallbackDisplayName,
        givenName: null,
        surname: null,
        accountEnabled: contactRow?.entra_account_enabled !== false,
        mailboxKind: contactRow?.contact_kind === 'shared_mailbox' ? 'shared' : null,
      }
    );

    const effectRegistry = input.effectRegistry ?? defaultEntraTransitionEffectRegistry;
    const effectPlanContext = {
      tenantId: input.tenantId,
      managedTenantId: input.managedTenantId,
      entraTenantId: input.entraTenantId,
      entraObjectId: input.entraObjectId,
      transitionKind: 'exclusion' as const,
      transitionId,
      linkId,
      sourceClientId: input.clientId,
      sourceContactNameId: contactNameId,
      sourceMappingId: input.mappingId,
      destinationClientId: null,
      destinationContactNameId: null,
      destinationMappingId: null,
      sourceDeactivated: true,
      reason: input.reason,
      snapshotId: null,
      snapshotRevision: null,
      syncRunId: null,
      metadata: {
        user: userSnapshot,
        ...(input.sourcePortalPolicy ? { sourcePortalPolicy: input.sourcePortalPolicy } : {}),
      },
    };
    const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
    const persistedEffects = await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: effectPlanContext,
      plannedEffects,
    });
    pendingEffectIds = persistedEffects.insertedEffectIds;

    // Surface suspect legacy co-managed seats (`contact_id IS NULL`) for manual
    // review without revoking or mutating by email.
    await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
      tenantId: input.tenantId,
      managedTenantId: input.managedTenantId,
      entraTenantId: input.entraTenantId,
      entraObjectId: input.entraObjectId,
      triggerKind: 'exclusion',
      clientIds: [input.clientId],
      candidateEmails: collectNormalizedIdentityEmails({
        email: userSnapshot.email,
        userPrincipalName: userSnapshot.userPrincipalName,
        contactEmails: [
          contactRow?.email ? String(contactRow.email) : null,
          contactRow?.entra_user_principal_name
            ? String(contactRow.entra_user_principal_name)
            : null,
        ],
      }),
      transitionId,
      linkId,
      sourceClientId: input.clientId,
      sourceContactNameId: contactNameId,
      entraDisplayName: userSnapshot.displayName,
      entraEmail: userSnapshot.email,
      entraUserPrincipalName: userSnapshot.userPrincipalName,
      snapshotId: null,
      snapshotRevision: null,
      syncRunId: null,
      reason: input.reason,
    });
  }

  return {
    linkId,
    contactNameId,
    entraObjectId: input.entraObjectId,
    linkDeactivated: true,
    contactDeactivated,
    preservedManualInactivity,
    transitionId,
    pendingEffectIds,
  };
}

// ============================================================================
// F027: Confirmed Departure (Disabled / Deleted) Reconciliation
// ============================================================================

export interface ApplyEntraContactDepartureInput {
  tenantId: string;
  managedTenantId?: string | null;
  clientId: string;
  transition: EntraSyncDepartureTransition;
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  markInactiveWhenDisabled?: boolean;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  snapshotCollectedAt?: string | null;
  snapshotComplete?: boolean;
  maxSnapshotAgeMs?: number | null;
  nowMs?: number;
  syncRunId?: string | null;
  effectRegistry?: EntraTransitionEffectRegistry;
}

export interface ApplyEntraContactDepartureResult {
  action: 'deactivated' | 'already_inactive' | 'protected_shared_mailbox' | 'noop';
  deactivated: boolean;
  linkId?: string;
  contactNameId?: string;
  transitionId?: string;
  pendingEffectIds?: string[];
}

/**
 * Reconciles an authoritative disabled or deleted departure transition in one
 * database transaction strictly against the verified prior owner's contact and
 * canonical link, leaving all sibling clients' contacts untouched (F027).
 */
export async function applyEntraContactDepartureWithDb(
  knex: Knex,
  input: ApplyEntraContactDepartureInput
): Promise<ApplyEntraContactDepartureResult> {
  if (input.markInactiveWhenDisabled === false) {
    return { action: 'noop', deactivated: false };
  }

  const clientId = input.clientId.trim();
  if (!clientId) {
    return { action: 'noop', deactivated: false };
  }

  const { transition } = input;
  if (transition.priorOwner && transition.priorOwner.clientId !== clientId) {
    return { action: 'noop', deactivated: false };
  }

  const statusReason =
    transition.departureReason === 'disabled' ? 'disabled_upstream' : 'deleted_upstream';
  const protectSharedMailboxes = transition.departureReason === 'disabled';

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, input.tenantId);

    // Strict total lock order Steps 1 & 2: lock entra_managed_tenants (FOR SHARE) and
    // active confirmed entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE)
    // BEFORE the per-identity advisory lock and entra_contact_links (FOR UPDATE).
    // Empty activeMappings or absent directory is allowed when expectedSiblingMappings
    // is omitted, so valid departures on inactive/missing mappings continue to work.
    const { managedTenantId: lockedManagedTenantId } =
      await lockAndValidateManagedDirectoryMappings(trx, {
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        expectedSiblingMappings: input.expectedSiblingMappings,
        allowMissingDirectory: input.expectedSiblingMappings === undefined,
      });
    const resolvedManagedTenantId = lockedManagedTenantId || input.managedTenantId || null;

    // Strict total lock order Step 3: per-identity transaction-scoped advisory lock.
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: input.tenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
    });

    // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
    const linkRow = await selectCanonicalEntraLinkForUpdate(
      trx,
      input.tenantId,
      transition.identity.entraTenantId,
      transition.identity.entraObjectId
    );

    await assertNotPendingReconciliation(trx, {
      tenantId: input.tenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      existingLink: linkRow,
    });

    const snapshotFreshness: EntraSnapshotFreshnessGuard | undefined =
      input.snapshotId !== undefined ||
      input.snapshotRevision !== undefined ||
      input.snapshotCollectedAt !== undefined ||
      input.snapshotComplete !== undefined ||
      input.maxSnapshotAgeMs !== undefined
        ? {
            snapshotId: input.snapshotId,
            snapshotRevision: input.snapshotRevision,
            snapshotCollectedAt: input.snapshotCollectedAt,
            snapshotComplete: input.snapshotComplete,
            maxSnapshotAgeMs: input.maxSnapshotAgeMs,
            nowMs: input.nowMs,
          }
        : undefined;

    if (!linkRow?.link_id) {
      if (input.expectedSiblingMappings !== undefined && transition.priorOwner) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link for departing identity ${transition.identity.entraObjectId} no longer exists.`,
          {
            clientId,
            entraObjectId: transition.identity.entraObjectId,
          }
        );
      }
      assertSnapshotFreshness({
        existingMetadata: null,
        freshness: snapshotFreshness,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
      });
      if (!(protectSharedMailboxes && transition.user.mailboxKind === 'shared')) {
        await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
          tenantId: input.tenantId,
          managedTenantId: resolvedManagedTenantId,
          entraTenantId: transition.identity.entraTenantId,
          entraObjectId: transition.identity.entraObjectId,
          triggerKind: 'departure',
          clientIds: [clientId],
          candidateEmails: collectNormalizedIdentityEmails({
            email: transition.user.email,
            userPrincipalName: transition.user.userPrincipalName,
          }),
          linkId: null,
          sourceClientId: clientId,
          sourceContactNameId: null,
          entraDisplayName: transition.user.displayName,
          entraEmail: transition.user.email,
          entraUserPrincipalName: transition.user.userPrincipalName,
          snapshotId: input.snapshotId ?? null,
          snapshotRevision: input.snapshotRevision ?? null,
          syncRunId: input.syncRunId ?? null,
          reason: statusReason,
        });
      }
      return { action: 'noop' as const, deactivated: false };
    }

    const actualClientId = linkRow.client_id ? String(linkRow.client_id) : null;
    const actualContactNameId = linkRow.contact_name_id ? String(linkRow.contact_name_id) : null;
    const actualLinkId = String(linkRow.link_id);

    if (
      actualClientId !== clientId ||
      (transition.priorOwner?.contactNameId &&
        actualContactNameId !== transition.priorOwner.contactNameId) ||
      (transition.priorOwner?.linkId && actualLinkId !== transition.priorOwner.linkId)
    ) {
      throw new EntraContactLinkGuardError(
        'PRIOR_OWNER_MISMATCH',
        `Canonical Entra link for ${transition.identity.entraObjectId} does not match expected prior owner in client ${clientId}.`,
        {
          expectedClientId: clientId,
          expectedContactNameId: transition.priorOwner?.contactNameId ?? null,
          expectedLinkId: transition.priorOwner?.linkId ?? null,
          actualClientId,
          actualContactNameId,
          actualLinkId,
        }
      );
    }

    assertSnapshotFreshness({
      existingMetadata: linkRow.metadata,
      freshness: snapshotFreshness,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
    });

    const linkId = actualLinkId;
    const contactNameId = actualContactNameId!;

    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first([
        'contact_name_id',
        'is_inactive',
        'contact_kind',
        'entra_sync_status_reason',
        'email',
        'entra_user_principal_name',
      ]);

    if (!contactRow?.contact_name_id) {
      return { action: 'noop' as const, deactivated: false };
    }

    if (protectSharedMailboxes && contactRow.contact_kind === 'shared_mailbox') {
      return {
        action: 'protected_shared_mailbox' as const,
        deactivated: false,
        linkId,
        contactNameId,
      };
    }

    if (
      Boolean(contactRow.is_inactive) &&
      String(contactRow.entra_sync_status_reason ?? '') === statusReason &&
      !Boolean(linkRow.is_active)
    ) {
      await clearExcludedContactRetainedDiscrepanciesWithDb(trx, {
        tenantId: input.tenantId,
        clientId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        clearedReason: statusReason,
        snapshotId: input.snapshotId,
        snapshotRevision: input.snapshotRevision,
      });
      await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
        tenantId: input.tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: transition.identity.entraTenantId,
        entraObjectId: transition.identity.entraObjectId,
        triggerKind: 'departure',
        clientIds: [clientId],
        candidateEmails: collectNormalizedIdentityEmails({
          email: transition.user.email,
          userPrincipalName: transition.user.userPrincipalName,
          contactEmails: [
            contactRow.email ? String(contactRow.email) : null,
            contactRow.entra_user_principal_name
              ? String(contactRow.entra_user_principal_name)
              : null,
          ],
        }),
        linkId,
        sourceClientId: clientId,
        sourceContactNameId: contactNameId,
        entraDisplayName: transition.user.displayName,
        entraEmail: transition.user.email,
        entraUserPrincipalName: transition.user.userPrincipalName,
        snapshotId: input.snapshotId ?? null,
        snapshotRevision: input.snapshotRevision ?? null,
        syncRunId: input.syncRunId ?? null,
        reason: statusReason,
      });
      return {
        action: 'already_inactive' as const,
        deactivated: false,
        linkId,
        contactNameId,
      };
    }

    const now = trx.fn.now();
    const nextLinkMetadata = snapshotFreshness
      ? mergeSnapshotWatermarkIntoLinkMetadata(linkRow.metadata, snapshotFreshness)
      : null;

    await trackContactUpdates(trx, input.tenantId, [contactNameId], ['is_inactive'], () =>
      db
        .table('contacts')
        .where({
          contact_name_id: contactNameId,
          client_id: clientId,
        })
        .update({
          is_inactive: true,
          entra_account_enabled: false,
          entra_sync_status: 'inactive',
          entra_sync_status_reason: statusReason,
          last_entra_sync_at: now,
          updated_at: now,
        })
    );

    await db
      .table('entra_contact_links')
      .where({
        link_id: linkId,
        client_id: clientId,
      })
      .update({
        is_active: false,
        link_status: 'inactive',
        last_synced_at: now,
        ...(nextLinkMetadata
          ? { metadata: trx.raw('?::jsonb', [JSON.stringify(nextLinkMetadata)]) }
          : {}),
        updated_at: now,
      });

    await clearExcludedContactRetainedDiscrepanciesWithDb(trx, {
      tenantId: input.tenantId,
      clientId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      clearedReason: statusReason,
      snapshotId: input.snapshotId,
      snapshotRevision: input.snapshotRevision,
    });

    const transitionId = randomUUID();
    await recordEntraContactLinkTransition(trx, {
      transitionId,
      tenantId: input.tenantId,
      linkId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      transitionKind: 'departure',
      reason: statusReason,
      fromClientId: clientId,
      fromContactNameId: contactNameId,
      fromMappingId: transition.targetMappingId,
      toClientId: null,
      toContactNameId: null,
      toMappingId: null,
      sourceDeactivated: true,
      discrepancySurfaced: false,
      snapshotId: input.snapshotId,
      snapshotRevision: input.snapshotRevision,
      syncRunId: input.syncRunId,
      metadata: {
        departureReason: transition.departureReason,
        ...(input.snapshotCollectedAt ? { snapshotCollectedAt: input.snapshotCollectedAt } : {}),
      },
    });

    const effectRegistry = input.effectRegistry ?? defaultEntraTransitionEffectRegistry;
    const effectPlanContext = {
      tenantId: input.tenantId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      transitionKind: 'departure' as const,
      transitionId,
      linkId,
      sourceClientId: clientId,
      sourceContactNameId: contactNameId,
      sourceMappingId: transition.targetMappingId,
      destinationClientId: null,
      destinationContactNameId: null,
      destinationMappingId: null,
      sourceDeactivated: true,
      reason: statusReason,
      snapshotId: input.snapshotId ?? null,
      snapshotRevision: input.snapshotRevision ?? null,
      syncRunId: input.syncRunId ?? null,
      metadata: {
        user: buildPortalTransitionUserSnapshot(transition.user),
        departureReason: transition.departureReason,
      },
    };
    const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
    const persistedEffects = await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: effectPlanContext,
      plannedEffects,
    });

    await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
      tenantId: input.tenantId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
      triggerKind: 'departure',
      clientIds: [clientId],
      candidateEmails: collectNormalizedIdentityEmails({
        email: transition.user.email,
        userPrincipalName: transition.user.userPrincipalName,
        contactEmails: [
          contactRow.email ? String(contactRow.email) : null,
          contactRow.entra_user_principal_name
            ? String(contactRow.entra_user_principal_name)
            : null,
        ],
      }),
      transitionId,
      linkId,
      sourceClientId: clientId,
      sourceContactNameId: contactNameId,
      entraDisplayName: transition.user.displayName,
      entraEmail: transition.user.email,
      entraUserPrincipalName: transition.user.userPrincipalName,
      snapshotId: input.snapshotId ?? null,
      snapshotRevision: input.snapshotRevision ?? null,
      syncRunId: input.syncRunId ?? null,
      reason: statusReason,
    });

    return {
      action: 'deactivated' as const,
      deactivated: true,
      linkId,
      contactNameId,
      transitionId,
      pendingEffectIds: persistedEffects.insertedEffectIds,
    };
  });
}

export async function applyEntraContactDeparture(
  input: ApplyEntraContactDepartureInput
): Promise<ApplyEntraContactDepartureResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return applyEntraContactDepartureWithDb(knex, input);
  });
}

// ============================================================================
// F028: Return Reconciliation
// ============================================================================

export interface ApplyEntraContactReturnInput {
  tenantId: string;
  managedTenantId?: string | null;
  clientId: string;
  mappingId?: string | null;
  expectedMappingRevision?: number;
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  priorLink: EntraPriorCanonicalLink;
  user: EntraSyncUser;
  fieldSyncConfig?: Record<string, unknown>;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  snapshotCollectedAt?: string | null;
  snapshotComplete?: boolean;
  maxSnapshotAgeMs?: number | null;
  nowMs?: number;
  syncRunId?: string | null;
  effectRegistry?: EntraTransitionEffectRegistry;
}

export interface ApplyEntraContactReturnResult {
  action: 'returned';
  linkId: string;
  linkStatus: 'active' | 'pending_reconciliation';
  contactNameId: string;
  reactivated: boolean;
  preservedManualInactivity: boolean;
  fieldsUpdated: boolean;
  transitionId: string;
  pendingEffectIds: string[];
}

/**
 * Reconciles a same-client return transition (re-binding an inactive canonical
 * link to its verified local contact) in one database transaction (F028).
 *
 * Restores ONLY sync-managed contact state (`is_inactive: false` ONLY when
 * previously deactivated by Entra sync — never reactivates manually deactivated
 * contacts), syncs configured fields while preserving manual fields, restores
 * NO revoked privileges, clears open retained-exclusion discrepancies, and
 * records a `return` row in `entra_contact_link_transitions`.
 */
export async function applyEntraContactReturnWithDb(
  knex: Knex,
  input: ApplyEntraContactReturnInput
): Promise<ApplyEntraContactReturnResult> {
  const clientId = input.clientId.trim();
  if (!clientId) {
    throw new EntraContactLinkGuardError(
      'MISSING_CLIENT_ID',
      'A valid clientId is required to reconcile an Entra contact return.'
    );
  }

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, input.tenantId);

    // Strict total lock order Steps 1 & 2: lock entra_managed_tenants (FOR SHARE) and
    // active confirmed entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE)
    // BEFORE the per-identity advisory lock and entra_contact_links (FOR UPDATE).
    const { managedTenantId: resolvedManagedTenantId, activeMappings } =
      await lockAndValidateManagedDirectoryMappings(trx, {
        tenantId: input.tenantId,
        managedTenantId: input.managedTenantId,
        entraTenantId: input.user.entraTenantId,
        expectedSiblingMappings: input.expectedSiblingMappings,
      });

    const mappingIdInput = typeof input.mappingId === 'string' ? input.mappingId.trim() : '';
    const mappingRow = activeMappings.find(
      (row) => row.clientId === clientId && (!mappingIdInput || row.mappingId === mappingIdInput)
    );

    if (!mappingRow) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        `No active confirmed Entra mapping exists for client ${clientId}.`,
        { clientId, mappingId: mappingIdInput || null }
      );
    }

    const actualRevision = mappingRow.revision;
    if (
      input.expectedMappingRevision !== undefined &&
      (!Number.isInteger(actualRevision) || actualRevision !== input.expectedMappingRevision)
    ) {
      throw new EntraContactLinkGuardError(
        'STALE_MAPPING_REVISION',
        `Entra mapping revision ${actualRevision} does not match expected revision ${input.expectedMappingRevision}.`,
        {
          clientId,
          mappingId: mappingRow.mappingId,
          expectedMappingRevision: input.expectedMappingRevision,
          actualMappingRevision: actualRevision,
        }
      );
    }

    // Strict total lock order Step 3: per-identity transaction-scoped advisory lock
    // (delegates to canonical lockEntraIdentityAdvisoryInTrx shared with S14).
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: input.tenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
    });

    // Strict total lock order Step 4: lock canonical entra_contact_links row (FOR UPDATE).
    const existingLink = await selectCanonicalEntraLinkForUpdate(
      trx,
      input.tenantId,
      input.user.entraTenantId,
      input.user.entraObjectId
    );

    await assertNotPendingReconciliation(trx, {
      tenantId: input.tenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
      existingLink,
    });

    if (!existingLink?.link_id) {
      throw new EntraContactLinkGuardError(
        'PRIOR_OWNER_MISMATCH',
        `No prior Entra contact link found for ${input.user.entraObjectId} in client ${clientId}.`,
        { clientId, entraObjectId: input.user.entraObjectId }
      );
    }

    const actualClientId = existingLink.client_id ? String(existingLink.client_id) : null;
    if (actualClientId !== null && actualClientId !== clientId) {
      throw new EntraContactLinkGuardError(
        'FOREIGN_OWNER',
        `Entra identity ${input.user.entraObjectId} belongs to client ${actualClientId}, not ${clientId}.`,
        { clientId, actualClientId }
      );
    }

    const actualContactNameId = String(existingLink.contact_name_id);
    const actualLinkId = String(existingLink.link_id);
    if (
      actualClientId !== clientId ||
      actualContactNameId !== input.priorLink.contactNameId ||
      (input.priorLink.linkId && actualLinkId !== input.priorLink.linkId) ||
      Boolean(existingLink.is_active)
    ) {
      throw new EntraContactLinkGuardError(
        'PRIOR_OWNER_MISMATCH',
        `Prior Entra contact link for ${input.user.entraObjectId} does not match expected inactive link (${clientId}, ${input.priorLink.contactNameId}).`,
        {
          clientId,
          expectedContactNameId: input.priorLink.contactNameId,
          expectedLinkId: input.priorLink.linkId,
          actualClientId,
          actualContactNameId,
          actualLinkId,
          actualIsActive: Boolean(existingLink.is_active),
        }
      );
    }

    const snapshotFreshness: EntraSnapshotFreshnessGuard | undefined =
      input.snapshotId !== undefined ||
      input.snapshotRevision !== undefined ||
      input.snapshotCollectedAt !== undefined ||
      input.snapshotComplete !== undefined ||
      input.maxSnapshotAgeMs !== undefined
        ? {
            snapshotId: input.snapshotId,
            snapshotRevision: input.snapshotRevision,
            snapshotCollectedAt: input.snapshotCollectedAt,
            snapshotComplete: input.snapshotComplete,
            maxSnapshotAgeMs: input.maxSnapshotAgeMs,
            nowMs: input.nowMs,
          }
        : undefined;

    assertSnapshotFreshness({
      existingMetadata: existingLink.metadata,
      freshness: snapshotFreshness,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
    });

    const resolvedMappingId = mappingRow.mappingId;
    const linkId = actualLinkId;
    const contactNameId = actualContactNameId;

    // 3. Load verified local contact in clientId.
    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first([
        'contact_name_id',
        'client_id',
        'is_inactive',
        'entra_sync_status_reason',
        'contact_kind',
        'email',
        'entra_user_principal_name',
      ]);

    if (!contactRow?.contact_name_id) {
      throw new EntraContactLinkGuardError(
        'CONTACT_CLIENT_MISMATCH',
        `Contact ${contactNameId} does not belong to client ${clientId}.`,
        { clientId, contactNameId }
      );
    }

    // Check ux_entra_contact_links_active_contact before reactivating the link.
    const conflictingActiveLink = await db
      .table('entra_contact_links')
      .where({
        contact_name_id: contactNameId,
        is_active: true,
      })
      .first(['link_id', 'entra_tenant_id', 'entra_object_id']);

    if (
      conflictingActiveLink &&
      String(conflictingActiveLink.link_id) !== linkId &&
      (normalizeEntraId(String(conflictingActiveLink.entra_tenant_id ?? '')) !==
        normalizeEntraId(input.user.entraTenantId) ||
        normalizeEntraId(String(conflictingActiveLink.entra_object_id ?? '')) !==
          normalizeEntraId(input.user.entraObjectId))
    ) {
      throw new EntraContactLinkGuardError(
        'FOREIGN_OWNER',
        `Contact ${contactNameId} is already actively linked to another Entra identity.`,
        { clientId, contactNameId, conflictingLinkId: String(conflictingActiveLink.link_id) }
      );
    }

    const previousReason = contactRow.entra_sync_status_reason
      ? String(contactRow.entra_sync_status_reason)
      : null;
    const isInactive = Boolean(contactRow.is_inactive);
    const contactKind = contactRow.contact_kind ? String(contactRow.contact_kind) : null;
    const canReactivate = canReactivateEntraContactOnSync(
      {
        isInactive,
        entraSyncStatusReason: previousReason,
        contactKind,
      },
      input.user
    );
    const preservedManualInactivity = isInactive && !canReactivate;

    const now = trx.fn.now();
    const nowIso = new Date().toISOString();
    const transitionId = randomUUID();
    const effectRegistry = input.effectRegistry ?? defaultEntraTransitionEffectRegistry;
    const effectPlanContext = {
      tenantId: input.tenantId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
      transitionKind: 'return' as const,
      transitionId,
      linkId,
      sourceClientId: clientId,
      sourceContactNameId: contactNameId,
      sourceMappingId: resolvedMappingId,
      destinationClientId: clientId,
      destinationContactNameId: contactNameId,
      destinationMappingId: resolvedMappingId,
      sourceDeactivated: false,
      reason: previousReason ? `returned_from_${previousReason}` : 'returned',
      snapshotId: input.snapshotId ?? null,
      snapshotRevision: input.snapshotRevision ?? null,
      syncRunId: input.syncRunId ?? null,
    };
    const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
    const hasPendingEffects = plannedEffects.length > 0;
    const finalLinkStatus: 'active' | 'pending_reconciliation' = hasPendingEffects
      ? ENTRA_PENDING_RECONCILIATION_LINK_STATUS
      : 'active';
    const nextLinkMetadata = mergeSnapshotWatermarkIntoLinkMetadata(
      existingLink.metadata,
      snapshotFreshness,
      hasPendingEffects
        ? {
            pendingReconciliationTransitionId: transitionId,
            ...(resolvedMappingId ? { pendingReconciliationMappingId: resolvedMappingId } : {}),
          }
        : {
            pendingReconciliationTransitionId: undefined,
            pendingReconciliationMappingId: undefined,
          }
    );

    // 4. Re-bind canonical link on the verified local contact (pending if any cross-boundary effects).
    await db
      .table('entra_contact_links')
      .where({
        link_id: linkId,
        client_id: clientId,
        contact_name_id: contactNameId,
      })
      .update({
        is_active: !hasPendingEffects,
        link_status: finalLinkStatus,
        last_seen_at: nowIso,
        last_synced_at: nowIso,
        metadata: trx.raw('?::jsonb', [JSON.stringify(nextLinkMetadata)]),
        updated_at: nowIso,
      });

    // 5. Restore only sync-managed state and apply configured field sync.
    const syncedFieldPatch = buildContactFieldSyncPatch(input.user, input.fieldSyncConfig || {});
    const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<string, unknown> & {
      phone_numbers?: unknown;
    };

    let fieldsUpdated = false;
    await trackContactUpdates(
      trx,
      input.tenantId,
      [contactNameId],
      entraContactEventKeys(input.user, input.fieldSyncConfig),
      async () => {
        fieldsUpdated = await detectContactFieldChangesInConn(
          trx,
          input.tenantId,
          clientId,
          contactNameId,
          directContactPatch,
          phone_numbers as ContactPhoneNumberInput[] | undefined
        );

        if (phone_numbers !== undefined) {
          await ContactModel.updateContact(
            contactNameId,
            {
              phone_numbers: phone_numbers as ReturnType<typeof buildEntraContactPhoneNumbers>,
            },
            input.tenantId,
            trx
          );
        }

        const statusPatch = canReactivate
          ? {
              is_inactive: false,
              entra_sync_status: 'active',
              entra_sync_status_reason: null,
            }
          : !isInactive
            ? {
                entra_sync_status: 'active',
                entra_sync_status_reason: null,
              }
            : {};

        await db
          .table('contacts')
          .where({
            contact_name_id: contactNameId,
            client_id: clientId,
          })
          .update({
            ...(input.user.mailboxKind === 'shared' && (!isInactive || canReactivate)
              ? { contact_kind: 'shared_mailbox' }
              : {}),
            entra_object_id: input.user.entraObjectId,
            entra_sync_source: 'entra_sync',
            last_entra_sync_at: now,
            entra_user_principal_name: input.user.userPrincipalName,
            entra_account_enabled: input.user.accountEnabled,
            ...statusPatch,
            ...directContactPatch,
            updated_at: now,
          });
      }
    );

    // 6. Clear any open retained-exclusion discrepancy for this identity/client.
    await clearExcludedContactRetainedDiscrepanciesWithDb(trx, {
      tenantId: input.tenantId,
      clientId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
      clearedReason: 'returned',
      snapshotId: input.snapshotId,
      snapshotRevision: input.snapshotRevision,
    });

    // 7. Insert return transition history row and any planned cross-boundary effects atomically.
    await recordEntraContactLinkTransition(trx, {
      transitionId,
      tenantId: input.tenantId,
      linkId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
      transitionKind: 'return',
      reason: previousReason ? `returned_from_${previousReason}` : 'returned',
      fromClientId: clientId,
      fromContactNameId: contactNameId,
      fromMappingId: resolvedMappingId,
      toClientId: clientId,
      toContactNameId: contactNameId,
      toMappingId: resolvedMappingId,
      sourceDeactivated: false,
      discrepancySurfaced: false,
      snapshotId: input.snapshotId,
      snapshotRevision: input.snapshotRevision,
      syncRunId: input.syncRunId,
      metadata: {
        reactivatedContact: canReactivate,
        preservedManualInactivity,
        previousSyncStatusReason: previousReason,
        fieldsUpdated,
        pendingReconciliation: hasPendingEffects,
        ...(input.snapshotCollectedAt ? { snapshotCollectedAt: input.snapshotCollectedAt } : {}),
      },
    });

    const persistedEffects = await persistPlannedEntraTransitionEffectsInTrx(trx, {
      context: effectPlanContext,
      plannedEffects,
    });

    // S12 (F038): Surface suspect legacy co-managed seats (`contact_id IS NULL`)
    // on the returning client or a sibling client in the same managed directory
    // without auto-granting, restoring revoked seats, or backfilling `contact_id`.
    const returnReviewClientIds = Array.from(
      new Set([clientId, ...activeMappings.map((mapping) => mapping.clientId)])
    );
    await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
      tenantId: input.tenantId,
      managedTenantId: resolvedManagedTenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
      triggerKind: 'return',
      clientIds: returnReviewClientIds,
      candidateEmails: collectNormalizedIdentityEmails({
        email: input.user.email,
        userPrincipalName: input.user.userPrincipalName,
        contactEmails: [
          contactRow.email ? String(contactRow.email) : null,
          contactRow.entra_user_principal_name
            ? String(contactRow.entra_user_principal_name)
            : null,
        ],
      }),
      transitionId,
      linkId,
      sourceClientId: clientId,
      sourceContactNameId: contactNameId,
      destinationClientId: clientId,
      destinationContactNameId: contactNameId,
      entraDisplayName: input.user.displayName,
      entraEmail: input.user.email,
      entraUserPrincipalName: input.user.userPrincipalName,
      snapshotId: input.snapshotId ?? null,
      snapshotRevision: input.snapshotRevision ?? null,
      syncRunId: input.syncRunId ?? null,
      reason: previousReason ? `returned_from_${previousReason}` : 'returned',
    });

    return {
      action: 'returned' as const,
      linkId,
      linkStatus: finalLinkStatus,
      contactNameId,
      reactivated: canReactivate,
      preservedManualInactivity,
      fieldsUpdated,
      transitionId,
      pendingEffectIds: persistedEffects.insertedEffectIds,
    };
  });
}

export async function applyEntraContactReturn(
  input: ApplyEntraContactReturnInput
): Promise<ApplyEntraContactReturnResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return applyEntraContactReturnWithDb(knex, input);
  });
}

/**
 * Strictly read-only preview of a return transition for `dryRun: true`.
 */
export async function previewEntraContactReturnWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    clientId: string;
    priorLink: EntraPriorCanonicalLink;
    user: EntraSyncUser;
    fieldSyncConfig?: Record<string, unknown>;
  }
): Promise<{ willReactivate: boolean; fieldsWouldChange: boolean }> {
  const db = tenantDb(knex, params.tenantId);
  const contactRow = await db
    .table('contacts')
    .where({
      contact_name_id: params.priorLink.contactNameId,
      client_id: params.clientId,
    })
    .first(['is_inactive', 'entra_sync_status_reason', 'contact_kind']);

  const willReactivate = canReactivateEntraContactOnSync(
    {
      isInactive: Boolean(contactRow?.is_inactive),
      entraSyncStatusReason: contactRow?.entra_sync_status_reason
        ? String(contactRow.entra_sync_status_reason)
        : null,
      contactKind: contactRow?.contact_kind ? String(contactRow.contact_kind) : null,
    },
    params.user
  );

  const syncedFieldPatch = buildContactFieldSyncPatch(params.user, params.fieldSyncConfig || {});
  const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<string, unknown> & {
    phone_numbers?: unknown;
  };
  const fieldsWouldChange = await detectContactFieldChangesInConn(
    knex,
    params.tenantId,
    params.clientId,
    params.priorLink.contactNameId,
    directContactPatch,
    phone_numbers as ContactPhoneNumberInput[] | undefined
  );

  return { willReactivate, fieldsWouldChange };
}

export async function previewEntraContactReturn(params: {
  tenantId: string;
  clientId: string;
  priorLink: EntraPriorCanonicalLink;
  user: EntraSyncUser;
  fieldSyncConfig?: Record<string, unknown>;
}): Promise<{ willReactivate: boolean; fieldsWouldChange: boolean }> {
  return runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return previewEntraContactReturnWithDb(knex, params);
  });
}

// ============================================================================
// Directory-scope Transfer & Discrepancy Coordinator
// ============================================================================

export interface DirectoryClientTransferContribution {
  created: number;
  linked: number;
  updated: number;
  ambiguous: number;
  inactivated: number;
  failed: number;
  userIssues: EntraSyncUserIssue[];
}

export interface ReconcilePlannedDirectoryTransfersResult {
  applied: number;
  ambiguous: number;
  failed: number;
  outcomes: Array<{
    transition: EntraSyncTransferTransition;
    result?: ExecuteEntraContactTransferResult;
    error?: string;
  }>;
  contributionsByClientId: Record<string, DirectoryClientTransferContribution>;
}

function getOrCreateContribution(
  map: Record<string, DirectoryClientTransferContribution>,
  clientId: string
): DirectoryClientTransferContribution {
  if (!map[clientId]) {
    map[clientId] = {
      created: 0,
      linked: 0,
      updated: 0,
      ambiguous: 0,
      inactivated: 0,
      failed: 0,
      userIssues: [],
    };
  }
  return map[clientId];
}

function extractPlannedMappingPortalPolicy(
  mapping: EntraSyncPlannedMapping | undefined
): ResolvedMappingClientPortalPolicy | null {
  if (!mapping) {
    return null;
  }
  const mode = mapping.clientPortalEntraProvisioningMode ?? 'disabled';
  return resolveMappingClientPortalPolicy(
    {
      provisioningModeOverride: mapping.clientPortalEntraProvisioningModeOverride ?? mode,
      entitlementGroupId: mapping.clientPortalEntitlementGroupId ?? null,
      entitlementMembershipMode: mapping.clientPortalEntitlementMembershipMode ?? 'transitive',
      defaultRoleNameOverride:
        mapping.clientPortalDefaultRoleNameOverride ?? mapping.clientPortalDefaultRoleName ?? null,
      workflowTarget: mapping.clientPortalWorkflowTarget ?? null,
      workflowConfig: mapping.clientPortalWorkflowConfig ?? null,
    },
    {
      defaultProvisioningMode: mode,
      defaultRoleName: mapping.clientPortalDefaultRoleName ?? 'User',
    }
  );
}

async function resolveUserPortalEntitlementForPlan(params: {
  plan: EntraDirectorySyncPlan;
  policy: ResolvedMappingClientPortalPolicy | null;
  user: EntraSyncUser;
  resolvePortalEntitlementMembership?: (
    groupId: string,
    entraObjectId: string,
    membershipMode: 'direct' | 'transitive'
  ) => Promise<boolean | null>;
}): Promise<EntraSyncUser> {
  const { plan, policy, user, resolvePortalEntitlementMembership } = params;
  if (!policy || policy.provisioningMode === 'disabled') {
    return user;
  }

  const groupId = policy.entitlementGroupId;
  const membershipMode = policy.entitlementMembershipMode;
  if (!groupId) {
    return {
      ...user,
      clientPortalEntitlement: {
        groupId: null,
        membershipMode,
        isMember: null,
      },
    };
  }

  const normalizedGroupId = normalizeEntraId(groupId);
  const existingUserGroup = normalizeEntraId(user.clientPortalEntitlement?.groupId ?? null);
  if (
    normalizedGroupId &&
    existingUserGroup === normalizedGroupId &&
    user.clientPortalEntitlement?.membershipMode === membershipMode &&
    typeof user.clientPortalEntitlement?.isMember === 'boolean'
  ) {
    return user;
  }

  let isMember: boolean | null = null;
  const snapshotMemberships = plan.snapshot?.groupMemberships ?? {};
  let snapshotFact = normalizedGroupId ? snapshotMemberships[normalizedGroupId] : undefined;
  if (!snapshotFact && normalizedGroupId) {
    for (const [rawKey, fact] of Object.entries(snapshotMemberships)) {
      if (normalizeEntraId(rawKey) === normalizedGroupId) {
        snapshotFact = fact;
        break;
      }
    }
  }

  const snapshotFactMode =
    snapshotFact?.status === 'known'
      ? ((snapshotFact as { membershipMode?: 'direct' | 'transitive' }).membershipMode ??
          plan.snapshot?.membershipMode ??
          'transitive')
      : undefined;

  if (snapshotFact?.status === 'known' && snapshotFactMode === membershipMode) {
    const userKey = normalizeEntraId(user.entraObjectId);
    isMember =
      userKey !== null &&
      snapshotFact.memberObjectIds.some((memberId) => normalizeEntraId(memberId) === userKey);
  } else if (resolvePortalEntitlementMembership) {
    isMember = await resolvePortalEntitlementMembership(
      groupId,
      user.entraObjectId,
      membershipMode
    );
  }

  return {
    ...user,
    clientPortalEntitlement: {
      groupId,
      membershipMode,
      isMember,
    },
  };
}

/**
 * Executes planned cross-client transfer transitions at directory scope before
 * per-client slice execution so destination slices do not collide with
 * `FOREIGN_OWNER` and source slices do not operate on released links.
 *
 * Strictly a zero-write no-op when `dryRun: true`.
 */
export async function reconcilePlannedDirectoryTransfersWithDb(
  knex: Knex,
  plan: EntraDirectorySyncPlan,
  options?: {
    dryRun?: boolean;
    targetClientId?: string | null;
    fieldSyncConfig?: Record<string, unknown>;
    syncRunId?: string | null;
    mappingRevisionByClientId?: Readonly<Record<string, number>>;
    expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
    maxSnapshotAgeMs?: number | null;
    nowMs?: number;
    effectRegistry?: EntraTransitionEffectRegistry;
    throwOnStaleTransitionError?: boolean;
    resolvePortalEntitlementMembership?: (
      groupId: string,
      entraObjectId: string,
      membershipMode: 'direct' | 'transitive'
    ) => Promise<boolean | null>;
  }
): Promise<ReconcilePlannedDirectoryTransfersResult> {
  const contributionsByClientId: Record<string, DirectoryClientTransferContribution> = {};
  if (options?.dryRun) {
    return { applied: 0, ambiguous: 0, failed: 0, outcomes: [], contributionsByClientId };
  }

  const targetClientId =
    typeof options?.targetClientId === 'string' && options.targetClientId.trim().length > 0
      ? options.targetClientId.trim()
      : null;

  const transfersToRun = targetClientId
    ? plan.transferTransitions.filter(
        (t) => t.toClientId === targetClientId || t.fromClientId === targetClientId
      )
    : plan.transferTransitions;

  const expectedSiblingMappings: readonly EntraExpectedSiblingMapping[] | undefined =
    options?.expectedSiblingMappings ??
    plan.expectedSiblingMappings?.map((mapping) => ({
      ...mapping,
      revision: options?.mappingRevisionByClientId?.[mapping.clientId] ?? mapping.revision,
    }));

  const mappingById = new Map<string, EntraSyncPlannedMapping>();
  const mappingByClientId = new Map<string, EntraSyncPlannedMapping>();
  for (const mapping of plan.mappings ?? []) {
    mappingById.set(mapping.mappingId, mapping);
    mappingByClientId.set(mapping.clientId, mapping);
  }

  let applied = 0;
  let ambiguous = 0;
  let failed = 0;
  const outcomes: ReconcilePlannedDirectoryTransfersResult['outcomes'] = [];

  for (const transition of transfersToRun) {
    const destContrib = getOrCreateContribution(contributionsByClientId, transition.toClientId);
    const sourceContrib = getOrCreateContribution(contributionsByClientId, transition.fromClientId);
    const expectedToRevision =
      options?.mappingRevisionByClientId?.[transition.toClientId] ?? transition.toMappingRevision;
    const expectedFromRevision =
      options?.mappingRevisionByClientId?.[transition.fromClientId] ??
      transition.fromMappingRevision;

    const sourceMapping =
      (transition.fromMappingId ? mappingById.get(transition.fromMappingId) : undefined) ??
      mappingByClientId.get(transition.fromClientId);
    const destMapping =
      mappingById.get(transition.toMappingId) ?? mappingByClientId.get(transition.toClientId);
    const sourcePortalPolicy = extractPlannedMappingPortalPolicy(sourceMapping);
    const destinationPortalPolicy = extractPlannedMappingPortalPolicy(destMapping);

    try {
      const userWithDestinationEntitlement = await resolveUserPortalEntitlementForPlan({
        plan,
        policy: destinationPortalPolicy,
        user: transition.user,
        resolvePortalEntitlementMembership: options?.resolvePortalEntitlementMembership,
      });

      const result = await executeEntraContactTransferWithDb(knex, {
        tenantId: plan.tenantId,
        managedTenantId: plan.managedTenantId,
        fromClientId: transition.fromClientId,
        fromContactNameId: transition.fromContactNameId,
        fromLinkId: transition.fromLinkId,
        fromMappingId: transition.fromMappingId,
        expectedFromMappingRevision: expectedFromRevision,
        deactivateSourceContact: transition.deactivateSourceContact,
        requireActiveSourceLink: transition.priorOwner.isActive,
        expectedPriorLinkStatus: transition.priorOwner.linkStatus,
        toClientId: transition.toClientId,
        toMappingId: transition.toMappingId,
        expectedToMappingRevision: expectedToRevision,
        expectedSiblingMappings,
        user: userWithDestinationEntitlement,
        fieldSyncConfig: options?.fieldSyncConfig,
        snapshotId: plan.snapshotId,
        snapshotRevision: plan.snapshotRevision,
        snapshotCollectedAt: plan.snapshotCollectedAt,
        snapshotComplete: plan.snapshotComplete,
        maxSnapshotAgeMs: options?.maxSnapshotAgeMs,
        nowMs: options?.nowMs,
        syncRunId: options?.syncRunId ?? null,
        effectRegistry: options?.effectRegistry,
        sourcePortalPolicy,
        destinationPortalPolicy,
      });

      outcomes.push({ transition, result });

      if (result.action === 'ambiguous') {
        ambiguous += 1;
        destContrib.ambiguous += 1;
      } else {
        applied += 1;
        if (result.destinationResolution === 'created') {
          destContrib.created += 1;
        } else {
          destContrib.linked += 1;
          if (result.fieldsUpdated || result.reactivatedDestinationContact) {
            destContrib.updated += 1;
          }
        }
        if (result.sourceDeactivated) {
          sourceContrib.inactivated += 1;
        }
      }
    } catch (error) {
      if (options?.throwOnStaleTransitionError && isEntraStaleTransitionError(error)) {
        throw error;
      }
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      outcomes.push({ transition, error: message });
      destContrib.failed += 1;
      destContrib.userIssues.push({
        severity: 'failure',
        stage: 'link',
        entraObjectId: transition.user.entraObjectId,
        userPrincipalName: transition.user.userPrincipalName,
        displayName: transition.user.displayName,
        contactNameId: null,
        message,
      });
    }
  }

  return {
    applied,
    ambiguous,
    failed,
    outcomes,
    contributionsByClientId,
  };
}

export async function reconcilePlannedDirectoryTransfers(
  plan: EntraDirectorySyncPlan,
  options?: {
    dryRun?: boolean;
    targetClientId?: string | null;
    fieldSyncConfig?: Record<string, unknown>;
    syncRunId?: string | null;
    mappingRevisionByClientId?: Readonly<Record<string, number>>;
    expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
    maxSnapshotAgeMs?: number | null;
    nowMs?: number;
    effectRegistry?: EntraTransitionEffectRegistry;
    throwOnStaleTransitionError?: boolean;
  }
): Promise<ReconcilePlannedDirectoryTransfersResult> {
  if (options?.dryRun) {
    return { applied: 0, ambiguous: 0, failed: 0, outcomes: [], contributionsByClientId: {} };
  }
  return runWithTenant(plan.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return reconcilePlannedDirectoryTransfersWithDb(knex, plan, options);
  });
}

/**
 * Clears open `excluded_contact_retained` discrepancy rows for identities whose
 * complete directory evaluation resolved to `same_owner` (so an identity that
 * was previously kept active under `deactivateExcludedContacts: false` clears
 * its review item when it matches its owning client again). Strictly a no-op
 * when `dryRun: true`.
 */
export async function clearResolvedExcludedDiscrepanciesForPlanWithDb(
  knex: Knex | Knex.Transaction,
  plan: EntraDirectorySyncPlan,
  options?: { dryRun?: boolean; targetClientId?: string | null }
): Promise<{ resolved: number; queueItemIds: string[] }> {
  if (options?.dryRun) {
    return { resolved: 0, queueItemIds: [] };
  }

  const targetClientId =
    typeof options?.targetClientId === 'string' && options.targetClientId.trim().length > 0
      ? options.targetClientId.trim()
      : null;

  const targetsByEntraTenantId = new Map<
    string,
    Array<{ clientId: string; entraObjectId: string }>
  >();

  for (const transition of plan.transitions) {
    if (transition.kind !== 'same_owner') {
      continue;
    }
    if (targetClientId && transition.targetClientId !== targetClientId) {
      continue;
    }
    const normalizedEntraTenantId = normalizeEntraId(transition.identity.entraTenantId);
    const scopedClientId =
      typeof transition.targetClientId === 'string' ? transition.targetClientId.trim() : '';
    const normalizedEntraObjectId = normalizeEntraId(transition.identity.entraObjectId);
    if (!normalizedEntraTenantId || !scopedClientId || !normalizedEntraObjectId) {
      continue;
    }
    const existing = targetsByEntraTenantId.get(normalizedEntraTenantId);
    if (existing) {
      existing.push({ clientId: scopedClientId, entraObjectId: normalizedEntraObjectId });
    } else {
      targetsByEntraTenantId.set(normalizedEntraTenantId, [
        { clientId: scopedClientId, entraObjectId: normalizedEntraObjectId },
      ]);
    }
  }

  if (targetsByEntraTenantId.size === 0) {
    return { resolved: 0, queueItemIds: [] };
  }

  const sortedEntraTenantIds = Array.from(targetsByEntraTenantId.keys()).sort(compareCanonical);

  return withTransaction(knex, async (trx) => {
    const resolvedIds: string[] = [];
    for (const entraTenantId of sortedEntraTenantIds) {
      const targets = targetsByEntraTenantId.get(entraTenantId)!;
      const cleared = await clearExcludedContactRetainedDiscrepanciesBatchWithDb(trx, {
        tenantId: plan.tenantId,
        entraTenantId,
        targets,
        clearedReason: 'matched_again',
        snapshotId: plan.snapshotId,
        snapshotRevision: plan.snapshotRevision,
      });
      resolvedIds.push(...cleared.queueItemIds);
    }

    return { resolved: resolvedIds.length, queueItemIds: resolvedIds };
  });
}
