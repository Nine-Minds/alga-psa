import logger from '@alga-psa/core/logger';
import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant } from '@alga-psa/db/tenant';
import { isTenantSuspended, retryOnTenantReadOnly, tenantDb } from '@alga-psa/db';
import { getAdminConnection } from '@alga-psa/db/admin.js';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildClientCreatedPayload } from '@alga-psa/workflow-streams';
import { getEntraProviderAdapter } from '@ee/lib/integrations/entra/providers';
import {
  decodeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
} from '@ee/lib/integrations/entra/entraRowMappers';
import { normalizeEntraId } from '@ee/lib/integrations/entra/ownership';
import { executeEntraSync } from '@ee/lib/integrations/entra/sync/syncEngine';
import {
  loadManagedDirectorySyncContextWithDb,
  reconcilePlannedDirectoryConflictsWithDb,
  type EntraClientSyncPlanSlice,
} from '@ee/lib/integrations/entra/sync/syncPlanner';
import {
  clearResolvedExcludedDiscrepanciesForPlanWithDb,
  reconcilePlannedDirectoryTransfersWithDb,
  type DirectoryClientTransferContribution,
} from '@ee/lib/integrations/entra/sync/contactLifecycleTransitions';
import {
  DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS,
  type EntraExpectedSiblingMapping,
  isEntraStaleTransitionError,
} from '@ee/lib/integrations/entra/sync/transitionCommitGuards';
import {
  drainAllPendingEntraTransitionEffectsWithDb,
  registerEntraClientPortalTransitionEffect,
  registerEntraCoManagedSeatTransitionEffect,
} from '@ee/lib/integrations/entra/sync/transitionEffectsLedger';
import { ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE } from '@ee/lib/integrations/entra/sync/clientPortalTransitionEffect';

// Ensure the S10 client-portal and S11 co-managed seat reconciliation effect
// handlers are registered on the process-wide ledger whenever Temporal Entra
// sync activities load.
registerEntraClientPortalTransitionEffect();
registerEntraCoManagedSeatTransitionEffect();
import {
  executeManagedDirectorySyncWithReevaluation,
} from '@ee/lib/integrations/entra/sync/directorySyncOrchestrator';
import { capEntraSyncUserIssues } from '@ee/lib/integrations/entra/sync/types';
import {
  normalizeEntitlementMembershipMode,
  normalizeWorkspaceProvisioningMode,
  resolveEffectiveDefaultRoleName,
  resolveMappingClientPortalPolicy,
} from '@ee/lib/integrations/entra/sync/clientPortalEntitlementResolution';
import { handleIneligibleClientPortalLifecycle } from '@ee/lib/integrations/entra/sync/clientPortalProvisioning';
import { publishWorkflowManagedPortalProvisioningEvent } from '@ee/lib/integrations/entra/sync/workflowManagedProvisioning';
import { provisionEntraClientForMapping } from '@ee/lib/integrations/entra/sync/clientProvisioningService';
import { projectCompletedSyncUserCount } from '@ee/lib/integrations/entra/sync/completedSyncUserCountService';
import { GroupMembershipResolver } from '@ee/lib/integrations/entra/settingsService';
import { excludeSharedMailboxEntraIdentities } from '@ee/lib/integrations/entra/sync/disableHandler';
import { decideEntraRunNotifications } from '@ee/lib/integrations/entra/notifications/entraSyncNotificationRules';
import {
  deliverEntraNotifications,
  getEntraNotificationConfig,
} from '@ee/lib/integrations/entra/notifications/entraSyncNotifications';
import type { EntraConnectionType } from '@ee/interfaces/entra.interfaces';
import type {
  LoadMappedTenantsActivityInput,
  LoadMappedTenantsActivityOutput,
  SyncManagedDirectoryActivityInput,
  SyncManagedDirectoryActivityOutput,
  SyncTenantUsersActivityInput,
  EntraManagedDirectoryGroup,
  EntraTenantSyncResult,
  UpsertEntraSyncRunActivityInput,
  UpsertEntraSyncRunActivityOutput,
  FinalizeSyncRunActivityInput,
  RecordSyncTenantResultActivityInput,
  ProvisionEntraClientActivityInput,
  EntraManagedTenantRef,
} from '../types/entra-sync';

type MappingRow = {
  managed_tenant_id: string;
  entra_tenant_id: string;
  mapping_id: string;
  revision: number | null;
  client_id: string | null;
  mapping_state: 'mapped' | 'create_new';
  partition_criteria?: unknown;
  deactivate_excluded_contacts?: unknown;
  display_name: string | null;
  primary_domain: string | null;
  client_portal_entra_provisioning_mode:
    | 'inherit'
    | 'disabled'
    | 'built_in'
    | 'workflow_managed'
    | null;
  client_portal_entitlement_group_id: string | null;
  client_portal_entitlement_membership_mode: 'direct' | 'transitive' | null;
  client_portal_default_role_name: string | null;
  client_portal_workflow_target: string | null;
  client_portal_workflow_config: Record<string, unknown> | null;
};

async function getActiveConnectionType(tenantId: string): Promise<EntraConnectionType> {
  const activeConnection = await runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return tenantDb(knex, tenantId).table('entra_partner_connections')
      .where({
        is_active: true,
      })
      .orderBy('updated_at', 'desc')
      .first(['connection_type']);
  });

  if (!activeConnection?.connection_type) {
    throw new Error('No active Entra connection exists for this tenant.');
  }

  return activeConnection.connection_type as EntraConnectionType;
}

interface TenantSsoSettings {
  clientPortalEntraProvisioningMode?: unknown;
  clientPortalDefaultRoleName?: unknown;
  deactivateEntraManagedPortalUsersOnEntitlementRemoval?: unknown;
}

