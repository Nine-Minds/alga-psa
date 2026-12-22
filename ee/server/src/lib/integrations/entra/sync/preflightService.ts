import { randomUUID } from 'crypto';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb } from '@alga-psa/db';
import { getEntraProviderAdapter } from '../providers';
import { getActiveEntraPartnerConnection } from '../connectionRepository';
import type { EntraDirectorySnapshot } from '../snapshot/types';
import type { EntraUserFilterConfig } from './userFilterConfig';
import { excludeSharedMailboxEntraIdentities } from './disableHandler';
import {
  executeEntraSync,
  type EntraSyncPreviewBucket,
  type EntraSyncPreviewIdentity,
} from './syncEngine';
import {
  createEmptyEntraCoManagedSeatConsequenceSummary,
  type EntraCoManagedSeatConsequenceSummary,
} from './coManagedSeatTransitionEffect';
import {
  createEmptyEntraLegacyCoManagedSeatReviewSummary,
  type EntraLegacyCoManagedSeatReviewSummary,
} from './legacyCoManagedSeatReview';
import {
  loadManagedDirectorySyncContextWithDb,
  planDirectorySyncTransitions,
  selectClientSyncPlanSlice,
} from './syncPlanner';

/**
 * The preflight: collect one coherent directory snapshot across all active sibling
 * mappings, resolve directory ownership once via the shared sync planner, execute
 * the targeted client's slice with writes disabled, and write nothing but the audit
 * row saying a preview happened.
 *
 * It goes through the exact same planner and `executeEntraSync({ dryRun: true })`
 * as real sync runs so the preview cannot drift from the sync it previews.
 */

export const ENTRA_PREVIEW_BUCKETS: readonly EntraSyncPreviewBucket[] = [
  'create',
  'link',
  'needs_decision',
  'no_change',
  'mark_inactive',
] as const;

export interface EntraPreflightBucket {
  bucket: EntraSyncPreviewBucket;
  count: number;
  /** A readable slice, not the whole directory. */
  samples: EntraSyncPreviewIdentity[];
}

export interface EntraPreflightResult {
  runId: string;
  managedTenantId: string;
  clientId: string;
  checkedAt: string;
  totalIdentities: number;
  excludedByReason: Record<string, number>;
  unknownFieldCounts: { userType: number; assignedLicenseCount: number };
  warnings: string[];
  excludedContactsOutOfScope: number;
  counters: {
    created: number;
    linked: number;
    updated: number;
    ambiguous: number;
    inactivated: number;
  };
  buckets: EntraPreflightBucket[];
  coManagedSeatConsequences: EntraCoManagedSeatConsequenceSummary;
  legacyCoManagedSeatReviews?: EntraLegacyCoManagedSeatReviewSummary;
}

const DEFAULT_SAMPLE_LIMIT = 25;

function bucketize(
  preview: EntraSyncPreviewIdentity[],
  sampleLimit: number
): EntraPreflightBucket[] {
  return ENTRA_PREVIEW_BUCKETS.map((bucket) => {
    const matching = preview.filter((identity) => identity.bucket === bucket);
    return {
      bucket,
      count: matching.length,
      samples: matching.slice(0, sampleLimit),
    };
  });
}

async function recordPreflightRun(params: {
  tenantId: string;
  managedTenantId: string;
  clientId: string;
  userId?: string | null;
  totalIdentities: number;
  counters: EntraPreflightResult['counters'];
}): Promise<string> {
  const runId = randomUUID();

  await runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const now = knex.fn.now();

    await tenantDb(knex, params.tenantId).table('entra_sync_runs').insert({
      tenant: params.tenantId,
      run_id: runId,
      workflow_id: null,
      run_type: 'preflight',
      status: 'completed',
      is_dry_run: true,
      scope_managed_tenant_id: params.managedTenantId,
      scope_client_id: params.clientId,
      initiated_by: params.userId || null,
      started_at: now,
      completed_at: now,
      total_tenants: 1,
      processed_tenants: 1,
      succeeded_tenants: 1,
      failed_tenants: 0,
      summary: knex.raw('?::jsonb', [
        JSON.stringify({
          totalTenants: 1,
          processedTenants: 1,
          succeededTenants: 1,
          failedTenants: 0,
          totalIdentities: params.totalIdentities,
          ...params.counters,
        }),
      ]),
      created_at: now,
      updated_at: now,
    });
  });

  return runId;
}

