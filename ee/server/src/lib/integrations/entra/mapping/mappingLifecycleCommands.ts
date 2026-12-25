import { randomUUID } from 'node:crypto';
import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import type {
  EntraMappingPartitionCriteria,
  EntraMappingPartitionCriteriaInput,
} from '../../../../interfaces/entra.interfaces';
import {
  decodeEntraMappingPartitionCriteria,
  encodeEntraMappingPartitionCriteria,
  normalizeEntraMappingPartitionCriteria,
  toNullableBooleanValue,
} from '../entraRowMappers';
import { normalizeEntraId } from '../ownership/criteria';
import { normalizeSnapshotId } from '../snapshot/helpers';
import { clearExcludedContactRetainedDiscrepanciesBatchWithDb } from '../reconciliationQueueService';
import {
  normalizeWorkspaceProvisioningMode,
  resolveEffectiveDefaultRoleName,
  resolveMappingClientPortalPolicy,
  type ResolvedMappingClientPortalPolicy,
} from '../sync/clientPortalEntitlementResolution';
import { applyEntraMappingRetirementLinkExclusionInTrx } from '../sync/contactLifecycleTransitions';
import {
  executeEntraContactTransferWithDb,
  preflightEntraContactTransferDestinationInTrx,
  type EntraContactTransferAmbiguousResult,
  type EntraContactTransferAppliedResult,
} from '../sync/contactTransferCommand';
import { lockEntraIdentitiesAdvisoryInTrx } from '../sync/identityLock';
import {
  ENTRA_PENDING_RECONCILIATION_LINK_STATUS,
  assertNotPendingReconciliation,
} from '../sync/transitionCommitGuards';
import {
  drainAllPendingEntraTransitionEffectsWithDb,
  type EntraTransitionEffectRegistry,
} from '../sync/transitionEffectsLedger';
import type { EntraSyncUser } from '../sync/types';
import type {
  EntraEntitlementMembershipMode,
  EntraPortalProvisioningMode,
  ValidateEntraDirectoryGroupsInput,
} from './confirmMappingsService';
import { isEntraSharedDirectoryWritesEnabled } from './sharedDirectoryCapability';
import {
  EntraMappingReconciliationRequiredError,
  EntraMappingRevisionConflictError,
  EntraMappingTransferAmbiguousError,
  EntraMappingValidationError,
  hasPositivePartitionSelector,
  type EntraMappingAffectedLink,
  type EntraMappingAmbiguousTransferItem,
} from './validation';

export type EntraUnmapLinkReconciliation =
  | 'deactivate_links_and_contacts'
  | 'retain_contacts_release_links';

export type EntraRemapLinkReconciliation =
  | 'transfer_to_target'
  | 'deactivate_links_and_contacts'
  | 'retain_contacts_release_links';

export interface InspectEntraMappingAffectedLinksParams {
  tenant: string;
  mappingId: string;
  managedTenantId?: string | null;
}

export interface InspectEntraMappingAffectedLinksResult {
  mappingId: string;
  managedTenantId: string;
  entraTenantId: string;
  clientId: string;
  revision: number;
  deactivateExcludedContacts: boolean | null;
  partitionCriteria: EntraMappingPartitionCriteria | null;
  /** Number of OTHER active mapped sibling rows on the same managed directory. */
  siblingCount: number;
  affectedLinkCount: number;
  affectedLinks: EntraMappingAffectedLink[];
}

export interface UnmapEntraMappingParams {
  tenant: string;
  userId: string;
  mappingId: string;
  managedTenantId?: string | null;
  expectedRevision?: number | null;
  linkReconciliation?: EntraUnmapLinkReconciliation | null;
  allowSharedDirectoryWrites?: boolean;
  effectRegistry?: EntraTransitionEffectRegistry;
  skipEffectDrain?: boolean;
}

export interface UnmapEntraMappingResult {
  mappingId: string;
  managedTenantId: string;
  entraTenantId: string;
  clientId: string;
  status: 'unmapped';
  remainingActiveMappingCount: number;
  unassignedMappingId: string | null;
  linkReconciliation: EntraUnmapLinkReconciliation | null;
  reconciledLinks: {
    affectedLinkCount: number;
    deactivatedLinks: number;
    deactivatedContacts: number;
    retainedContacts: number;
    preservedManualInactivityCount: number;
    transitionIds: string[];
  };
}

export interface ResolveDestinationPortalEntitlementInput {
  tenant: string;
  managedTenantId: string;
  entraTenantId: string;
  entitlementGroupId: string;
  membershipMode: 'direct' | 'transitive';
  entraObjectIds: string[];
}

export interface RemapEntraMappingParams {
  tenant: string;
  userId: string;
  mappingId: string;
  targetClientId: string;
  managedTenantId?: string | null;
  expectedRevision?: number | null;
  partitionCriteria?: EntraMappingPartitionCriteriaInput | null;
  deactivateExcludedContacts?: boolean | null;
  clientPortalEntraProvisioningMode?: EntraPortalProvisioningMode;
  clientPortalEntitlementGroupId?: string | null;
  clientPortalEntitlementMembershipMode?: EntraEntitlementMembershipMode;
  clientPortalDefaultRoleName?: string | null;
  clientPortalWorkflowTarget?: string | null;
  clientPortalWorkflowConfig?: Record<string, unknown> | null;
  linkReconciliation?: EntraRemapLinkReconciliation | null;
  allowSharedDirectoryWrites?: boolean;
  validateDirectoryGroups?: (input: ValidateEntraDirectoryGroupsInput) => Promise<void>;
  resolveDestinationPortalEntitlement?: (
    input: ResolveDestinationPortalEntitlementInput
  ) => Promise<ReadonlyMap<string, boolean> | ReadonlySet<string>>;
  effectRegistry?: EntraTransitionEffectRegistry;
  skipEffectDrain?: boolean;
}

export interface RemapEntraMappingResult {
  retiredMappingId: string;
  mappingId: string;
  managedTenantId: string;
  entraTenantId: string;
  sourceClientId: string;
  targetClientId: string;
  revision: number;
  partitionCriteria: EntraMappingPartitionCriteria | null;
  deactivateExcludedContacts: boolean | null;
  status: 'remapped';
  linkReconciliation: EntraRemapLinkReconciliation | null;
  reconciledLinks: {
    affectedLinkCount: number;
    transferredCount: number;
    transferredItems: EntraContactTransferAppliedResult[];
    ambiguousCount: number;
    ambiguousItems: EntraContactTransferAmbiguousResult[];
    deactivatedLinks: number;
    deactivatedContacts: number;
    retainedContacts: number;
    preservedManualInactivityCount: number;
    transitionIds: string[];
  };
}

interface ActiveMappingDbRow {
  mapping_id: string;
  managed_tenant_id: string;
  client_id: string | null;
  mapping_state: string | null;
  confidence_score?: number | null;
  partition_criteria?: unknown;
  deactivate_excluded_contacts?: unknown;
  revision?: unknown;
  is_active?: boolean;
  client_portal_entra_provisioning_mode?: string | null;
  client_portal_entitlement_group_id?: string | null;
  client_portal_entitlement_membership_mode?: string | null;
  client_portal_default_role_name?: string | null;
  client_portal_workflow_target?: string | null;
  client_portal_workflow_config?: unknown;
}

interface ManagedTenantDbRow {
  managed_tenant_id: string;
  entra_tenant_id: string;
  primary_domain: string | null;
}

interface ActiveContactLinkDbRow {
  link_id: string;
  contact_name_id: string;
  client_id: string;
  entra_tenant_id: string;
  entra_object_id: string;
  is_active?: boolean;
  link_status: string;
  metadata?: unknown;
}

interface ContactHydrationDbRow {
  contact_name_id: string;
  client_id: string;
  full_name: string | null;
  email: string | null;
  role: string | null;
  contact_kind: string | null;
  is_inactive: boolean;
  entra_user_principal_name: string | null;
  entra_account_enabled: boolean | null;
  entra_sync_status_reason: string | null;
}

function compareCanonical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeRowRevision(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : 1;
}

function normalizeExpectedRevisionInput(value: unknown): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  throw new EntraMappingValidationError(
    'expectedRevision must be a positive integer.',
    'INVALID_REVISION'
  );
}

function normalizeUnmapLinkReconciliationInput(
  value: unknown
): EntraUnmapLinkReconciliation | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    value === 'deactivate_links_and_contacts' ||
    value === 'retain_contacts_release_links'
  ) {
    return value;
  }
  throw new EntraMappingValidationError(
    `Unsupported linkReconciliation "${String(value)}". Expected "deactivate_links_and_contacts" or "retain_contacts_release_links".`,
    'INVALID_LINK_RECONCILIATION'
  );
}

function normalizeRemapLinkReconciliationInput(
  value: unknown
): EntraRemapLinkReconciliation | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    value === 'transfer_to_target' ||
    value === 'deactivate_links_and_contacts' ||
    value === 'retain_contacts_release_links'
  ) {
    return value;
  }
  throw new EntraMappingValidationError(
    `Unsupported linkReconciliation "${String(value)}". Expected "transfer_to_target", "deactivate_links_and_contacts", or "retain_contacts_release_links".`,
    'INVALID_LINK_RECONCILIATION'
  );
}