/**
 * `tenant_settings.settings` reaches us as jsonb or as a JSON string depending
 * on the driver path, and every field inside is operator-authored, so it is
 * read as `unknown` and narrowed by the resolvers that consume it.
 */
function readTenantSsoSettings(rawSettings: unknown): TenantSsoSettings {
  let settings: unknown = rawSettings;
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return {};
    }
  }

  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return {};
  }

  const sso = (settings as { sso?: unknown }).sso;
  return sso && typeof sso === 'object' && !Array.isArray(sso) ? (sso as TenantSsoSettings) : {};
}

function parseWorkspaceSsoSettings(rawSettings: unknown): {
  defaultProvisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
  defaultRoleName: string;
} {
  const sso = readTenantSsoSettings(rawSettings);
  const provisioningMode = normalizeWorkspaceProvisioningMode(
    sso.clientPortalEntraProvisioningMode
  );
  const defaultRoleName = resolveEffectiveDefaultRoleName(
    null,
    sso.clientPortalDefaultRoleName
  );
  return {
    defaultProvisioningMode: provisioningMode,
    defaultRoleName,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= items.length) {
        return;
      }
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export async function loadMappedTenantsActivity(
  input: LoadMappedTenantsActivityInput
): Promise<LoadMappedTenantsActivityOutput> {
  logger.info('Running loadMappedTenantsActivity', {
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
  });

  // Suspended tenants (cancelled, pending deletion) sync nothing; the
  // schedule may predate the suspension, so re-check per run.
  if (await isTenantSuspended(await getAdminConnection(), input.tenantId)) {
    logger.info('Skipping Entra mapping load for suspended tenant', {
      tenantId: input.tenantId,
    });
    return { mappings: [], directories: [] };
  }

  const mappings = await runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, input.tenantId);
    const query = db.table('entra_client_tenant_mappings as m')
      .where({
        'm.is_active': true,
      })
      .select({
        managed_tenant_id: 'm.managed_tenant_id',
        mapping_id: 'm.mapping_id',
        revision: 'm.revision',
        client_id: 'm.client_id',
        mapping_state: 'm.mapping_state',
        partition_criteria: 'm.partition_criteria',
        deactivate_excluded_contacts: 'm.deactivate_excluded_contacts',
        entra_tenant_id: 't.entra_tenant_id',
        display_name: 't.display_name',
        primary_domain: 't.primary_domain',
        client_portal_entra_provisioning_mode: 'm.client_portal_entra_provisioning_mode',
        client_portal_entitlement_group_id: 'm.client_portal_entitlement_group_id',
        client_portal_entitlement_membership_mode: 'm.client_portal_entitlement_membership_mode',
        client_portal_default_role_name: 'm.client_portal_default_role_name',
        client_portal_workflow_target: 'm.client_portal_workflow_target',
        client_portal_workflow_config: 'm.client_portal_workflow_config',
      })
      .orderBy('m.updated_at', 'asc');
    db.tenantJoin(query, 'entra_managed_tenants as t', 'm.managed_tenant_id', 't.managed_tenant_id');

    if (input.includeCreateNew) {
      query.whereIn('m.mapping_state', ['mapped', 'create_new']);
    } else {
      query.andWhere('m.mapping_state', 'mapped');
    }

    if (input.managedTenantId) {
      query.andWhere('m.managed_tenant_id', input.managedTenantId);
    }

    return query;
  });

  const workspaceSsoDefaults = await runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    const tenantSettingsRow = await tenantDb(knex, input.tenantId).table('tenant_settings')
      .first(['settings']);
    return parseWorkspaceSsoSettings(tenantSettingsRow?.settings);
  });

  const mappedRefs: EntraManagedTenantRef[] = (mappings as MappingRow[]).map((row) => {
    const parsedRevision = Number(row.revision ?? 1);
    const expectedMappingRevision =
      Number.isInteger(parsedRevision) && parsedRevision >= 1 ? parsedRevision : 1;
    const partitionCriteria = decodeEntraMappingPartitionCriteria(row.partition_criteria);
    const deactivateExcludedContacts = toNullableBooleanValue(
      row.deactivate_excluded_contacts,
      'deactivate_excluded_contacts'
    );
    const portalPolicy = resolveMappingClientPortalPolicy(
      {
        provisioningModeOverride: row.client_portal_entra_provisioning_mode,
        entitlementGroupId: row.client_portal_entitlement_group_id,
        entitlementMembershipMode: row.client_portal_entitlement_membership_mode,
        defaultRoleNameOverride: row.client_portal_default_role_name,
        workflowTarget: row.client_portal_workflow_target,
        workflowConfig: row.client_portal_workflow_config,
      },
      {
        defaultProvisioningMode: workspaceSsoDefaults.defaultProvisioningMode,
        defaultRoleName: workspaceSsoDefaults.defaultRoleName,
      }
    );
    return {
      managedTenantId: String(row.managed_tenant_id),
      entraTenantId: String(row.entra_tenant_id),
      mappingId: row.mapping_id ? String(row.mapping_id) : null,
      expectedMappingRevision,
      clientId: row.client_id ? String(row.client_id) : null,
      mappingState: row.mapping_state,
      partitionCriteria: partitionCriteria
        ? (partitionCriteria as unknown as Record<string, unknown>)
        : null,
      deactivateExcludedContacts,
      displayName: row.display_name ? String(row.display_name) : null,
      primaryDomain: row.primary_domain ? String(row.primary_domain) : null,
      clientPortalEntraProvisioningMode: portalPolicy.provisioningMode,
      clientPortalEntraProvisioningModeOverride: portalPolicy.provisioningModeOverride,
      clientPortalEntitlementGroupId: portalPolicy.entitlementGroupId,
      clientPortalEntitlementMembershipMode: portalPolicy.entitlementMembershipMode,
      clientPortalDefaultRoleName: portalPolicy.defaultRoleName,
      clientPortalDefaultRoleNameOverride: portalPolicy.defaultRoleNameOverride,
      clientPortalWorkflowTarget: portalPolicy.workflowTarget,
      clientPortalWorkflowConfig: portalPolicy.workflowConfig,
    };
  });

  const directoryGroupsMap = new Map<string, EntraManagedDirectoryGroup>();
  for (const mapping of mappedRefs) {
    let group = directoryGroupsMap.get(mapping.managedTenantId);
    if (!group) {
      group = {
        managedTenantId: mapping.managedTenantId,
        entraTenantId: mapping.entraTenantId,
        mappings: [],
      };
      directoryGroupsMap.set(mapping.managedTenantId, group);
    }
    group.mappings.push(mapping);
  }

  return {
    mappings: mappedRefs,
    directories: Array.from(directoryGroupsMap.values()),
  };
}