export async function runEntraPreflight(params: {
  tenantId: string;
  managedTenantId?: string | null;
  clientId?: string | null;
  userId?: string | null;
  sampleLimit?: number;
  /**
   * Rules to preview instead of the stored ones, so "what would turning this
   * on do?" can be answered before saving it.
   */
  fieldSyncConfigOverride?: Record<string, unknown> | null;
  userFilterConfigOverride?: EntraUserFilterConfig | null;
  /** Optional pre-collected snapshot for deterministic testing/replays. */
  snapshotOverride?: EntraDirectorySnapshot | null;
}): Promise<EntraPreflightResult> {
  const context = await runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return loadManagedDirectorySyncContextWithDb(knex, {
      tenantId: params.tenantId,
      managedTenantId: params.managedTenantId,
      clientId: params.clientId,
      userFilterConfigOverride: params.userFilterConfigOverride ?? null,
    });
  });

  if (!context) {
    throw new Error('No confirmed mapping matches the requested preflight scope.');
  }

  let snapshot = params.snapshotOverride ?? null;
  if (!snapshot) {
    const connection = await getActiveEntraPartnerConnection(params.tenantId);
    if (!connection?.connection_type) {
      throw new Error('No active Entra connection exists for this tenant.');
    }

    const adapter = getEntraProviderAdapter(connection.connection_type);
    snapshot = await adapter.collectDirectorySnapshot({
      tenant: params.tenantId,
      managedTenantId: context.managedTenantId,
      entraTenantId: context.entraTenantId,
      siblingMappings: context.mappings.map((mapping) => ({
        mappingId: mapping.mappingId,
        clientId: mapping.clientId,
        partitionCriteria: mapping.resolverPartitionCriteria,
      })),
      includeGroupIds: context.effectiveFilterConfig.includeGroupIds,
      excludeGroupIds: context.effectiveFilterConfig.excludeGroupIds,
      includeGroupCatalog: false,
      includeSharedMailboxes: true,
    });
  }

  const plan = planDirectorySyncTransitions({
    tenantId: context.tenantId,
    managedTenantId: context.managedTenantId,
    entraTenantId: context.entraTenantId,
    snapshot,
    mappings: context.mappings,
    effectiveFilterConfig: context.effectiveFilterConfig,
    priorLinks: context.priorLinks,
    openConflictObjectIds: context.openConflictObjectIds,
  });

  const slice = selectClientSyncPlanSlice(plan, params.clientId);
  if (!slice) {
    throw new Error('No confirmed mapping matches the requested preflight scope.');
  }

  const fieldSyncConfig = params.fieldSyncConfigOverride ?? context.fieldSyncConfig;

  const disabledIdentities =
    !plan.sharedMailboxDetectionKnown && slice.disabledIdentities.length > 0
      ? await excludeSharedMailboxEntraIdentities(
          params.tenantId,
          slice.mapping.clientId,
          slice.disabledIdentities
        )
      : slice.disabledIdentities;

  const allowedDisabledIds = new Set(disabledIdentities.map((item) => item.entraObjectId));
  const filteredDepartureTransitions = slice.departureTransitions.filter(
    (transition) =>
      transition.departureReason !== 'disabled' ||
      allowedDisabledIds.has(transition.identity.entraObjectId)
  );

  const userTransitions = slice.transitions.filter(
    (transition) => transition.kind === 'join' || transition.kind === 'same_owner'
  );

  // Dry run purity: never writes to contacts, entra_contact_links,
  // entra_contact_link_transitions, entra_contact_reconciliation_queue,
  // entra_legacy_co_managed_seat_reviews, or portal tables.
  const result = await executeEntraSync({
    tenantId: params.tenantId,
    clientId: slice.mapping.clientId,
    managedTenantId: plan.managedTenantId,
    mappingId: slice.mapping.mappingId,
    expectedMappingRevision: slice.mapping.revision,
    expectedSiblingMappings: plan.expectedSiblingMappings,
    users: slice.users,
    userTransitions,
    returnTransitions: slice.returnTransitions,
    exclusionTransitions: slice.exclusionTransitions,
    departureTransitions: filteredDepartureTransitions,
    transfersIn: slice.transfersIn,
    transfersOut: slice.transfersOut,
    snapshotId: plan.snapshotId,
    snapshotRevision: plan.snapshotRevision,
    fieldSyncConfig,
    dryRun: true,
    disabledIdentities,
    deletedIdentities: slice.deletedIdentities,
    excludedIdentities: slice.excludedIdentities,
    deactivateExcludedContacts: slice.deactivateExcludedContacts,
    heldConflicts: slice.heldConflicts,
    deferredIdentities: slice.deferredIdentities,
    enabledSourceUserCount: plan.enabledSourceUserCount,
    directoryEligibleUserCount: plan.directoryEligibleUserCount,
    entraTenantId: plan.entraTenantId,
  });

  const preview = result.preview || [];
  const runId = await recordPreflightRun({
    tenantId: params.tenantId,
    managedTenantId: plan.managedTenantId,
    clientId: slice.mapping.clientId,
    userId: params.userId,
    totalIdentities: preview.length,
    counters: result.counters,
  });

  const combinedWarnings = Array.from(
    new Set([
      ...(result.warnings || []),
      ...plan.warnings,
      ...(plan.unknownFieldCounts.userType > 0
        ? [
            `User type data unavailable for ${plan.unknownFieldCounts.userType} users; unknown users were kept.`,
          ]
        : []),
      ...(plan.unknownFieldCounts.assignedLicenseCount > 0
        ? [
            `License data unavailable for ${plan.unknownFieldCounts.assignedLicenseCount} users; unknown users were kept.`,
          ]
        : []),
    ])
  );

  return {
    runId,
    managedTenantId: plan.managedTenantId,
    clientId: slice.mapping.clientId,
    checkedAt: new Date().toISOString(),
    totalIdentities: preview.length,
    excludedByReason: plan.excludedByReason,
    unknownFieldCounts: plan.unknownFieldCounts,
    warnings: combinedWarnings,
    excludedContactsOutOfScope: result.excludedContactsOutOfScope ?? 0,
    counters: result.counters,
    buckets: bucketize(preview, params.sampleLimit ?? DEFAULT_SAMPLE_LIMIT),
    coManagedSeatConsequences:
      result.coManagedSeatConsequences ?? createEmptyEntraCoManagedSeatConsequenceSummary(),
    legacyCoManagedSeatReviews:
      result.legacyCoManagedSeatReviews ?? createEmptyEntraLegacyCoManagedSeatReviewSummary(),
  };
}