function normalizePartitionCriteriaInput(
  value: EntraMappingPartitionCriteriaInput | null | undefined
): EntraMappingPartitionCriteria | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  try {
    return normalizeEntraMappingPartitionCriteria(value);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Invalid partition criteria.';
    throw new EntraMappingValidationError(message, 'INVALID_PARTITION_CRITERIA');
  }
}

function normalizeDeactivateExcludedContactsInput(value: unknown): boolean | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  throw new EntraMappingValidationError(
    'deactivateExcludedContacts must be a boolean or null.',
    'INVALID_DEACTIVATE_EXCLUDED_CONTACTS'
  );
}

function normalizeProvisioningMode(
  value: unknown,
  fallback: EntraPortalProvisioningMode = 'inherit'
): EntraPortalProvisioningMode {
  if (
    value === 'inherit' ||
    value === 'disabled' ||
    value === 'built_in' ||
    value === 'workflow_managed'
  ) {
    return value;
  }
  return fallback;
}

function normalizeProvisioningModeInput(
  value: unknown
): EntraPortalProvisioningMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === 'inherit' ||
    value === 'disabled' ||
    value === 'built_in' ||
    value === 'workflow_managed'
  ) {
    return value;
  }
  throw new EntraMappingValidationError(
    `Unsupported clientPortalEntraProvisioningMode "${String(value)}".`,
    'INVALID_PROVISIONING_MODE'
  );
}

function normalizeEntitlementMembershipMode(
  value: unknown,
  fallback: EntraEntitlementMembershipMode = 'transitive'
): EntraEntitlementMembershipMode {
  if (value === 'direct' || value === 'transitive') {
    return value;
  }
  return fallback;
}

function validateEntitlementMembershipModeInput(
  value: unknown
): EntraEntitlementMembershipMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'direct' || value === 'transitive') {
    return value;
  }
  throw new EntraMappingValidationError(
    `Unsupported clientPortalEntitlementMembershipMode "${String(value)}".`,
    'INVALID_ENTITLEMENT_MEMBERSHIP_MODE'
  );
}

function normalizeWorkflowConfigInput(
  value: unknown
): Record<string, unknown> | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new EntraMappingValidationError(
    'clientPortalWorkflowConfig must be a plain object or null.',
    'INVALID_WORKFLOW_CONFIG'
  );
}

function dedupeGroupIds(ids: Iterable<string>): string[] {
  const byNormalized = new Map<string, string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    const key = normalizeSnapshotId(trimmed);
    if (key && !byNormalized.has(key)) {
      byNormalized.set(key, trimmed);
    }
  }
  return [...byNormalized.values()].sort(compareCanonical);
}

function resolveCarriedForwardPortalFields(
  overrides: {
    clientPortalEntraProvisioningMode: EntraPortalProvisioningMode | undefined;
    clientPortalEntitlementGroupId: string | null | undefined;
    clientPortalEntitlementMembershipMode: EntraEntitlementMembershipMode | undefined;
    clientPortalDefaultRoleName: string | null | undefined;
    clientPortalWorkflowTarget: string | null | undefined;
    clientPortalWorkflowConfig: Record<string, unknown> | null | undefined;
  },
  source: ActiveMappingDbRow
) {
  const existingProvisioningMode = normalizeProvisioningMode(
    source.client_portal_entra_provisioning_mode
  );
  const clientPortalEntraProvisioningMode =
    overrides.clientPortalEntraProvisioningMode === undefined
      ? existingProvisioningMode
      : normalizeProvisioningMode(overrides.clientPortalEntraProvisioningMode);

  const clientPortalEntitlementGroupId =
    overrides.clientPortalEntitlementGroupId === undefined
      ? source.client_portal_entitlement_group_id
        ? String(source.client_portal_entitlement_group_id)
        : null
      : overrides.clientPortalEntitlementGroupId;

  const existingMembershipMode = normalizeEntitlementMembershipMode(
    source.client_portal_entitlement_membership_mode
  );
  const clientPortalEntitlementMembershipMode =
    overrides.clientPortalEntitlementMembershipMode === undefined
      ? existingMembershipMode
      : normalizeEntitlementMembershipMode(overrides.clientPortalEntitlementMembershipMode);

  const clientPortalDefaultRoleName =
    overrides.clientPortalDefaultRoleName === undefined
      ? source.client_portal_default_role_name
        ? String(source.client_portal_default_role_name)
        : null
      : overrides.clientPortalDefaultRoleName;

  const clientPortalWorkflowTarget =
    overrides.clientPortalWorkflowTarget === undefined
      ? source.client_portal_workflow_target
        ? String(source.client_portal_workflow_target)
        : null
      : overrides.clientPortalWorkflowTarget;

  const existingWorkflowConfig =
    source.client_portal_workflow_config &&
    typeof source.client_portal_workflow_config === 'object' &&
    !Array.isArray(source.client_portal_workflow_config)
      ? (source.client_portal_workflow_config as Record<string, unknown>)
      : null;

  const clientPortalWorkflowConfig =
    overrides.clientPortalWorkflowConfig === undefined
      ? existingWorkflowConfig
      : overrides.clientPortalWorkflowConfig;

  return {
    clientPortalEntraProvisioningMode,
    clientPortalEntitlementGroupId,
    clientPortalEntitlementMembershipMode,
    clientPortalDefaultRoleName,
    clientPortalWorkflowTarget,
    clientPortalWorkflowConfig,
  };
}

function parseMetadataObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function hydrateSyncUserFromLinkAndContact(
  link: ActiveContactLinkDbRow,
  contact: ContactHydrationDbRow | undefined
): EntraSyncUser {
  const metadata = parseMetadataObject(link.metadata);
  const metaEmail = typeof metadata.email === 'string' && metadata.email.trim() ? metadata.email.trim() : null;
  const metaUpn =
    typeof metadata.userPrincipalName === 'string' && metadata.userPrincipalName.trim()
      ? metadata.userPrincipalName.trim()
      : null;
  const metaDisplayName =
    typeof metadata.displayName === 'string' && metadata.displayName.trim()
      ? metadata.displayName.trim()
      : null;

  const contactEmail = contact?.email ? String(contact.email).trim() || null : null;
  const contactUpn = contact?.entra_user_principal_name
    ? String(contact.entra_user_principal_name).trim() || null
    : null;
  const email = contactEmail ?? contactUpn ?? metaEmail ?? metaUpn;
  const userPrincipalName = contactUpn ?? contactEmail ?? metaUpn ?? metaEmail;
  const displayName = (contact?.full_name ? String(contact.full_name).trim() || null : null) ?? metaDisplayName;

  return {
    entraTenantId: String(link.entra_tenant_id),
    entraObjectId: String(link.entra_object_id),
    userPrincipalName,
    email,
    displayName,
    givenName: null,
    surname: null,
    accountEnabled: contact?.entra_account_enabled === false ? false : true,
    userType: null,
    assignedLicenseCount: null,
    mailboxKind: contact?.contact_kind === 'shared_mailbox' ? 'shared' : null,
    jobTitle: contact?.role ? String(contact.role) : null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
  };
}