/**
 * Turn one operator-approved create-new decision into a real mapped client.
 * The client insert, default billing rows and mapping promotion share one DB
 * transaction. A Temporal retry therefore either repeats no committed work or
 * observes the already-promoted mapping and reuses its client.
 */
export async function provisionEntraClientActivity(
  input: ProvisionEntraClientActivityInput
): Promise<EntraManagedTenantRef> {
  if (input.mapping.mappingState !== 'create_new') {
    if (!input.mapping.clientId) {
      throw new Error(`Mapped Entra tenant ${input.mapping.managedTenantId} has no client ID.`);
    }
    return input.mapping;
  }

  const provisioned = await retryOnTenantReadOnly(
    () => runWithTenant(input.tenantId, async () => {
      const { knex } = await createTenantKnex();
      return provisionEntraClientForMapping(knex, {
        tenantId: input.tenantId,
        managedTenantId: input.mapping.managedTenantId,
      });
    }),
    { logLabel: 'provisionEntraClientActivity' }
  );

  if (provisioned.created) {
    const createdAt = provisioned.client.created_at
      ? String(provisioned.client.created_at)
      : new Date().toISOString();
    try {
      await publishWorkflowEvent({
        eventType: 'CLIENT_CREATED',
        payload: buildClientCreatedPayload({
          clientId: String(provisioned.client.client_id),
          clientName: String(provisioned.client.client_name),
          createdByUserId: input.actorUserId,
          createdAt,
          status: 'active',
        }),
        ctx: {
          tenantId: input.tenantId,
          occurredAt: createdAt,
          actor: input.actorUserId
            ? { actorType: 'USER', actorUserId: input.actorUserId }
            : undefined,
        },
        idempotencyKey: `client_created:${provisioned.client.client_id}`,
      });
    } catch (error) {
      logger.warn('Provisioned Entra client but failed to publish CLIENT_CREATED event', {
        tenantId: input.tenantId,
        managedTenantId: input.mapping.managedTenantId,
        clientId: provisioned.client.client_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    ...input.mapping,
    clientId: String(provisioned.client.client_id),
    mappingState: 'mapped',
  };
}

async function executePlannedClientSyncSlice(params: {
  tenantId: string;
  runId: string;
  managedTenantId: string;
  entraTenantId: string;
  dryRun: boolean;
  dryRunDirectoryClientIds?: readonly string[];
  slice: EntraClientSyncPlanSlice;
  callerRef?: EntraManagedTenantRef;
  fieldSyncConfig: Record<string, unknown>;
  deactivateOnEntitlementRemoval: boolean;
  sharedMailboxDetectionKnown: boolean;
  snapshotComplete: boolean;
  snapshotId: string;
  snapshotRevision: string;
  snapshotCollectedAt: string;
  maxSnapshotAgeMs?: number | null;
  expectedSiblingMappings: readonly EntraExpectedSiblingMapping[];
  expectedMappingRevisionOverride?: number;
  enabledSourceUserCount: number;
  directoryEligibleUserCount: number;
  snapshotMembershipMode: 'direct' | 'transitive';
  transferContribution?: DirectoryClientTransferContribution;
  snapshotGroupMemberships: Readonly<
    Record<
      string,
      | {
          readonly status: 'known';
          readonly memberObjectIds: readonly string[];
          readonly membershipMode?: 'direct' | 'transitive';
        }
      | { readonly status: 'unknown' }
    >
  >;
  groupMembershipResolver: GroupMembershipResolver;
}): Promise<EntraTenantSyncResult> {
  const { slice, callerRef } = params;
  const clientId = slice.mapping.clientId;
  // `slice.mapping` comes from the freshly loaded managed-directory context for this
  // owning mapping row and is authoritative for portal policy. Only consult `callerRef`
  // when it names the exact same owning `(mappingId, clientId)` so stale or cross-sibling
  // refs can never leak policy across rows.
  const matchingCallerRef =
    callerRef &&
    callerRef.clientId === clientId &&
    Boolean(callerRef.mappingId) &&
    callerRef.mappingId === slice.mapping.mappingId
      ? callerRef
      : undefined;
  const mappingId = slice.mapping.mappingId ?? matchingCallerRef?.mappingId ?? null;
  const expectedMappingRevision =
    params.expectedMappingRevisionOverride ??
    matchingCallerRef?.expectedMappingRevision ??
    slice.mapping.revision;

  const provisioningMode =
    slice.mapping.clientPortalEntraProvisioningMode ??
    matchingCallerRef?.clientPortalEntraProvisioningMode ??
    'disabled';
  const portalEntitlementGroupId =
    slice.mapping.clientPortalEntitlementGroupId !== undefined
      ? slice.mapping.clientPortalEntitlementGroupId
      : (matchingCallerRef?.clientPortalEntitlementGroupId ?? null);
  const portalEntitlementMode = normalizeEntitlementMembershipMode(
    slice.mapping.clientPortalEntitlementMembershipMode ??
      matchingCallerRef?.clientPortalEntitlementMembershipMode
  );
  const defaultRoleName =
    slice.mapping.clientPortalDefaultRoleName ??
    matchingCallerRef?.clientPortalDefaultRoleName ??
    'User';
  const workflowTarget =
    slice.mapping.clientPortalWorkflowTarget !== undefined
      ? slice.mapping.clientPortalWorkflowTarget
      : (matchingCallerRef?.clientPortalWorkflowTarget ?? null);
  const workflowConfig =
    slice.mapping.clientPortalWorkflowConfig !== undefined
      ? slice.mapping.clientPortalWorkflowConfig
      : (matchingCallerRef?.clientPortalWorkflowConfig ?? null);

  let usersWithEntitlement = slice.users.map((user) => ({
    ...user,
    clientPortalEntitlement: {
      groupId: null as string | null,
      membershipMode: portalEntitlementMode,
      isMember: null as boolean | null,
    },
  }));
  let returnTransitionsWithEntitlement = slice.returnTransitions.map((transition) => ({
    ...transition,
    user: {
      ...transition.user,
      clientPortalEntitlement: {
        groupId: null as string | null,
        membershipMode: portalEntitlementMode,
        isMember: null as boolean | null,
      },
    },
  }));

  if (portalEntitlementGroupId) {
    const normalizedGroupId = normalizeEntraId(portalEntitlementGroupId);
    let snapshotFact = normalizedGroupId
      ? params.snapshotGroupMemberships[normalizedGroupId]
      : undefined;
    if (!snapshotFact && normalizedGroupId) {
      for (const [rawKey, fact] of Object.entries(params.snapshotGroupMemberships)) {
        if (normalizeEntraId(rawKey) === normalizedGroupId) {
          snapshotFact = fact;
          break;
        }
      }
    }

    const snapshotFactMode =
      snapshotFact?.status === 'known'
        ? (snapshotFact.membershipMode ?? params.snapshotMembershipMode)
        : undefined;

    if (snapshotFact?.status === 'known' && snapshotFactMode === portalEntitlementMode) {
      const knownMembers = new Set<string>();
      for (const memberId of snapshotFact.memberObjectIds) {
        const key = normalizeEntraId(memberId);
        if (key) {
          knownMembers.add(key);
        }
      }
      usersWithEntitlement = slice.users.map((user) => {
        const userKey = normalizeEntraId(user.entraObjectId);
        return {
          ...user,
          clientPortalEntitlement: {
            groupId: portalEntitlementGroupId,
            membershipMode: portalEntitlementMode,
            isMember: userKey !== null && knownMembers.has(userKey),
          },
        };
      });
      returnTransitionsWithEntitlement = slice.returnTransitions.map((transition) => {
        const userKey = normalizeEntraId(transition.user.entraObjectId);
        return {
          ...transition,
          user: {
            ...transition.user,
            clientPortalEntitlement: {
              groupId: portalEntitlementGroupId,
              membershipMode: portalEntitlementMode,
              isMember: userKey !== null && knownMembers.has(userKey),
            },
          },
        };
      });
    } else {
      usersWithEntitlement = await mapWithConcurrency(slice.users, 8, async (user) => {
        const isMember = await params.groupMembershipResolver.isMember(
          portalEntitlementGroupId,
          user.entraObjectId,
          portalEntitlementMode
        );
        return {
          ...user,
          clientPortalEntitlement: {
            groupId: portalEntitlementGroupId,
            membershipMode: portalEntitlementMode,
            isMember,
          },
        };
      });
      returnTransitionsWithEntitlement = await mapWithConcurrency(
        [...slice.returnTransitions],
        8,
        async (transition) => {
          const isMember = await params.groupMembershipResolver.isMember(
            portalEntitlementGroupId,
            transition.user.entraObjectId,
            portalEntitlementMode
          );
          return {
            ...transition,
            user: {
              ...transition.user,
              clientPortalEntitlement: {
                groupId: portalEntitlementGroupId,
                membershipMode: portalEntitlementMode,
                isMember,
              },
            },
          };
        }
      );
    }
  }

  const disabledIdentities =
    !params.sharedMailboxDetectionKnown && slice.disabledIdentities.length > 0
      ? await excludeSharedMailboxEntraIdentities(
          params.tenantId,
          clientId,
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
    (t) => t.kind === 'join' || t.kind === 'same_owner'
  );

  const syncResult = await executeEntraSync({
    tenantId: params.tenantId,
    clientId,
    managedTenantId: params.managedTenantId,
    mappingId,
    expectedMappingRevision,
    expectedSiblingMappings: params.expectedSiblingMappings,
    users: usersWithEntitlement,
    userTransitions,
    returnTransitions: returnTransitionsWithEntitlement,
    exclusionTransitions: slice.exclusionTransitions,
    departureTransitions: filteredDepartureTransitions,
    transfersIn: params.dryRun ? slice.transfersIn : [],
    transfersOut: params.dryRun ? slice.transfersOut : [],
    ...(params.dryRunDirectoryClientIds
      ? { dryRunDirectoryClientIds: params.dryRunDirectoryClientIds }
      : {}),
    snapshotId: params.snapshotId,
    snapshotRevision: params.snapshotRevision,
    snapshotCollectedAt: params.snapshotCollectedAt,
    snapshotComplete: params.snapshotComplete,
    maxSnapshotAgeMs: params.maxSnapshotAgeMs,
    fieldSyncConfig: params.fieldSyncConfig,
    dryRun: params.dryRun,
    disabledIdentities,
    deletedIdentities: slice.deletedIdentities,
    excludedIdentities: slice.excludedIdentities,
    deactivateExcludedContacts: slice.deactivateExcludedContacts,
    heldConflicts: slice.heldConflicts,
    deferredIdentities: slice.deferredIdentities,
    enabledSourceUserCount: params.enabledSourceUserCount,
    directoryEligibleUserCount: params.directoryEligibleUserCount,
    entraTenantId: params.entraTenantId,
    portalEntitlement: {
      provisioningMode,
      groupId: portalEntitlementGroupId,
      membershipMode: portalEntitlementMode,
      defaultRoleName,
      workflowTarget,
      workflowConfig,
      deactivateOnEntitlementRemoval: params.deactivateOnEntitlementRemoval,
    },
    syncRunId: params.runId,
    throwOnStaleTransitionError: !params.dryRun,
  });

  // Portal-user lifecycle fallback for verified prior-owned upstream departures.
  // When S10's S8 ledger effect (`client_portal_access_reconciliation` phase 'block')
  // is already queued for this departure, skip inline handling so postDrain owns
  // session invalidation, role/profile cleanup, and workflow events without
  // duplicating work.
  let portalDisabledCount = 0;
  if (!params.dryRun && provisioningMode !== 'disabled') {
    for (const departedUser of slice.departedUsers) {
      const ledgerEffectQueued = await runWithTenant(params.tenantId, async () => {
        const { knex } = await createTenantKnex();
        const existingEffect = await tenantDb(knex, params.tenantId)
          .table('entra_transition_pending_effects')
          .where({
            entra_tenant_id: departedUser.entraTenantId,
            entra_object_id: departedUser.entraObjectId,
            source_client_id: clientId,
            effect_type: ENTRA_CLIENT_PORTAL_TRANSITION_EFFECT_TYPE,
            phase: 'block',
          })
          .whereIn('status', ['pending', 'in_progress', 'failed'])
          .first(['effect_id']);
        return Boolean(existingEffect?.effect_id);
      }).catch(() => false);

      if (ledgerEffectQueued) {
        continue;
      }

      const disabledUser = {
        ...departedUser,
        clientPortalEntitlement: {
          groupId: portalEntitlementGroupId,
          membershipMode: portalEntitlementMode,
          isMember: false,
        },
      };

      const contactLink = await runWithTenant(params.tenantId, async () => {
        const { knex } = await createTenantKnex();
        return tenantDb(knex, params.tenantId)
          .table('entra_contact_links')
          .where({
            client_id: clientId,
            entra_tenant_id: departedUser.entraTenantId,
            entra_object_id: departedUser.entraObjectId,
          })
          .orderBy('updated_at', 'desc')
          .first(['contact_name_id']);
      });
      const contactNameId = contactLink?.contact_name_id
        ? String(contactLink.contact_name_id)
        : '';

      if (provisioningMode === 'workflow_managed') {
        if (contactNameId) {
          await publishWorkflowManagedPortalProvisioningEvent(
            {
              tenantId: params.tenantId,
              clientId,
              managedTenantId: params.managedTenantId,
              mappingId,
              contactNameId,
              defaultRoleName,
              syncRunId: params.runId,
              workflowTarget,
              workflowConfig,
            },
            disabledUser
          );
        }
      } else {
        const lifecycle = await handleIneligibleClientPortalLifecycle(
          {
            tenantId: params.tenantId,
            clientId,
            managedTenantId: params.managedTenantId,
            mappingId,
            contactNameId,
            defaultRoleName,
          },
          disabledUser,
          { eligible: false, reason: 'account_disabled' },
          {
            deactivateOnEntitlementRemoval: params.deactivateOnEntitlementRemoval,
          }
        );
        if (lifecycle.outcome === 'deactivated') {
          portalDisabledCount += 1;
        }
      }
    }
  }

  const warnings = Array.from(new Set([...(syncResult.warnings || []), ...slice.warnings]));
  const transferContrib = params.transferContribution;
  const combinedIssues = [
    ...(transferContrib?.userIssues ?? []),
    ...syncResult.userIssues,
  ];

  return {
    managedTenantId: params.managedTenantId,
    clientId,
    status: 'completed',
    // Only project a completed-sync user count when the directory snapshot is proven complete.
    eligibleUserCount: params.snapshotComplete ? params.directoryEligibleUserCount : undefined,
    isDryRun: params.dryRun,
    created: syncResult.counters.created + (transferContrib?.created ?? 0),
    linked: syncResult.counters.linked + (transferContrib?.linked ?? 0),
    updated: syncResult.counters.updated + (transferContrib?.updated ?? 0),
    ambiguous: syncResult.counters.ambiguous + (transferContrib?.ambiguous ?? 0),
    conflict: syncResult.counters.conflict,
    dismissed: syncResult.counters.dismissed,
    inactivated:
      syncResult.counters.inactivated + portalDisabledCount + (transferContrib?.inactivated ?? 0),
    warnings,
    skipped: syncResult.counters.skipped,
    failed: syncResult.counters.failed + (transferContrib?.failed ?? 0),
    // failed carries the true count; the list is capped to stay inside Temporal payload limits.
    userIssues: capEntraSyncUserIssues(combinedIssues),
    errorMessage: null,
  };
}

/**
 * Directory-scoped Entra sync activity (S6 — F021, F029).
 *
 * Collects ONE coherent directory snapshot per `managedTenantId`, evaluates
 * ownership ONCE across all active sibling mappings via `planDirectorySyncTransitions`,
 * reconciles ownership-conflict queue entries ONCE (only when `!dryRun`), and fans
 * out per target client with per-client error isolation so Temporal payloads stay small.
 */
export async function syncManagedDirectoryActivity(
  input: SyncManagedDirectoryActivityInput
): Promise<SyncManagedDirectoryActivityOutput> {
  const dryRun = Boolean(input.dryRun);
  logger.info('Running syncManagedDirectoryActivity', {
    tenantId: input.tenantId,
    runId: input.runId,
    managedTenantId: input.managedTenantId,
    targetClientId: input.targetClientId ?? null,
    mappingCount: input.mappings.length,
    dryRun,
  });

  if (input.mappings.length === 0) {
    return { managedTenantId: input.managedTenantId, tenantResults: [] };
  }

  const connectionType = await getActiveConnectionType(input.tenantId);
  const adapter = getEntraProviderAdapter(connectionType);

  const callerRefByMappingId = new Map<string, EntraManagedTenantRef>();
  const callerRefByClientId = new Map<string, EntraManagedTenantRef>();
  for (const ref of input.mappings) {
    if (ref.mappingId) {
      callerRefByMappingId.set(ref.mappingId, ref);
    }
    if (ref.clientId) {
      callerRefByClientId.set(ref.clientId, ref);
    }
  }

  const targetClientId =
    typeof input.targetClientId === 'string' && input.targetClientId.trim().length > 0
      ? input.targetClientId.trim()
      : null;
  const maxSnapshotAgeMs =
    input.maxSnapshotAgeMs !== undefined
      ? input.maxSnapshotAgeMs
      : DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS;

  const orchestrated = await executeManagedDirectorySyncWithReevaluation<EntraTenantSyncResult[]>({
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
    dryRun,
    loadContext: async () =>
      runWithTenant(input.tenantId, async () => {
        const { knex } = await createTenantKnex();
        return loadManagedDirectorySyncContextWithDb(knex, {
          tenantId: input.tenantId,
          managedTenantId: input.managedTenantId,
        });
      }),
    collectSnapshot: async (context) =>
      adapter.collectDirectorySnapshot({
        tenant: input.tenantId,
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
      }),
    drainPendingEffects: async (stage, attempt) =>
      runWithTenant(input.tenantId, async () => {
        const { knex } = await createTenantKnex();
        const drained = await drainAllPendingEntraTransitionEffectsWithDb(knex, {
          tenantId: input.tenantId,
          managedTenantId: input.managedTenantId,
        });
        if (drained.processed > 0 || drained.linksPromoted > 0 || drained.failed > 0) {
          logger.info('Entra directory sync drained pending transition effects', {
            tenantId: input.tenantId,
            runId: input.runId,
            managedTenantId: input.managedTenantId,
            stage,
            attempt,
            processed: drained.processed,
            completed: drained.completed,
            failed: drained.failed,
            linksPromoted: drained.linksPromoted,
            blockedByIncompleteBlockPhase: drained.blockedByIncompleteBlockPhase,
          });
        }
        return drained;
      }),
    onStaleReevaluation: ({ attempt, error, refreshSnapshot }) => {
      logger.warn('Entra directory sync hit stale guard error, re-evaluating live directory state', {
        tenantId: input.tenantId,
        runId: input.runId,
        managedTenantId: input.managedTenantId,
        attempt,
        errorCode: error.code,
        refreshSnapshot,
        error: error.message,
      });
    },
    applyPlan: async (context, plan, attempt) => {
      // On attempt 0, honor caller-supplied mapping revisions from loadMappedTenantsActivity
      // only when the caller ref matches the live `(mappingId, clientId)` so stale workflow-start
      // revisions trigger re-evaluation without allowing cross-sibling/stale-mapping overrides.
      // On re-evaluations (attempt >= 1), use the freshly reloaded live revisions from
      // `plan.expectedSiblingMappings`.
      const expectedSiblingMappings =
        attempt === 0
          ? plan.expectedSiblingMappings.map((mapping) => {
              const callerRef =
                callerRefByMappingId.get(mapping.mappingId) ??
                callerRefByClientId.get(mapping.clientId);
              const matchingRevision =
                callerRef &&
                callerRef.clientId === mapping.clientId &&
                Boolean(callerRef.mappingId) &&
                callerRef.mappingId === mapping.mappingId &&
                callerRef.expectedMappingRevision !== undefined
                  ? callerRef.expectedMappingRevision
                  : undefined;
              return {
                ...mapping,
                revision: matchingRevision ?? mapping.revision,
              };
            })
          : plan.expectedSiblingMappings;

      const mappingRevisionByClientId: Record<string, number> = {};
      for (const mapping of expectedSiblingMappings) {
        mappingRevisionByClientId[mapping.clientId] = mapping.revision;
      }

      const groupMembershipResolver = new GroupMembershipResolver({
        tenant: input.tenantId,
        entraTenantId: context.entraTenantId,
        adapter,
        users: plan.snapshot.users.items.map((u) => ({
          ...u,
          businessPhones: [...u.businessPhones],
        })),
      });

      let transferContributionsByClientId: Record<string, DirectoryClientTransferContribution> = {};
      if (!dryRun) {
        await runWithTenant(input.tenantId, async () => {
          const { knex } = await createTenantKnex();
          await reconcilePlannedDirectoryConflictsWithDb(knex, plan, { dryRun: false });
          const transferOutcome = await reconcilePlannedDirectoryTransfersWithDb(knex, plan, {
            dryRun: false,
            targetClientId,
            fieldSyncConfig: context.fieldSyncConfig,
            syncRunId: input.runId,
            mappingRevisionByClientId,
            expectedSiblingMappings,
            maxSnapshotAgeMs,
            throwOnStaleTransitionError: true,
            resolvePortalEntitlementMembership: (groupId, entraObjectId, membershipMode) =>
              groupMembershipResolver.isMember(groupId, entraObjectId, membershipMode),
          });
          transferContributionsByClientId = transferOutcome.contributionsByClientId;
          await clearResolvedExcludedDiscrepanciesForPlanWithDb(knex, plan, {
            dryRun: false,
            targetClientId,
          });
        });
      }

      const targetSlices = targetClientId
        ? plan.clientSlices.filter((slice) => slice.mapping.clientId === targetClientId)
        : plan.clientSlices;
      const dryRunDirectoryClientIds = dryRun
        ? targetSlices.map((slice) => slice.mapping.clientId)
        : undefined;

      const tenantResults: EntraTenantSyncResult[] = [];
      for (const slice of targetSlices) {
        try {
          const result = await executePlannedClientSyncSlice({
            tenantId: input.tenantId,
            runId: input.runId,
            managedTenantId: context.managedTenantId,
            entraTenantId: context.entraTenantId,
            dryRun,
            dryRunDirectoryClientIds,
            slice,
            callerRef:
              callerRefByMappingId.get(slice.mapping.mappingId) ??
              callerRefByClientId.get(slice.mapping.clientId),
            fieldSyncConfig: context.fieldSyncConfig,
            deactivateOnEntitlementRemoval: context.deactivateOnEntitlementRemoval,
            sharedMailboxDetectionKnown: plan.sharedMailboxDetectionKnown,
            snapshotComplete: plan.snapshotComplete,
            snapshotId: plan.snapshotId,
            snapshotRevision: plan.snapshotRevision,
            snapshotCollectedAt: plan.snapshotCollectedAt,
            maxSnapshotAgeMs,
            expectedSiblingMappings,
            expectedMappingRevisionOverride: mappingRevisionByClientId[slice.mapping.clientId],
            enabledSourceUserCount: plan.enabledSourceUserCount,
            directoryEligibleUserCount: plan.directoryEligibleUserCount,
            snapshotMembershipMode: plan.snapshot.membershipMode,
            transferContribution: transferContributionsByClientId[slice.mapping.clientId],
            snapshotGroupMemberships: plan.snapshot.groupMemberships,
            groupMembershipResolver,
          });
          tenantResults.push(result);
        } catch (error: unknown) {
          if (!dryRun && isEntraStaleTransitionError(error)) {
            throw error;
          }
          const message = error instanceof Error ? error.message : 'Tenant sync failed.';
          logger.warn('Entra directory sync: client slice failed, isolating sibling clients', {
            tenantId: input.tenantId,
            runId: input.runId,
            managedTenantId: context.managedTenantId,
            clientId: slice.mapping.clientId,
            error: message,
          });
          tenantResults.push({
            managedTenantId: context.managedTenantId,
            clientId: slice.mapping.clientId,
            status: 'failed',
            isDryRun: dryRun,
            created: 0,
            linked: 0,
            updated: 0,
            ambiguous: 0,
            inactivated: 0,
            skipped: 0,
            failed: 0,
            errorMessage: message,
          });
        }
      }

      return tenantResults;
    },
  });

  if (!orchestrated.context) {
    return { managedTenantId: input.managedTenantId, tenantResults: [] };
  }

  return {
    managedTenantId: orchestrated.context.managedTenantId,
    tenantResults: orchestrated.result ?? [],
  };
}

/**
 * Legacy per-client activity retained for in-flight workflows started before S6.
 * Routes through `syncManagedDirectoryActivity` so even in-flight or direct callers
 * plan from the full directory snapshot and all active sibling mappings.
 */
export async function syncTenantUsersActivity(
  input: SyncTenantUsersActivityInput
): Promise<EntraTenantSyncResult> {
  logger.info('Running syncTenantUsersActivity', {
    tenantId: input.tenantId,
    runId: input.runId,
    managedTenantId: input.mapping.managedTenantId,
    clientId: input.mapping.clientId,
  });

  if (!input.mapping.clientId) {
    throw new Error(
      `Mapping ${input.mapping.managedTenantId} is missing clientId; cannot reconcile contacts.`
    );
  }

  const directoryOutput = await syncManagedDirectoryActivity({
    tenantId: input.tenantId,
    runId: input.runId,
    managedTenantId: input.mapping.managedTenantId,
    entraTenantId: input.mapping.entraTenantId,
    mappings: [input.mapping],
    targetClientId: input.mapping.clientId,
    dryRun: Boolean(input.dryRun),
  });

  const result = directoryOutput.tenantResults[0];
  if (!result) {
    throw new Error(
      `No active confirmed mapping matched managed tenant ${input.mapping.managedTenantId} and client ${input.mapping.clientId}.`
    );
  }

  return result;
}

export async function upsertSyncRunActivity(
  input: UpsertEntraSyncRunActivityInput
): Promise<UpsertEntraSyncRunActivityOutput> {
  logger.info('Running upsertSyncRunActivity', {
    tenantId: input.tenantId,
    workflowId: input.workflowId,
    runType: input.runType,
    initiatedBy: input.initiatedBy,
  });

  return retryOnTenantReadOnly(
    () =>
      runWithTenant(input.tenantId, async () => {
        const { knex } = await createTenantKnex();
        const now = knex.fn.now();
        const db = tenantDb(knex, input.tenantId);

        const existing = await db.table('entra_sync_runs')
          .where({
            workflow_id: input.workflowId,
          })
          .first(['run_id']);

        if (existing?.run_id) {
          await db.table('entra_sync_runs')
            .where({
              run_id: existing.run_id,
            })
            .update({
              status: 'running',
              initiated_by: input.initiatedBy || null,
              updated_at: now,
            });
          return { runId: String(existing.run_id) };
        }

        const runId = randomUUID();
        await db.table('entra_sync_runs').insert({
          tenant: input.tenantId,
          run_id: runId,
          workflow_id: input.workflowId,
          run_type: input.runType,
          status: 'running',
          initiated_by: input.initiatedBy || null,
          scope_managed_tenant_id: input.scopeManagedTenantId || null,
          scope_client_id: input.scopeClientId || null,
          started_at: now,
          completed_at: null,
          total_tenants: 0,
          processed_tenants: 0,
          succeeded_tenants: 0,
          failed_tenants: 0,
          summary: knex.raw(`'{}'::jsonb`),
          created_at: now,
          updated_at: now,
        });

        return { runId };
      }),
    { logLabel: 'upsertSyncRunActivity' }
  );
}

export async function finalizeSyncRunActivity(
  input: FinalizeSyncRunActivityInput
): Promise<void> {
  logger.info('Running finalizeSyncRunActivity', {
    tenantId: input.tenantId,
    runId: input.runId,
    status: input.status,
    summary: input.summary,
  });

  await retryOnTenantReadOnly(
    () =>
      runWithTenant(input.tenantId, async () => {
        const { knex } = await createTenantKnex();
        const now = knex.fn.now();

        const db = tenantDb(knex, input.tenantId);

        // The previous real runs decide whether this failure is "repeated";
        // previews changed nothing and are not part of that history.
        const previousRuns = await db.table('entra_sync_runs')
          .where({ is_dry_run: false })
          .whereNot({ run_id: input.runId })
          .orderBy('started_at', 'desc')
          .limit(3)
          .select(['status']);

        await db.table('entra_sync_runs')
          .where({
            run_id: input.runId,
          })
          .update({
            status: input.status,
            completed_at: now,
            total_tenants: input.summary.totalTenants,
            processed_tenants: input.summary.processedTenants,
            succeeded_tenants: input.summary.succeededTenants,
            failed_tenants: input.summary.failedTenants,
            summary: knex.raw('?::jsonb', [JSON.stringify(input.summary)]),
            updated_at: now,
          });

        // Best effort, and never inside the run's own success path: a sync that
        // worked must not be reported as failed because a notification was not
        // delivered.
        try {
          const config = await getEntraNotificationConfig(knex, input.tenantId);
          const notifications = decideEntraRunNotifications({
            status: input.status,
            summary: input.summary,
            previousRunStatuses: (previousRuns as Array<{ status?: unknown }>).map((row) =>
              String(row.status || '')
            ),
            config,
          });
          await deliverEntraNotifications({
            knex,
            tenantId: input.tenantId,
            notifications,
          });
        } catch (error: unknown) {
          logger.warn('Entra run notifications were not delivered', {
            tenantId: input.tenantId,
            runId: input.runId,
            error: error instanceof Error ? error.message : 'unknown error',
          });
        }
      }),
    { logLabel: 'finalizeSyncRunActivity' }
  );
}

export async function recordSyncTenantResultActivity(
  input: RecordSyncTenantResultActivityInput
): Promise<void> {
  logger.info('Running recordSyncTenantResultActivity', {
    tenantId: input.tenantId,
    runId: input.runId,
    managedTenantId: input.result.managedTenantId,
    status: input.result.status,
  });

  await retryOnTenantReadOnly(
    () =>
      runWithTenant(input.tenantId, async () => {
        const { knex } = await createTenantKnex();
        await knex.transaction((trx) => recordSyncTenantResultWithDb(trx, input));
      }),
    { logLabel: 'recordSyncTenantResultActivity' }
  );
}

/**
 * Persist one tenant result and its completed-sync count projection together.
 * Exported as a DB-injected boundary so the tenant-scoped behavior can be
 * verified transactionally without mocking Knex or opening a second connection.
 */
export async function recordSyncTenantResultWithDb(
  knex: Knex,
  input: RecordSyncTenantResultActivityInput
): Promise<void> {
  const now = knex.fn.now();
  const db = tenantDb(knex, input.tenantId);

  const scopedClientId = input.result.clientId || null;
  const existingQuery = db.table('entra_sync_run_tenants').where({
    run_id: input.runId,
    managed_tenant_id: input.result.managedTenantId,
    ...(scopedClientId ? { client_id: scopedClientId } : {}),
  });
  if (!scopedClientId && typeof existingQuery.whereNull === 'function') {
    existingQuery.whereNull('client_id');
  }
  const existing = await existingQuery.first(['run_tenant_id']);

  const row = {
    tenant: input.tenantId,
    run_id: input.runId,
    managed_tenant_id: input.result.managedTenantId,
    client_id: scopedClientId,
    status: input.result.status,
    created_count: input.result.created,
    linked_count: input.result.linked,
    updated_count: input.result.updated,
    ambiguous_count: input.result.ambiguous,
    inactivated_count: input.result.inactivated,
    failed_count: input.result.failed ?? 0,
    user_issues: knex.raw('?::jsonb', [
      JSON.stringify(capEntraSyncUserIssues(input.result.userIssues ?? [])),
    ]),
    error_message: input.result.errorMessage || null,
    started_at: now,
    completed_at: now,
    updated_at: now,
  };

  if (existing?.run_tenant_id) {
    // Citus forbids the distribution column (tenant) in an UPDATE's SET list;
    // the row's identity columns never change on re-record anyway.
    const {
      tenant: _tenant,
      run_id: _runId,
      managed_tenant_id: _managedTenantId,
      client_id: _clientId,
      ...updatable
    } = row;
    await db.table('entra_sync_run_tenants')
      .where({
        run_tenant_id: existing.run_tenant_id,
      })
      .update(updatable);
  } else {
    await db.table('entra_sync_run_tenants').insert({
      ...row,
      run_tenant_id: randomUUID(),
      created_at: now,
    });
  }

  await projectCompletedSyncUserCount(knex, {
    tenantId: input.tenantId,
    managedTenantId: input.result.managedTenantId,
    status: input.result.status,
    isDryRun: input.result.isDryRun,
    eligibleUserCount: input.result.eligibleUserCount,
  });
}
