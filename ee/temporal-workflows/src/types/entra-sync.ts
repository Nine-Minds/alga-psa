export type EntraSyncScope = 'discovery' | 'initial' | 'all-tenants' | 'single-tenant';

export type EntraSyncRunStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed';

/** Additive workflow input version for directory-planned Entra sync runs (S6). */
export const ENTRA_SYNC_WORKFLOW_INPUT_VERSION = 2;

export interface EntraWorkflowActor {
  userId?: string;
}

export interface EntraDiscoveryWorkflowInput {
  tenantId: string;
  actor?: EntraWorkflowActor;
  requestedAt?: string;
}

export interface EntraDiscoveryWorkflowResult {
  discoveredTenantCount: number;
}

export interface EntraManagedTenantRef {
  managedTenantId: string;
  entraTenantId: string;
  mappingId?: string | null;
  expectedMappingRevision?: number;
  clientId?: string | null;
  mappingState?: 'mapped' | 'create_new';
  partitionCriteria?: Record<string, unknown> | null;
  deactivateExcludedContacts?: boolean | null;
  displayName?: string | null;
  primaryDomain?: string | null;
  clientPortalEntraProvisioningModeOverride?: 'inherit' | 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntraProvisioningMode?: 'disabled' | 'built_in' | 'workflow_managed';
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: 'direct' | 'transitive';
  clientPortalDefaultRoleNameOverride?: string | null;
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
}

export interface EntraManagedDirectoryGroup {
  managedTenantId: string;
  entraTenantId: string;
  mappings: EntraManagedTenantRef[];
}

export interface EntraSyncWorkflowInput {
  tenantId: string;
  actor?: EntraWorkflowActor;
  requestedAt?: string;
  /** Optional additive input version; unversioned callers/schedules remain fully compatible. */
  inputVersion?: number;
}

export interface EntraInitialSyncWorkflowInput extends EntraSyncWorkflowInput {
  startImmediately?: boolean;
}

export interface EntraAllTenantsSyncWorkflowInput extends EntraSyncWorkflowInput {
  trigger: 'manual' | 'scheduled';
}

export interface EntraTenantSyncWorkflowInput extends EntraSyncWorkflowInput {
  managedTenantId: string;
  clientId?: string;
}

export interface EntraSyncRunSummary {
  totalTenants: number;
  processedTenants: number;
  succeededTenants: number;
  failedTenants: number;
  created: number;
  linked: number;
  updated: number;
  ambiguous: number;
  /** Identities skipped because their email belongs to a contact at another client (queued for review). */
  conflict: number;
  /** Identities skipped because an operator already dismissed their review item; not waiting for review. */
  dismissed: number;
  inactivated: number;
  skipped: number;
  /** Contacts that failed to sync, across tenants. */
  failed: number;
}

// LEVERAGE: pattern entra-user-issue-shape — same issue DTO declared in server sync/types.ts, temporal types/entra-sync.ts and integrations entraActions.ts; no shared package spans the workflow sandbox, server and UI
export interface EntraSyncUserIssue {
  /** 'failure': the user was not (fully) synced. 'notice': synced, but a field value was changed or left out. */
  severity: 'failure' | 'notice';
  stage: 'match' | 'link' | 'create';
  entraObjectId: string;
  userPrincipalName: string | null;
  displayName: string | null;
  contactNameId?: string | null;
  field?: 'phone_numbers';
  message: string;
}

export interface EntraTenantSyncResult {
  managedTenantId: string;
  clientId: string | null;
  status: EntraSyncRunStatus;
  /**
   * Eligible Entra users observed by this tenant sync. Present even when zero;
   * absent when the directory read or reconciliation did not complete.
   */
  eligibleUserCount?: number;
  /** Dry runs are audit evidence and must not replace the last real count. */
  isDryRun?: boolean;
  created: number;
  linked: number;
  updated: number;
  ambiguous: number;
  /** Optional so results recorded before this counter existed still type-check. */
  conflict?: number;
  /** Optional so results recorded before this counter existed still type-check. */
  dismissed?: number;
  inactivated: number;
  skipped: number;
  /** Contacts that failed to sync for this client. */
  failed: number;
  /** Per-user failures and notices. Persisted capped at 100 entries. */
  userIssues?: EntraSyncUserIssue[];
  warnings?: string[];
  errorMessage?: string | null;
}

export interface EntraSyncWorkflowResult {
  runId: string;
  status: EntraSyncRunStatus;
  summary: EntraSyncRunSummary;
  tenantResults: EntraTenantSyncResult[];
}

export interface UpsertEntraSyncRunActivityInput {
  tenantId: string;
  workflowId: string;
  runType: EntraSyncScope;
  initiatedBy?: string;
  /**
   * What the run covered. Without it a single-client sync is indistinguishable
   * from an all-tenants one in history, which is the tenant-GUID problem F12
   * set out to remove wearing different clothes.
   */
  scopeManagedTenantId?: string | null;
  scopeClientId?: string | null;
}

export interface DiscoverManagedTenantsActivityInput {
  tenantId: string;
}

export interface DiscoverManagedTenantsActivityOutput {
  discoveredTenantCount: number;
}

export interface UpsertEntraSyncRunActivityOutput {
  runId: string;
}

export interface LoadMappedTenantsActivityInput {
  tenantId: string;
  managedTenantId?: string;
  /** Explicit initial/manual runs may resolve operator-approved create-new decisions. */
  includeCreateNew?: boolean;
}

export interface LoadMappedTenantsActivityOutput {
  mappings: EntraManagedTenantRef[];
  /** Active mappings grouped by `managedTenantId` for directory-scoped planning. */
  directories?: EntraManagedDirectoryGroup[];
}

export interface ProvisionEntraClientActivityInput {
  tenantId: string;
  mapping: EntraManagedTenantRef;
  actorUserId?: string;
}

export interface SyncTenantUsersActivityInput {
  tenantId: string;
  runId: string;
  mapping: EntraManagedTenantRef;
  /** A preflight: classify every identity, write nothing. Defaults to false. */
  dryRun?: boolean;
  /** Optional override for snapshot freshness age window (defaults to DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS). */
  maxSnapshotAgeMs?: number | null;
}

export interface SyncManagedDirectoryActivityInput {
  tenantId: string;
  runId: string;
  managedTenantId: string;
  entraTenantId: string;
  /** All active mapped sibling mappings for this managed directory. */
  mappings: EntraManagedTenantRef[];
  /**
   * Optional single-client execution target. Ownership is still resolved across all
   * active siblings of `managedTenantId`, then only this client's slice executes.
   */
  targetClientId?: string;
  /** A preflight: classify every identity, write nothing. Defaults to false. */
  dryRun?: boolean;
  /** Optional override for snapshot freshness age window (defaults to DEFAULT_ENTRA_MAX_SNAPSHOT_AGE_MS). */
  maxSnapshotAgeMs?: number | null;
}

export interface SyncManagedDirectoryActivityOutput {
  managedTenantId: string;
  tenantResults: EntraTenantSyncResult[];
}

export interface RecordSyncTenantResultActivityInput {
  tenantId: string;
  runId: string;
  result: EntraTenantSyncResult;
}

export interface FinalizeSyncRunActivityInput {
  tenantId: string;
  runId: string;
  status: EntraSyncRunStatus;
  summary: EntraSyncRunSummary;
}