async function loadTenantSsoPortalDefaults(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<{
  defaultProvisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
  defaultRoleName: string;
}> {
  try {
    const row = (await tenantDb(conn, tenant)
      .table('tenant_settings')
      .first(['settings'])) as { settings?: unknown } | undefined;
    const settingsObj = parseMetadataObject(row?.settings);
    const ssoObj = parseMetadataObject(settingsObj.sso);
    return {
      defaultProvisioningMode: normalizeWorkspaceProvisioningMode(
        ssoObj.clientPortalEntraProvisioningMode
      ),
      defaultRoleName: resolveEffectiveDefaultRoleName(null, ssoObj.clientPortalDefaultRoleName),
    };
  } catch {
    return {
      defaultProvisioningMode: 'disabled',
      defaultRoleName: 'User',
    };
  }
}

function resolvePortalPolicyForMappingRow(
  row: Pick<
    ActiveMappingDbRow,
    | 'client_portal_entra_provisioning_mode'
    | 'client_portal_entitlement_group_id'
    | 'client_portal_entitlement_membership_mode'
    | 'client_portal_default_role_name'
    | 'client_portal_workflow_target'
    | 'client_portal_workflow_config'
  >,
  ssoDefaults: {
    defaultProvisioningMode: 'disabled' | 'built_in' | 'workflow_managed';
    defaultRoleName: string;
  }
): ResolvedMappingClientPortalPolicy {
  return resolveMappingClientPortalPolicy(
    {
      provisioningModeOverride: row.client_portal_entra_provisioning_mode,
      entitlementGroupId: row.client_portal_entitlement_group_id,
      entitlementMembershipMode: row.client_portal_entitlement_membership_mode,
      defaultRoleNameOverride: row.client_portal_default_role_name,
      workflowTarget: row.client_portal_workflow_target,
      workflowConfig: row.client_portal_workflow_config,
    },
    ssoDefaults
  );
}

function applyActiveOrPendingReconciliationLinkFilter(query: Knex.QueryBuilder): void {
  if (typeof query.andWhere === 'function') {
    query.andWhere((qb) => {
      qb.where('is_active', true).orWhere(
        'link_status',
        ENTRA_PENDING_RECONCILIATION_LINK_STATUS
      );
    });
  } else if (typeof query.where === 'function') {
    query.where({ is_active: true });
  }
}

async function loadActiveLinkIdentitiesUnlocked(
  conn: Knex | Knex.Transaction,
  params: {
    tenant: string;
    entraTenantId: string;
    clientId: string;
  }
): Promise<Array<{ entraTenantId: string; entraObjectId: string }>> {
  const db = tenantDb(conn, params.tenant);
  const linkQuery = db.table('entra_contact_links').where({
    entra_tenant_id: params.entraTenantId,
    client_id: params.clientId,
  });
  applyActiveOrPendingReconciliationLinkFilter(linkQuery);
  if (typeof linkQuery.orderBy === 'function') {
    linkQuery.orderBy('entra_object_id', 'asc').orderBy('link_id', 'asc');
  }
  const rows = (await linkQuery.select(['entra_tenant_id', 'entra_object_id'])) as Array<{
    entra_tenant_id?: unknown;
    entra_object_id?: unknown;
  }>;

  return rows
    .filter((row) => row?.entra_tenant_id && row?.entra_object_id)
    .map((row) => ({
      entraTenantId: String(row.entra_tenant_id),
      entraObjectId: String(row.entra_object_id),
    }));
}

async function loadActiveLinksAndContacts(
  conn: Knex | Knex.Transaction,
  params: {
    tenant: string;
    entraTenantId: string;
    clientId: string;
    lockForUpdate: boolean;
  }
): Promise<{
  linkRows: ActiveContactLinkDbRow[];
  contactById: Map<string, ContactHydrationDbRow>;
  affectedLinks: EntraMappingAffectedLink[];
}> {
  const db = tenantDb(conn, params.tenant);
  const linkQuery = db.table('entra_contact_links').where({
    entra_tenant_id: params.entraTenantId,
    client_id: params.clientId,
  });
  applyActiveOrPendingReconciliationLinkFilter(linkQuery);
  if (typeof linkQuery.orderBy === 'function') {
    linkQuery.orderBy('entra_object_id', 'asc').orderBy('link_id', 'asc');
  }

  const lockedLinkQuery =
    params.lockForUpdate && typeof linkQuery.forUpdate === 'function'
      ? linkQuery.forUpdate()
      : linkQuery;

  const linkRows = (await lockedLinkQuery.select([
    'link_id',
    'contact_name_id',
    'client_id',
    'entra_tenant_id',
    'entra_object_id',
    'is_active',
    'link_status',
    'metadata',
  ])) as ActiveContactLinkDbRow[];

  const contactById = new Map<string, ContactHydrationDbRow>();
  if (linkRows.length > 0) {
    const contactIds = Array.from(new Set(linkRows.map((row) => String(row.contact_name_id))));
    const contactRows = (await db
      .table('contacts')
      .where({ client_id: params.clientId })
      .whereIn('contact_name_id', contactIds)
      .select([
        'contact_name_id',
        'client_id',
        'full_name',
        'email',
        'role',
        'contact_kind',
        'is_inactive',
        'entra_user_principal_name',
        'entra_account_enabled',
        'entra_sync_status_reason',
      ])) as ContactHydrationDbRow[];

    for (const contact of contactRows) {
      contactById.set(String(contact.contact_name_id), contact);
    }
  }

  const affectedLinks: EntraMappingAffectedLink[] = linkRows.map((row) => {
    const contact = contactById.get(String(row.contact_name_id));
    return {
      linkId: String(row.link_id),
      contactNameId: String(row.contact_name_id),
      clientId: String(row.client_id),
      entraTenantId: String(row.entra_tenant_id),
      entraObjectId: String(row.entra_object_id),
      fullName: contact?.full_name ? String(contact.full_name) : null,
      email: contact?.email ? String(contact.email) : null,
      linkStatus: String(row.link_status || 'active'),
    };
  });

  return { linkRows, contactById, affectedLinks };
}

async function clearClientEntraMetadataIfNoRemainingMapping(
  trx: Knex.Transaction,
  params: {
    tenant: string;
    clientId: string;
    entraTenantId: string;
    now: Knex.Raw;
  }
): Promise<void> {
  const db = tenantDb(trx, params.tenant);
  const remainingQuery = db
    .table('entra_client_tenant_mappings as m')
    .where({
      'm.client_id': params.clientId,
      'm.is_active': true,
      'm.mapping_state': 'mapped',
      't.entra_tenant_id': params.entraTenantId,
    })
    .select({ mapping_id: 'm.mapping_id' });
  db.tenantJoin(
    remainingQuery,
    'entra_managed_tenants as t',
    'm.managed_tenant_id',
    't.managed_tenant_id'
  );
  const stillMapped = await remainingQuery.first();

  if (!stillMapped?.mapping_id) {
    await db
      .table('clients')
      .where({
        client_id: params.clientId,
        entra_tenant_id: params.entraTenantId,
      })
      .update({
        entra_tenant_id: null,
        entra_primary_domain: null,
        updated_at: params.now,
      });
  }
}

/**
 * Strictly read-only inspection of live active `entra_contact_links` owned by a
 * specific active mapped row (`mappingId`). Used prior to unmap or remap so
 * callers and S16 confirmation UI can display impacted contacts and choose an
 * explicit reconciliation path.
 */
export async function inspectEntraMappingAffectedLinksWithDb(
  knex: Knex | Knex.Transaction,
  params: InspectEntraMappingAffectedLinksParams
): Promise<InspectEntraMappingAffectedLinksResult> {
  const mappingId = String(params.mappingId || '').trim();
  if (!mappingId) {
    throw new EntraMappingValidationError('mappingId is required.', 'MISSING_MAPPING_ID');
  }
  const requestedManagedTenantId = params.managedTenantId
    ? String(params.managedTenantId).trim() || null
    : null;

  const db = tenantDb(knex, params.tenant);
  const mappingQuery = db
    .table('entra_client_tenant_mappings as m')
    .where({
      'm.mapping_id': mappingId,
      'm.is_active': true,
      'm.mapping_state': 'mapped',
    })
    .whereNotNull('m.client_id')
    .select({
      mapping_id: 'm.mapping_id',
      managed_tenant_id: 'm.managed_tenant_id',
      client_id: 'm.client_id',
      revision: 'm.revision',
      partition_criteria: 'm.partition_criteria',
      deactivate_excluded_contacts: 'm.deactivate_excluded_contacts',
      entra_tenant_id: 't.entra_tenant_id',
    });
  if (requestedManagedTenantId) {
    mappingQuery.andWhere('m.managed_tenant_id', requestedManagedTenantId);
  }
  db.tenantJoin(
    mappingQuery,
    'entra_managed_tenants as t',
    'm.managed_tenant_id',
    't.managed_tenant_id'
  );

  const row = (await mappingQuery.first()) as
    | {
        mapping_id: string;
        managed_tenant_id: string;
        client_id: string;
        revision: unknown;
        partition_criteria: unknown;
        deactivate_excluded_contacts: unknown;
        entra_tenant_id: string;
      }
    | undefined;

  if (!row?.mapping_id || !row.client_id) {
    throw new EntraMappingValidationError(
      `Active mapped Entra mapping "${mappingId}" was not found.`,
      'MAPPING_NOT_FOUND'
    );
  }

  const managedTenantId = String(row.managed_tenant_id);
  const entraTenantId = String(row.entra_tenant_id);
  const clientId = String(row.client_id);

  const siblingCountRow = (await db
    .table('entra_client_tenant_mappings')
    .where({
      managed_tenant_id: managedTenantId,
      is_active: true,
      mapping_state: 'mapped',
    })
    .whereNotNull('client_id')
    .whereNot({ mapping_id: mappingId })
    .count<{ count: string | number }>({ count: 'mapping_id' })
    .first()) as { count?: string | number } | undefined;

  const siblingCount = Number(siblingCountRow?.count ?? 0);

  const { affectedLinks } = await loadActiveLinksAndContacts(knex, {
    tenant: params.tenant,
    entraTenantId,
    clientId,
    lockForUpdate: false,
  });

  return {
    mappingId: String(row.mapping_id),
    managedTenantId,
    entraTenantId,
    clientId,
    revision: normalizeRowRevision(row.revision),
    deactivateExcludedContacts: toNullableBooleanValue(
      row.deactivate_excluded_contacts,
      'deactivate_excluded_contacts'
    ),
    partitionCriteria: decodeEntraMappingPartitionCriteria(row.partition_criteria),
    siblingCount,
    affectedLinkCount: affectedLinks.length,
    affectedLinks,
  };
}

export async function inspectEntraMappingAffectedLinks(
  params: InspectEntraMappingAffectedLinksParams
): Promise<InspectEntraMappingAffectedLinksResult> {
  return runWithTenant(params.tenant, async () => {
    const { knex } = await createTenantKnex();
    return inspectEntraMappingAffectedLinksWithDb(knex, params);
  });
}

function runAtomic<T>(
  knex: Knex | Knex.Transaction,
  fn: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  const maybeTrx = knex as Knex.Transaction;
  if (Boolean(maybeTrx?.isTransaction) && typeof maybeTrx?.transaction === 'function') {
    return withSavepoint(maybeTrx, fn);
  }
  return withTransaction(knex, fn);
}

/**
 * Unmaps a single active Entra client mapping row by `mappingId` inside a
 * serialized directory lock (`entra_managed_tenants FOR UPDATE`).
 *
 * - Refuses to remove a mapping with live active `entra_contact_links` unless
 *   `linkReconciliation` is explicitly supplied (`ORPHANED_LINKS_RECONCILIATION_REQUIRED`).
 * - Never emits a `departure` transition (`disabled_upstream` / `deleted_upstream`).
 * - Leaves all untouched sibling rows (including their explicit `partition_criteria`),
 *   sibling links, and sync runs/settings completely unchanged.
 * - Inserts an active `mapping_state = 'unmapped'` row ONLY when zero active mapped
 *   rows remain for the directory.
 */
export async function unmapEntraMappingWithDb(
  knex: Knex | Knex.Transaction,
  params: UnmapEntraMappingParams
): Promise<UnmapEntraMappingResult> {
  const mappingId = String(params.mappingId || '').trim();
  if (!mappingId) {
    throw new EntraMappingValidationError('mappingId is required.', 'MISSING_MAPPING_ID');
  }

  const requestedManagedTenantId = params.managedTenantId
    ? String(params.managedTenantId).trim() || null
    : null;
  const expectedRevision = normalizeExpectedRevisionInput(params.expectedRevision);
  const linkReconciliation = normalizeUnmapLinkReconciliationInput(params.linkReconciliation);
  const allowSharedDirectoryWrites =
    params.allowSharedDirectoryWrites ?? isEntraSharedDirectoryWritesEnabled();
  const isCallerOwnedTransaction = Boolean((knex as Knex.Transaction)?.isTransaction);

  const transitionsWithPendingEffects = new Set<string>();

  const result = await runAtomic(knex, async (trx) => {
    const db = tenantDb(trx, params.tenant);
    const now = trx.fn.now();

    // 1. Resolve target managed_tenant_id, then serialize on entra_managed_tenants FOR UPDATE.
    const lookupRow = (await db
      .table('entra_client_tenant_mappings')
      .where({
        mapping_id: mappingId,
        is_active: true,
        mapping_state: 'mapped',
      })
      .whereNotNull('client_id')
      .first(['mapping_id', 'managed_tenant_id', 'client_id'])) as
      | { mapping_id: string; managed_tenant_id: string; client_id: string }
      | undefined;

    if (
      !lookupRow?.mapping_id ||
      (requestedManagedTenantId && String(lookupRow.managed_tenant_id) !== requestedManagedTenantId)
    ) {
      throw new EntraMappingValidationError(
        `Active mapped Entra mapping "${mappingId}" was not found.`,
        'MAPPING_NOT_FOUND'
      );
    }

    const targetManagedTenantId = String(lookupRow.managed_tenant_id);

    const managedTenantQuery = db.table('entra_managed_tenants').where({
      managed_tenant_id: targetManagedTenantId,
    });
    const managedTenant = (await (
      typeof managedTenantQuery.forUpdate === 'function'
        ? managedTenantQuery.forUpdate()
        : managedTenantQuery
    ).first(['managed_tenant_id', 'entra_tenant_id', 'primary_domain'])) as
      | ManagedTenantDbRow
      | undefined;

    if (!managedTenant?.managed_tenant_id) {
      throw new EntraMappingValidationError(
        'Managed tenant was not found.',
        'MANAGED_TENANT_NOT_FOUND'
      );
    }

    // 2. Re-load and lock all active mapping rows under lock in canonical mapping_id ASC order.
    const existingActiveQuery = db
      .table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: targetManagedTenantId,
        is_active: true,
      });
    if (typeof existingActiveQuery.orderBy === 'function') {
      existingActiveQuery.orderBy('mapping_id', 'asc');
    }
    const existingActiveRows = (await (
      typeof existingActiveQuery.forUpdate === 'function'
        ? existingActiveQuery.forUpdate()
        : existingActiveQuery
    ).select([
      'mapping_id',
      'managed_tenant_id',
      'client_id',
      'mapping_state',
      'revision',
      'client_portal_entra_provisioning_mode',
      'client_portal_entitlement_group_id',
      'client_portal_entitlement_membership_mode',
      'client_portal_default_role_name',
      'client_portal_workflow_target',
      'client_portal_workflow_config',
    ])) as ActiveMappingDbRow[];

    const sourceMapping = existingActiveRows.find(
      (row) =>
        String(row.mapping_id) === mappingId &&
        row.mapping_state === 'mapped' &&
        Boolean(row.client_id)
    );
    if (!sourceMapping || !sourceMapping.client_id) {
      throw new EntraMappingValidationError(
        `Active mapped Entra mapping "${mappingId}" was not found.`,
        'MAPPING_NOT_FOUND'
      );
    }

    const sourceClientId = String(sourceMapping.client_id);
    const activeMappedRows = existingActiveRows.filter(
      (row) => row.client_id && row.mapping_state === 'mapped'
    );
    const isSharedDirectory = activeMappedRows.length > 1;
    if (isSharedDirectory && !allowSharedDirectoryWrites) {
      throw new EntraMappingValidationError(
        'Shared multi-client Entra directory mappings are not enabled.',
        'SHARED_DIRECTORY_WRITES_DISABLED'
      );
    }
    const currentRevision = normalizeRowRevision(sourceMapping.revision);

    if (expectedRevision !== undefined && expectedRevision !== null) {
      if (expectedRevision !== currentRevision) {
        throw new EntraMappingRevisionConflictError(
          'Mapping was modified by another request. Reload the directory mappings and try again.'
        );
      }
    } else if (isSharedDirectory) {
      throw new EntraMappingValidationError(
        'Shared directory unmap must include expectedRevision for the target mapping.',
        'MISSING_EXPECTED_REVISION'
      );
    }

    // 3. Discover active/pending link identities unlocked, acquire per-identity advisory locks
    //    in deterministic sorted key order (stage 3), then lock entra_contact_links (stage 4).
    const activeLinkIdentities = await loadActiveLinkIdentitiesUnlocked(trx, {
      tenant: params.tenant,
      entraTenantId: managedTenant.entra_tenant_id,
      clientId: sourceClientId,
    });
    if (activeLinkIdentities.length > 0) {
      await lockEntraIdentitiesAdvisoryInTrx(
        trx,
        activeLinkIdentities.map((identity) => ({
          tenantId: params.tenant,
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
        }))
      );
    }

    const { linkRows, contactById, affectedLinks } = await loadActiveLinksAndContacts(trx, {
      tenant: params.tenant,
      entraTenantId: managedTenant.entra_tenant_id,
      clientId: sourceClientId,
      lockForUpdate: true,
    });

    // Reject unmap whenever any locked identity is mid-reconciliation.
    for (const linkRow of linkRows) {
      await assertNotPendingReconciliation(trx, {
        tenantId: params.tenant,
        entraTenantId: managedTenant.entra_tenant_id,
        entraObjectId: String(linkRow.entra_object_id),
        existingLink: {
          link_id: String(linkRow.link_id),
          client_id: String(linkRow.client_id),
          contact_name_id: String(linkRow.contact_name_id),
          is_active: linkRow.is_active !== false,
          link_status: String(linkRow.link_status || 'active'),
          metadata: linkRow.metadata,
        },
      });
    }

    if (affectedLinks.length > 0 && !linkReconciliation) {
      throw new EntraMappingReconciliationRequiredError({
        mappingId,
        managedTenantId: targetManagedTenantId,
        clientId: sourceClientId,
        affectedLinks,
      });
    }

    // 4. Reconcile orphaned links via explicit exclusion semantics (never departure).
    let deactivatedLinks = 0;
    let deactivatedContacts = 0;
    let retainedContacts = 0;
    let preservedManualInactivityCount = 0;
    const transitionIds: string[] = [];
    const deactivatedLinkObjectIds: string[] = [];
    const deactivateContact = linkReconciliation === 'deactivate_links_and_contacts';

    const sourcePortalPolicy =
      deactivateContact && linkRows.length > 0
        ? resolvePortalPolicyForMappingRow(
            sourceMapping,
            await loadTenantSsoPortalDefaults(trx, params.tenant)
          )
        : null;

    if (linkRows.length > 0 && linkReconciliation) {
      for (const linkRow of linkRows) {
        const contact = contactById.get(String(linkRow.contact_name_id));
        const hydratedUser = hydrateSyncUserFromLinkAndContact(linkRow, contact);
        const outcome = await applyEntraMappingRetirementLinkExclusionInTrx(trx, {
          tenantId: params.tenant,
          managedTenantId: targetManagedTenantId,
          clientId: sourceClientId,
          mappingId,
          linkId: String(linkRow.link_id),
          contactNameId: String(linkRow.contact_name_id),
          entraTenantId: managedTenant.entra_tenant_id,
          entraObjectId: String(linkRow.entra_object_id),
          reason: 'mapping_unmapped',
          deactivateContact,
          user: hydratedUser,
          sourcePortalPolicy,
          effectRegistry: params.effectRegistry,
          skipQueueDiscrepancyCleanup: true,
        });
        if (outcome.linkDeactivated) {
          deactivatedLinks += 1;
          deactivatedLinkObjectIds.push(String(linkRow.entra_object_id));
        }
        if (outcome.contactDeactivated) {
          deactivatedContacts += 1;
        } else if (!deactivateContact) {
          retainedContacts += 1;
        }
        if (outcome.preservedManualInactivity) {
          preservedManualInactivityCount += 1;
        }
        if (outcome.transitionId) {
          transitionIds.push(outcome.transitionId);
          if (outcome.pendingEffectIds.length > 0) {
            transitionsWithPendingEffects.add(outcome.transitionId);
          }
        }
      }
    }

    // 5. Deactivate ONLY the selected mapping row; leave all siblings byte-for-byte untouched.
    await db
      .table('entra_client_tenant_mappings')
      .where({
        mapping_id: mappingId,
        is_active: true,
      })
      .update({
        is_active: false,
        updated_at: now,
      });

    const remainingMappedCount = activeMappedRows.filter(
      (row) => String(row.mapping_id) !== mappingId
    ).length;

    let unassignedMappingId: string | null = null;
    if (remainingMappedCount === 0) {
      const existingUnassignedIds = existingActiveRows
        .filter((row) => !row.client_id)
        .map((row) => String(row.mapping_id));
      if (existingUnassignedIds.length > 0) {
        await db
          .table('entra_client_tenant_mappings')
          .whereIn('mapping_id', existingUnassignedIds)
          .update({
            is_active: false,
            updated_at: now,
          });
      }

      const maxExistingRevision = existingActiveRows.reduce(
        (max, row) => Math.max(max, normalizeRowRevision(row.revision)),
        0
      );
      unassignedMappingId = randomUUID();
      await db.table('entra_client_tenant_mappings').insert({
        mapping_id: unassignedMappingId,
        tenant: params.tenant,
        managed_tenant_id: targetManagedTenantId,
        client_id: null,
        mapping_state: 'unmapped',
        confidence_score: null,
        partition_criteria: null,
        deactivate_excluded_contacts: null,
        revision: maxExistingRevision + 1,
        is_active: true,
        decided_by: params.userId,
        decided_at: now,
        created_at: now,
        updated_at: now,
      });
    }

    // 6. Clear clients Entra linkage ONLY for the unmapped client when no other
    //    active mapping still points to the same entra_tenant_id.
    await clearClientEntraMetadataIfNoRemainingMapping(trx, {
      tenant: params.tenant,
      clientId: sourceClientId,
      entraTenantId: managedTenant.entra_tenant_id,
      now,
    });

    // 7. Acquire and clear open retained-exclusion queue rows ONCE across the
    //    transaction in strictly ascending queue_item_id order (canonical lock order step 5).
    if (deactivateContact && deactivatedLinkObjectIds.length > 0) {
      await clearExcludedContactRetainedDiscrepanciesBatchWithDb(trx, {
        tenantId: params.tenant,
        entraTenantId: managedTenant.entra_tenant_id,
        targets: deactivatedLinkObjectIds.map((entraObjectId) => ({
          clientId: sourceClientId,
          entraObjectId,
        })),
        clearedReason: 'mapping_unmapped',
      });
    }

    return {
      mappingId,
      managedTenantId: targetManagedTenantId,
      entraTenantId: managedTenant.entra_tenant_id,
      clientId: sourceClientId,
      status: 'unmapped' as const,
      remainingActiveMappingCount: remainingMappedCount,
      unassignedMappingId,
      linkReconciliation: linkReconciliation ?? null,
      reconciledLinks: {
        affectedLinkCount: affectedLinks.length,
        deactivatedLinks,
        deactivatedContacts,
        retainedContacts,
        preservedManualInactivityCount,
        transitionIds,
      },
    };
  });

  if (
    !isCallerOwnedTransaction &&
    !params.skipEffectDrain &&
    transitionsWithPendingEffects.size > 0
  ) {
    for (const transitionId of transitionsWithPendingEffects) {
      try {
        await drainAllPendingEntraTransitionEffectsWithDb(knex as Knex, {
          tenantId: params.tenant,
          managedTenantId: result.managedTenantId,
          entraTenantId: result.entraTenantId,
          transitionId,
          registry: params.effectRegistry,
          ignoreBackoff: true,
        });
      } catch (drainError: unknown) {
        logger.warn('Post-commit Entra transition effect drain failed after mapping unmap', {
          tenantId: params.tenant,
          managedTenantId: result.managedTenantId,
          mappingId: result.mappingId,
          transitionId,
          error: drainError instanceof Error ? drainError.message : String(drainError),
        });
      }
    }
  }

  return result;
}

export async function unmapEntraMapping(
  params: UnmapEntraMappingParams
): Promise<UnmapEntraMappingResult> {
  return runWithTenant(params.tenant, async () => {
    const { knex } = await createTenantKnex();
    return unmapEntraMappingWithDb(knex, params);
  });
}

/**
 * Retargets a single active Entra client mapping row (`mappingId`) to a new
 * `targetClientId` inside a serialized directory lock (`entra_managed_tenants FOR UPDATE`).
 *
 * - Runs optional external `validateDirectoryGroups` strictly OUTSIDE the DB transaction.
 * - Retires the old `mapping_id` (`is_active = false`) and inserts a fresh active
 *   `mapping_id` with bumped revision so obsolete reconciliation queue items fail with
 *   `OBSOLETE_MAPPING`.
 * - Refuses to retarget a mapping with live links unless `linkReconciliation` is
 *   explicitly supplied (`ORPHANED_LINKS_RECONCILIATION_REQUIRED`).
 * - Reconciles live links through S7's transfer or exclusion semantics (never departure).
 * - Leaves all untouched sibling rows, their settings/links, and sync jobs intact.
 */
export async function remapEntraMappingWithDb(
  knex: Knex | Knex.Transaction,
  params: RemapEntraMappingParams
): Promise<RemapEntraMappingResult> {
  const mappingId = String(params.mappingId || '').trim();
  if (!mappingId) {
    throw new EntraMappingValidationError('mappingId is required.', 'MISSING_MAPPING_ID');
  }
  const targetClientId = String(params.targetClientId || '').trim();
  if (!targetClientId) {
    throw new EntraMappingValidationError('targetClientId is required.', 'MISSING_CLIENT_ID');
  }

  const requestedManagedTenantId = params.managedTenantId
    ? String(params.managedTenantId).trim() || null
    : null;
  const expectedRevision = normalizeExpectedRevisionInput(params.expectedRevision);
  const partitionCriteriaOverride = normalizePartitionCriteriaInput(params.partitionCriteria);
  const deactivateExcludedContactsOverride = normalizeDeactivateExcludedContactsInput(
    params.deactivateExcludedContacts
  );
  const entitlementMembershipModeOverride = validateEntitlementMembershipModeInput(
    params.clientPortalEntitlementMembershipMode
  );
  const provisioningModeOverride = normalizeProvisioningModeInput(
    params.clientPortalEntraProvisioningMode
  );
  const entitlementGroupIdOverride =
    params.clientPortalEntitlementGroupId === undefined
      ? undefined
      : params.clientPortalEntitlementGroupId
        ? String(params.clientPortalEntitlementGroupId).trim() || null
        : null;
  const defaultRoleNameOverride =
    params.clientPortalDefaultRoleName === undefined
      ? undefined
      : params.clientPortalDefaultRoleName === null
        ? null
        : String(params.clientPortalDefaultRoleName || '').trim() || null;
  const workflowTargetOverride =
    params.clientPortalWorkflowTarget === undefined
      ? undefined
      : params.clientPortalWorkflowTarget === null
        ? null
        : String(params.clientPortalWorkflowTarget || '').trim() || null;
  const workflowConfigOverride = normalizeWorkflowConfigInput(params.clientPortalWorkflowConfig);
  const linkReconciliation = normalizeRemapLinkReconciliationInput(params.linkReconciliation);
  const allowSharedDirectoryWrites =
    params.allowSharedDirectoryWrites ?? isEntraSharedDirectoryWritesEnabled();
  const isCallerOwnedTransaction = Boolean((knex as Knex.Transaction)?.isTransaction);

  // External directory group validation & destination portal entitlement resolution
  // run strictly OUTSIDE the write transaction so network calls to Graph/CIPP never
  // hold database locks.
  let preResolvedEntitlement: {
    groupId: string;
    membershipMode: 'direct' | 'transitive';
    membershipByNormalizedObjectId: Map<string, boolean>;
  } | null = null;

  const needsExternalPreflight =
    Boolean(params.validateDirectoryGroups) ||
    (linkReconciliation === 'transfer_to_target' &&
      Boolean(params.resolveDestinationPortalEntitlement));

  if (needsExternalPreflight) {
    const readDb = tenantDb(knex, params.tenant);
    const previewQuery = readDb
      .table('entra_client_tenant_mappings as m')
      .where({
        'm.mapping_id': mappingId,
        'm.is_active': true,
        'm.mapping_state': 'mapped',
      })
      .whereNotNull('m.client_id')
      .select({
        mapping_id: 'm.mapping_id',
        managed_tenant_id: 'm.managed_tenant_id',
        client_id: 'm.client_id',
        partition_criteria: 'm.partition_criteria',
        client_portal_entra_provisioning_mode: 'm.client_portal_entra_provisioning_mode',
        client_portal_entitlement_group_id: 'm.client_portal_entitlement_group_id',
        client_portal_entitlement_membership_mode: 'm.client_portal_entitlement_membership_mode',
        client_portal_default_role_name: 'm.client_portal_default_role_name',
        client_portal_workflow_target: 'm.client_portal_workflow_target',
        client_portal_workflow_config: 'm.client_portal_workflow_config',
        entra_tenant_id: 't.entra_tenant_id',
      });
    if (requestedManagedTenantId) {
      previewQuery.andWhere('m.managed_tenant_id', requestedManagedTenantId);
    }
    readDb.tenantJoin(
      previewQuery,
      'entra_managed_tenants as t',
      'm.managed_tenant_id',
      't.managed_tenant_id'
    );

    const previewRow = (await previewQuery.first()) as
      | (ActiveMappingDbRow & { entra_tenant_id: string })
      | undefined;

    if (!previewRow?.mapping_id) {
      throw new EntraMappingValidationError(
        `Active mapped Entra mapping "${mappingId}" was not found.`,
        'MAPPING_NOT_FOUND'
      );
    }

    if (previewRow.client_id && String(previewRow.client_id) === targetClientId) {
      throw new EntraMappingValidationError(
        'Target client must differ from the current mapped client.',
        'SAME_CLIENT'
      );
    }

    const previewPortalFields = resolveCarriedForwardPortalFields(
      {
        clientPortalEntraProvisioningMode: provisioningModeOverride,
        clientPortalEntitlementGroupId: entitlementGroupIdOverride,
        clientPortalEntitlementMembershipMode: entitlementMembershipModeOverride,
        clientPortalDefaultRoleName: defaultRoleNameOverride,
        clientPortalWorkflowTarget: workflowTargetOverride,
        clientPortalWorkflowConfig: workflowConfigOverride,
      },
      previewRow
    );

    if (params.validateDirectoryGroups) {
      const effectiveCriteria =
        partitionCriteriaOverride !== undefined
          ? partitionCriteriaOverride
          : decodeEntraMappingPartitionCriteria(previewRow.partition_criteria);

      const uniquePartitionGroups = dedupeGroupIds(effectiveCriteria?.groupIds ?? []);
      const uniqueEntitlementGroups = dedupeGroupIds(
        previewPortalFields.clientPortalEntitlementGroupId
          ? [previewPortalFields.clientPortalEntitlementGroupId]
          : []
      );

      if (uniquePartitionGroups.length > 0 || uniqueEntitlementGroups.length > 0) {
        await params.validateDirectoryGroups({
          tenant: params.tenant,
          managedTenantId: String(previewRow.managed_tenant_id),
          entraTenantId: String(previewRow.entra_tenant_id),
          partitionGroupIds: uniquePartitionGroups,
          entitlementGroupIds: uniqueEntitlementGroups,
        });
      }
    }

    if (
      linkReconciliation === 'transfer_to_target' &&
      params.resolveDestinationPortalEntitlement &&
      previewRow.client_id
    ) {
      const ssoDefaults = await loadTenantSsoPortalDefaults(knex, params.tenant);
      const previewDestinationPolicy = resolveMappingClientPortalPolicy(
        {
          provisioningModeOverride: previewPortalFields.clientPortalEntraProvisioningMode,
          entitlementGroupId: previewPortalFields.clientPortalEntitlementGroupId,
          entitlementMembershipMode: previewPortalFields.clientPortalEntitlementMembershipMode,
          defaultRoleNameOverride: previewPortalFields.clientPortalDefaultRoleName,
          workflowTarget: previewPortalFields.clientPortalWorkflowTarget,
          workflowConfig: previewPortalFields.clientPortalWorkflowConfig,
        },
        ssoDefaults
      );

      if (
        previewDestinationPolicy.provisioningMode !== 'disabled' &&
        previewDestinationPolicy.entitlementGroupId
      ) {
        const candidateIdentities = await loadActiveLinkIdentitiesUnlocked(knex, {
          tenant: params.tenant,
          entraTenantId: String(previewRow.entra_tenant_id),
          clientId: String(previewRow.client_id),
        });
        const entraObjectIds = Array.from(
          new Set(candidateIdentities.map((identity) => identity.entraObjectId))
        );
        if (entraObjectIds.length > 0) {
          const resolved = await params.resolveDestinationPortalEntitlement({
            tenant: params.tenant,
            managedTenantId: String(previewRow.managed_tenant_id),
            entraTenantId: String(previewRow.entra_tenant_id),
            entitlementGroupId: previewDestinationPolicy.entitlementGroupId,
            membershipMode: previewDestinationPolicy.entitlementMembershipMode,
            entraObjectIds,
          });
          const membershipMap = new Map<string, boolean>();
          if (resolved instanceof Set) {
            const normalizedMembers = new Set<string>();
            for (const memberId of resolved) {
              const key = normalizeEntraId(memberId) ?? memberId.trim().toLowerCase();
              if (key) {
                normalizedMembers.add(key);
              }
            }
            for (const objId of entraObjectIds) {
              const key = normalizeEntraId(objId) ?? objId.trim().toLowerCase();
              if (key) {
                membershipMap.set(key, normalizedMembers.has(key));
              }
            }
          } else {
            for (const [objId, isMember] of resolved.entries()) {
              const key = normalizeEntraId(objId) ?? objId.trim().toLowerCase();
              if (key) {
                membershipMap.set(key, Boolean(isMember));
              }
            }
          }
          preResolvedEntitlement = {
            groupId: previewDestinationPolicy.entitlementGroupId,
            membershipMode: previewDestinationPolicy.entitlementMembershipMode,
            membershipByNormalizedObjectId: membershipMap,
          };
        }
      }
    }
  }

  const transitionsWithPendingEffects = new Set<string>();

  const result = await runAtomic(knex, async (trx) => {
    const db = tenantDb(trx, params.tenant);
    const now = trx.fn.now();

    // 1. Resolve target managed_tenant_id and lock entra_managed_tenants FOR UPDATE.
    const lookupRow = (await db
      .table('entra_client_tenant_mappings')
      .where({
        mapping_id: mappingId,
        is_active: true,
        mapping_state: 'mapped',
      })
      .whereNotNull('client_id')
      .first(['mapping_id', 'managed_tenant_id', 'client_id'])) as
      | { mapping_id: string; managed_tenant_id: string; client_id: string }
      | undefined;

    if (
      !lookupRow?.mapping_id ||
      (requestedManagedTenantId && String(lookupRow.managed_tenant_id) !== requestedManagedTenantId)
    ) {
      throw new EntraMappingValidationError(
        `Active mapped Entra mapping "${mappingId}" was not found.`,
        'MAPPING_NOT_FOUND'
      );
    }

    const targetManagedTenantId = String(lookupRow.managed_tenant_id);

    const managedTenantQuery = db.table('entra_managed_tenants').where({
      managed_tenant_id: targetManagedTenantId,
    });
    const managedTenant = (await (
      typeof managedTenantQuery.forUpdate === 'function'
        ? managedTenantQuery.forUpdate()
        : managedTenantQuery
    ).first(['managed_tenant_id', 'entra_tenant_id', 'primary_domain'])) as
      | ManagedTenantDbRow
      | undefined;

    if (!managedTenant?.managed_tenant_id) {
      throw new EntraMappingValidationError(
        'Managed tenant was not found.',
        'MANAGED_TENANT_NOT_FOUND'
      );
    }

    // 2. Verify targetClientId belongs to this PSA tenant.
    const targetClient = (await db
      .table('clients')
      .where({ client_id: targetClientId })
      .first(['client_id'])) as { client_id?: string } | undefined;

    if (!targetClient?.client_id) {
      throw new EntraMappingValidationError(
        'Selected client does not belong to this workspace.',
        'CLIENT_NOT_FOUND'
      );
    }

    // 3. Re-load and lock all active mapping rows in canonical mapping_id ASC order and validate sibling invariants.
    const existingActiveQuery = db
      .table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: targetManagedTenantId,
        is_active: true,
      });
    if (typeof existingActiveQuery.orderBy === 'function') {
      existingActiveQuery.orderBy('mapping_id', 'asc');
    }
    const existingActiveRows = (await (
      typeof existingActiveQuery.forUpdate === 'function'
        ? existingActiveQuery.forUpdate()
        : existingActiveQuery
    ).select([
      'mapping_id',
      'managed_tenant_id',
      'client_id',
      'mapping_state',
      'confidence_score',
      'partition_criteria',
      'deactivate_excluded_contacts',
      'revision',
      'client_portal_entra_provisioning_mode',
      'client_portal_entitlement_group_id',
      'client_portal_entitlement_membership_mode',
      'client_portal_default_role_name',
      'client_portal_workflow_target',
      'client_portal_workflow_config',
    ])) as ActiveMappingDbRow[];

    const sourceMapping = existingActiveRows.find(
      (row) =>
        String(row.mapping_id) === mappingId &&
        row.mapping_state === 'mapped' &&
        Boolean(row.client_id)
    );
    if (!sourceMapping || !sourceMapping.client_id) {
      throw new EntraMappingValidationError(
        `Active mapped Entra mapping "${mappingId}" was not found.`,
        'MAPPING_NOT_FOUND'
      );
    }

    const sourceClientId = String(sourceMapping.client_id);
    if (targetClientId === sourceClientId) {
      throw new EntraMappingValidationError(
        'Target client must differ from the current mapped client.',
        'SAME_CLIENT'
      );
    }

    const existingActiveMapped = existingActiveRows.filter(
      (row) => row.client_id && row.mapping_state === 'mapped'
    );
    const untouchedSiblings = existingActiveMapped.filter(
      (row) => String(row.mapping_id) !== mappingId
    );

    if (untouchedSiblings.some((row) => String(row.client_id) === targetClientId)) {
      throw new EntraMappingValidationError(
        `Client "${targetClientId}" is already actively mapped to this managed directory.`,
        'DUPLICATE_CLIENT'
      );
    }

    const isSharedDirectory = existingActiveMapped.length > 1;
    if (isSharedDirectory && !allowSharedDirectoryWrites) {
      throw new EntraMappingValidationError(
        'Shared multi-client Entra directory mappings are not enabled.',
        'SHARED_DIRECTORY_WRITES_DISABLED'
      );
    }

    const currentRevision = normalizeRowRevision(sourceMapping.revision);
    if (expectedRevision !== undefined && expectedRevision !== null) {
      if (expectedRevision !== currentRevision) {
        throw new EntraMappingRevisionConflictError(
          'Mapping was modified by another request. Reload the directory mappings and try again.'
        );
      }
    } else if (isSharedDirectory) {
      throw new EntraMappingValidationError(
        'Shared directory remap must include expectedRevision for the target mapping.',
        'MISSING_EXPECTED_REVISION'
      );
    }

    const effectivePartitionCriteria =
      partitionCriteriaOverride !== undefined
        ? partitionCriteriaOverride
        : decodeEntraMappingPartitionCriteria(sourceMapping.partition_criteria);

    const effectiveDeactivateExcludedContacts =
      deactivateExcludedContactsOverride !== undefined
        ? deactivateExcludedContactsOverride
        : toNullableBooleanValue(
            sourceMapping.deactivate_excluded_contacts,
            'deactivate_excluded_contacts'
          );

    const effectiveConfidenceScore =
      typeof sourceMapping.confidence_score === 'number'
        ? sourceMapping.confidence_score
        : sourceMapping.confidence_score !== null &&
            sourceMapping.confidence_score !== undefined &&
            Number.isFinite(Number(sourceMapping.confidence_score))
          ? Number(sourceMapping.confidence_score)
          : null;

    const portalFields = resolveCarriedForwardPortalFields(
      {
        clientPortalEntraProvisioningMode: provisioningModeOverride,
        clientPortalEntitlementGroupId: entitlementGroupIdOverride,
        clientPortalEntitlementMembershipMode: entitlementMembershipModeOverride,
        clientPortalDefaultRoleName: defaultRoleNameOverride,
        clientPortalWorkflowTarget: workflowTargetOverride,
        clientPortalWorkflowConfig: workflowConfigOverride,
      },
      sourceMapping
    );

    // Every active row in a shared directory (both the retargeted row and every
    // untouched sibling) must have at least one positive partition selector.
    if (isSharedDirectory) {
      if (!hasPositivePartitionSelector(effectivePartitionCriteria)) {
        throw new EntraMappingValidationError(
          'Every client in a shared Entra directory must configure at least one positive partition selector (security or Microsoft 365 group, email domain, or UPN suffix).',
          'MISSING_POSITIVE_SELECTOR'
        );
      }
      for (const sibling of untouchedSiblings) {
        const siblingCriteria = decodeEntraMappingPartitionCriteria(sibling.partition_criteria);
        if (!hasPositivePartitionSelector(siblingCriteria)) {
          throw new EntraMappingValidationError(
            'Every client in a shared Entra directory must configure at least one positive partition selector (security or Microsoft 365 group, email domain, or UPN suffix).',
            'MISSING_POSITIVE_SELECTOR'
          );
        }
      }
    }

    // 4. Discover active link identities unlocked, acquire per-identity advisory locks
    //    in deterministic sorted key order (stage 3), then lock entra_contact_links (stage 4).
    const activeLinkIdentities = await loadActiveLinkIdentitiesUnlocked(trx, {
      tenant: params.tenant,
      entraTenantId: managedTenant.entra_tenant_id,
      clientId: sourceClientId,
    });
    if (activeLinkIdentities.length > 0) {
      await lockEntraIdentitiesAdvisoryInTrx(
        trx,
        activeLinkIdentities.map((identity) => ({
          tenantId: params.tenant,
          entraTenantId: identity.entraTenantId,
          entraObjectId: identity.entraObjectId,
        }))
      );
    }

    const { linkRows, contactById, affectedLinks } = await loadActiveLinksAndContacts(trx, {
      tenant: params.tenant,
      entraTenantId: managedTenant.entra_tenant_id,
      clientId: sourceClientId,
      lockForUpdate: true,
    });

    // Reject remap whenever any locked identity is mid-reconciliation.
    for (const linkRow of linkRows) {
      await assertNotPendingReconciliation(trx, {
        tenantId: params.tenant,
        entraTenantId: managedTenant.entra_tenant_id,
        entraObjectId: String(linkRow.entra_object_id),
        existingLink: {
          link_id: String(linkRow.link_id),
          client_id: String(linkRow.client_id),
          contact_name_id: String(linkRow.contact_name_id),
          is_active: linkRow.is_active !== false,
          link_status: String(linkRow.link_status || 'active'),
          metadata: linkRow.metadata,
        },
      });
    }

    if (affectedLinks.length > 0 && !linkReconciliation) {
      throw new EntraMappingReconciliationRequiredError({
        mappingId,
        managedTenantId: targetManagedTenantId,
        clientId: sourceClientId,
        affectedLinks,
      });
    }

    // 4b. When transferring links to targetClientId, preflight EVERY link read-only under
    //     the directory + link locks BEFORE retiring mappingId, inserting newMappingId, or
    //     mutating clients. Ambiguous matches (2+ local email matches in targetClientId with
    //     no prior verified history), FOREIGN_OWNER destination conflicts, or missing email
    //     reject the entire remap atomically so zero active links are ever left on a retired
    //     mapping.
    const hydratedTransfers: Array<{ linkRow: ActiveContactLinkDbRow; hydratedUser: EntraSyncUser }> =
      [];
    if (linkRows.length > 0 && linkReconciliation === 'transfer_to_target') {
      const ambiguousLinks: EntraMappingAmbiguousTransferItem[] = [];
      for (const linkRow of linkRows) {
        const contact = contactById.get(String(linkRow.contact_name_id));
        const hydratedUser = hydrateSyncUserFromLinkAndContact(linkRow, contact);
        hydratedTransfers.push({ linkRow, hydratedUser });

        const preflight = await preflightEntraContactTransferDestinationInTrx(trx, {
          tenantId: params.tenant,
          toClientId: targetClientId,
          user: hydratedUser,
          actualLinkId: String(linkRow.link_id),
        });

        if (preflight.status === 'ambiguous') {
          ambiguousLinks.push({
            linkId: String(linkRow.link_id),
            contactNameId: String(linkRow.contact_name_id),
            entraTenantId: String(linkRow.entra_tenant_id),
            entraObjectId: String(linkRow.entra_object_id),
            fullName: contact?.full_name ? String(contact.full_name) : hydratedUser.displayName,
            email: contact?.email ? String(contact.email) : hydratedUser.email,
            candidates: preflight.candidates,
          });
        }
      }

      if (ambiguousLinks.length > 0) {
        throw new EntraMappingTransferAmbiguousError({
          mappingId,
          managedTenantId: targetManagedTenantId,
          sourceClientId,
          targetClientId,
          ambiguousLinks,
        });
      }
    }

    // 5. Retire old mapping_id and insert a fresh active mapping_id for targetClientId.
    const maxExistingRevision = existingActiveRows.reduce(
      (max, row) => Math.max(max, normalizeRowRevision(row.revision)),
      0
    );
    const nextRevision = maxExistingRevision + 1;
    const newMappingId = randomUUID();

    await db
      .table('entra_client_tenant_mappings')
      .where({
        mapping_id: mappingId,
        is_active: true,
      })
      .update({
        is_active: false,
        updated_at: now,
      });

    const existingUnassignedIds = existingActiveRows
      .filter((row) => !row.client_id)
      .map((row) => String(row.mapping_id));
    if (existingUnassignedIds.length > 0) {
      await db
        .table('entra_client_tenant_mappings')
        .whereIn('mapping_id', existingUnassignedIds)
        .update({
          is_active: false,
          updated_at: now,
        });
    }

    await db.table('entra_client_tenant_mappings').insert({
      mapping_id: newMappingId,
      tenant: params.tenant,
      managed_tenant_id: targetManagedTenantId,
      client_id: targetClientId,
      mapping_state: 'mapped',
      confidence_score: effectiveConfidenceScore,
      partition_criteria: encodeEntraMappingPartitionCriteria(effectivePartitionCriteria),
      deactivate_excluded_contacts: effectiveDeactivateExcludedContacts,
      revision: nextRevision,
      client_portal_entra_provisioning_mode: portalFields.clientPortalEntraProvisioningMode,
      client_portal_entitlement_group_id: portalFields.clientPortalEntitlementGroupId,
      client_portal_entitlement_membership_mode:
        portalFields.clientPortalEntitlementMembershipMode,
      client_portal_default_role_name: portalFields.clientPortalDefaultRoleName,
      client_portal_workflow_target: portalFields.clientPortalWorkflowTarget,
      client_portal_workflow_config: portalFields.clientPortalWorkflowConfig
        ? JSON.stringify(portalFields.clientPortalWorkflowConfig)
        : null,
      is_active: true,
      decided_by: params.userId,
      decided_at: now,
      created_at: now,
      updated_at: now,
    });

    // 6. Update clients metadata for target and source only (never touch siblings).
    await db
      .table('clients')
      .where({ client_id: targetClientId })
      .update({
        entra_tenant_id: managedTenant.entra_tenant_id,
        entra_primary_domain: managedTenant.primary_domain || null,
        updated_at: now,
      });

    await clearClientEntraMetadataIfNoRemainingMapping(trx, {
      tenant: params.tenant,
      clientId: sourceClientId,
      entraTenantId: managedTenant.entra_tenant_id,
      now,
    });

    // 7. Reconcile affected links through S7 transfer or exclusion semantics (never departure).
    const transferredItems: EntraContactTransferAppliedResult[] = [];
    const ambiguousItems: EntraContactTransferAmbiguousResult[] = [];
    let deactivatedLinks = 0;
    let deactivatedContacts = 0;
    let retainedContacts = 0;
    let preservedManualInactivityCount = 0;
    const transitionIds: string[] = [];

    if (linkRows.length > 0 && linkReconciliation) {
      const ssoDefaults = await loadTenantSsoPortalDefaults(trx, params.tenant);
      const sourcePortalPolicy = resolvePortalPolicyForMappingRow(sourceMapping, ssoDefaults);
      const destinationPortalPolicy = resolveMappingClientPortalPolicy(
        {
          provisioningModeOverride: portalFields.clientPortalEntraProvisioningMode,
          entitlementGroupId: portalFields.clientPortalEntitlementGroupId,
          entitlementMembershipMode: portalFields.clientPortalEntitlementMembershipMode,
          defaultRoleNameOverride: portalFields.clientPortalDefaultRoleName,
          workflowTarget: portalFields.clientPortalWorkflowTarget,
          workflowConfig: portalFields.clientPortalWorkflowConfig,
        },
        ssoDefaults
      );

      if (linkReconciliation === 'transfer_to_target') {
        const transferredObjectIds: string[] = [];
        for (const { linkRow, hydratedUser } of hydratedTransfers) {
          const contact = contactById.get(String(linkRow.contact_name_id));
          const normalizedObjectKey =
            normalizeEntraId(hydratedUser.entraObjectId) ??
            hydratedUser.entraObjectId.trim().toLowerCase();
          const hasMatchingPreResolvedEntitlement =
            preResolvedEntitlement !== null &&
            destinationPortalPolicy.entitlementGroupId !== null &&
            normalizeEntraId(preResolvedEntitlement.groupId) ===
              normalizeEntraId(destinationPortalPolicy.entitlementGroupId) &&
            preResolvedEntitlement.membershipMode ===
              destinationPortalPolicy.entitlementMembershipMode &&
            preResolvedEntitlement.membershipByNormalizedObjectId.has(normalizedObjectKey);

          const transferUser: EntraSyncUser = hasMatchingPreResolvedEntitlement
            ? {
                ...hydratedUser,
                clientPortalEntitlement: {
                  groupId: destinationPortalPolicy.entitlementGroupId,
                  membershipMode: destinationPortalPolicy.entitlementMembershipMode,
                  isMember:
                    preResolvedEntitlement!.membershipByNormalizedObjectId.get(
                      normalizedObjectKey
                    ) ?? false,
                },
              }
            : hydratedUser;

          const transferResult = await executeEntraContactTransferWithDb(trx, {
            tenantId: params.tenant,
            managedTenantId: targetManagedTenantId,
            fromClientId: sourceClientId,
            fromContactNameId: String(linkRow.contact_name_id),
            fromLinkId: String(linkRow.link_id),
            fromMappingId: mappingId,
            toClientId: targetClientId,
            toMappingId: newMappingId,
            expectedToMappingRevision: nextRevision,
            user: transferUser,
            sourcePortalPolicy,
            destinationPortalPolicy,
            effectRegistry: params.effectRegistry,
            skipQueueDiscrepancyCleanup: true,
          });

          if (transferResult.action !== 'transferred') {
            // Belt-and-suspenders guard: abort the remap transaction so an active link
            // can never be left stranded on a retired mapping client.
            throw new EntraMappingTransferAmbiguousError({
              mappingId,
              managedTenantId: targetManagedTenantId,
              sourceClientId,
              targetClientId,
              ambiguousLinks: [
                {
                  linkId: String(linkRow.link_id),
                  contactNameId: String(linkRow.contact_name_id),
                  entraTenantId: String(linkRow.entra_tenant_id),
                  entraObjectId: String(linkRow.entra_object_id),
                  fullName: contact?.full_name ? String(contact.full_name) : hydratedUser.displayName,
                  email: contact?.email ? String(contact.email) : hydratedUser.email,
                  candidates: transferResult.candidates,
                },
              ],
            });
          }

          transferredItems.push(transferResult);
          transferredObjectIds.push(hydratedUser.entraObjectId);
          transitionIds.push(transferResult.transitionId);
          if (transferResult.pendingEffectIds.length > 0) {
            transitionsWithPendingEffects.add(transferResult.transitionId);
          }
          if (transferResult.sourceDeactivated) {
            deactivatedContacts += 1;
          } else {
            retainedContacts += 1;
          }
        }

        // Lock and clear open retained-exclusion queue rows ONCE across all transferred
        // links and both participating clients in strictly ascending queue_item_id order.
        if (transferredObjectIds.length > 0) {
          const batchTargets = transferredObjectIds.flatMap((entraObjectId) => [
            { clientId: sourceClientId, entraObjectId },
            { clientId: targetClientId, entraObjectId },
          ]);
          await clearExcludedContactRetainedDiscrepanciesBatchWithDb(trx, {
            tenantId: params.tenant,
            entraTenantId: managedTenant.entra_tenant_id,
            targets: batchTargets,
            clearedReason: 'transferred',
          });
        }
      } else {
        const deactivateContact = linkReconciliation === 'deactivate_links_and_contacts';
        const deactivatedLinkObjectIds: string[] = [];
        for (const linkRow of linkRows) {
          const contact = contactById.get(String(linkRow.contact_name_id));
          const hydratedUser = hydrateSyncUserFromLinkAndContact(linkRow, contact);
          const outcome = await applyEntraMappingRetirementLinkExclusionInTrx(trx, {
            tenantId: params.tenant,
            managedTenantId: targetManagedTenantId,
            clientId: sourceClientId,
            mappingId,
            linkId: String(linkRow.link_id),
            contactNameId: String(linkRow.contact_name_id),
            entraTenantId: managedTenant.entra_tenant_id,
            entraObjectId: String(linkRow.entra_object_id),
            reason: 'mapping_remapped',
            deactivateContact,
            user: hydratedUser,
            sourcePortalPolicy,
            effectRegistry: params.effectRegistry,
            skipQueueDiscrepancyCleanup: true,
          });
          if (outcome.linkDeactivated) {
            deactivatedLinks += 1;
            deactivatedLinkObjectIds.push(String(linkRow.entra_object_id));
          }
          if (outcome.contactDeactivated) {
            deactivatedContacts += 1;
          } else if (!deactivateContact) {
            retainedContacts += 1;
          }
          if (outcome.preservedManualInactivity) {
            preservedManualInactivityCount += 1;
          }
          if (outcome.transitionId) {
            transitionIds.push(outcome.transitionId);
            if (outcome.pendingEffectIds.length > 0) {
              transitionsWithPendingEffects.add(outcome.transitionId);
            }
          }
        }

        // Lock and clear open retained-exclusion queue rows ONCE across all deactivated
        // links in strictly ascending queue_item_id order (canonical lock order step 5).
        if (deactivateContact && deactivatedLinkObjectIds.length > 0) {
          await clearExcludedContactRetainedDiscrepanciesBatchWithDb(trx, {
            tenantId: params.tenant,
            entraTenantId: managedTenant.entra_tenant_id,
            targets: deactivatedLinkObjectIds.map((entraObjectId) => ({
              clientId: sourceClientId,
              entraObjectId,
            })),
            clearedReason: 'mapping_remapped',
          });
        }
      }
    }

    return {
      retiredMappingId: mappingId,
      mappingId: newMappingId,
      managedTenantId: targetManagedTenantId,
      entraTenantId: managedTenant.entra_tenant_id,
      sourceClientId,
      targetClientId,
      revision: nextRevision,
      partitionCriteria: effectivePartitionCriteria,
      deactivateExcludedContacts: effectiveDeactivateExcludedContacts,
      status: 'remapped' as const,
      linkReconciliation: linkReconciliation ?? null,
      reconciledLinks: {
        affectedLinkCount: affectedLinks.length,
        transferredCount: transferredItems.length,
        transferredItems,
        ambiguousCount: ambiguousItems.length,
        ambiguousItems,
        deactivatedLinks,
        deactivatedContacts,
        retainedContacts,
        preservedManualInactivityCount,
        transitionIds,
      },
    };
  });

  if (
    !isCallerOwnedTransaction &&
    !params.skipEffectDrain &&
    transitionsWithPendingEffects.size > 0
  ) {
    for (const transitionId of transitionsWithPendingEffects) {
      try {
        await drainAllPendingEntraTransitionEffectsWithDb(knex as Knex, {
          tenantId: params.tenant,
          managedTenantId: result.managedTenantId,
          entraTenantId: result.entraTenantId,
          transitionId,
          registry: params.effectRegistry,
          ignoreBackoff: true,
        });
      } catch (drainError: unknown) {
        logger.warn('Post-commit Entra transition effect drain failed after mapping remap', {
          tenantId: params.tenant,
          managedTenantId: result.managedTenantId,
          mappingId: result.mappingId,
          transitionId,
          error: drainError instanceof Error ? drainError.message : String(drainError),
        });
      }
    }
  }

  return result;
}

export async function remapEntraMapping(
  params: RemapEntraMappingParams
): Promise<RemapEntraMappingResult> {
  return runWithTenant(params.tenant, async () => {
    const { knex } = await createTenantKnex();
    return remapEntraMappingWithDb(knex, params);
  });
}
