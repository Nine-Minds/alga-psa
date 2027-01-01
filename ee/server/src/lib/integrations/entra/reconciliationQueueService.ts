import { randomUUID } from 'crypto';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { createContactAs, type ContactCreateActor } from '@alga-psa/shared/models/contactCreateCommand';
import { tenantDb, withTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { EntraSyncUser } from './sync/types';
import type { EntraContactMatchCandidate } from './sync/contactMatcher';
import type { EntraMatchedPartitionCriteria } from './ownership/types';
import { compareCanonical, normalizeEntraId } from './ownership/criteria';
import { upsertEntraContactLinkActive } from './sync/contactLinkRepository';
import type { ContactEmailOwner } from '@alga-psa/shared/models/contactEmailOwnership';
import {
  createClientScopeContext,
  permitsContactRecordRead,
} from '@alga-psa/authorization/clientScopeAuthorization';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  acquireEntraIdentityTransitionLock,
  isEntraContactLinkGuardError,
  lockAndValidateManagedDirectoryMappings,
  selectCanonicalEntraLinkForUpdate,
} from './sync/transitionCommitGuards';

export const ENTRA_OWNERSHIP_CONFLICT_REASON = 'ownership_conflict' as const;
export const ENTRA_OWNERSHIP_RESOLVED_ACTION = 'ownership_resolved' as const;
export const ENTRA_PORTAL_CONFLICT_REASON = 'portal_identity_conflict' as const;
/** The identity's email already belongs to a contact at another client (or at none). Distinct from `ownership_conflict`. */
export const ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON = 'email_owned_by_other_client' as const;
/** Set by the sync when an identity it had queued as `email_owned_by_other_client` is now linked at the client. */
export const ENTRA_EMAIL_CONFLICT_SETTLED_ACTION = 'email_conflict_settled' as const;
export const ENTRA_EXCLUDED_CONTACT_RETAINED_REASON = 'excluded_contact_retained' as const;
export const ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION =
  'excluded_discrepancy_cleared' as const;

export type EntraPortalConflictType =
  | 'contact_conflict'
  | 'email_conflict'
  | 'oauth_link_conflict'
  | 'role_conflict'
  | 'sign_in_conflict';

export interface QueueEntraPortalConflictInput {
  tenantId: string;
  managedTenantId?: string | null;
  clientId?: string | null;
  mappingId?: string | null;
  contactNameId?: string | null;
  entraTenantId: string;
  entraObjectId: string;
  userPrincipalName?: string | null;
  displayName?: string | null;
  email?: string | null;
  conflictType: EntraPortalConflictType;
  source: 'entra_sync' | 'microsoft_sign_in';
  message?: string | null;
  evidence?: Record<string, unknown>;
}

export interface QueueEntraPortalConflictResult {
  queueItemId: string;
  action: 'inserted' | 'updated';
}

export type EntraReconciliationQueueErrorCode =
  | 'QUEUE_ITEM_NOT_FOUND'
  | 'MISSING_CLIENT_ID'
  | 'FOREIGN_CANDIDATE'
  | 'OBSOLETE_MAPPING'
  | 'STALE_MAPPING_REVISION'
  | 'FOREIGN_OWNER'
  | 'CONTACT_NOT_FOUND'
  | 'CONTACT_CLIENT_MISMATCH'
  | 'CONTACT_ALREADY_LINKED'
  | 'IDENTITY_ALREADY_LINKED'
  | 'CLIENT_MISMATCH'
  | 'MISSING_EMAIL'
  | 'UNSUPPORTED_QUEUE_ITEM_REASON'
  | 'QUEUE_ITEM_CONCURRENTLY_MODIFIED';

export class EntraReconciliationQueueError extends Error {
  public readonly code: EntraReconciliationQueueErrorCode;
  public readonly httpStatus: 400 | 409;

  constructor(
    code: EntraReconciliationQueueErrorCode,
    message: string,
    httpStatus: 400 | 409 = 409
  ) {
    super(message);
    this.name = 'EntraReconciliationQueueError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function isEntraReconciliationQueueError(
  error: unknown
): error is EntraReconciliationQueueError {
  return (
    error instanceof Error &&
    (error as { name?: string }).name === 'EntraReconciliationQueueError' &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

export interface QueueAmbiguousEntraMatchInput {
  tenantId: string;
  managedTenantId?: string | null;
  clientId?: string | null;
  mappingId?: string | null;
  mappingRevision?: number;
  user: EntraSyncUser;
  candidates: EntraContactMatchCandidate[];
}

export interface EntraQueueGroupRef {
  id: string;
  displayName: string | null;
}

export interface EntraQueueMatchedCriteria {
  legacyUnrestricted: boolean;
  groups: EntraQueueGroupRef[];
  mailDomains: string[];
  upnSuffixes: string[];
  departments: string[];
  companyNames: string[];
}

export interface EntraQueueEnrichedCompetingOwner {
  mappingId: string;
  clientId: string;
  clientName: string | null;
  matchedCriteria: EntraQueueMatchedCriteria;
}

export interface EntraQueueEnrichedPriorOwner {
  linkId: string;
  clientId: string;
  clientName: string | null;
  contactNameId: string;
  isActive: boolean;
}

/** The contact (and client) that holds the email a queued identity would have been created with. */
export interface EntraQueueOwnerDetails {
  contactNameId: string;
  fullName: string;
  clientId: string | null;
  clientName: string | null;
  kind: 'primary' | 'additional';
  isInactive: boolean;
  /** The matched address (normalized). */
  email: string | null;
}

/**
 * The owner as one viewer may see it. Named only when the viewer may read that contact and its
 * client (the decision every email-conflict message makes); otherwise nothing that identifies it.
 */
export type EntraQueueOwner = ({ visible: true } & EntraQueueOwnerDetails) | { visible: false };

export interface QueueEntraEmailConflictInput {
  tenantId: string;
  managedTenantId?: string | null;
  clientId?: string | null;
  mappingId?: string | null;
  mappingRevision?: number;
  user: EntraSyncUser;
  owner: ContactEmailOwner;
}

/** Where the identity stands after queueing: `dismissed` means an operator already decided to leave it alone. */
export interface QueuedEntraEmailConflict {
  queueItemId: string;
  dismissed: boolean;
}

export interface EntraReconciliationQueueItem {
  queueItemId: string;
  managedTenantId: string | null;
  clientId: string | null;
  clientName?: string | null;
  directoryDisplayName?: string | null;
  directoryPrimaryDomain?: string | null;
  entraTenantId: string;
  entraObjectId: string;
  userPrincipalName: string | null;
  displayName: string | null;
  email: string | null;
  candidateContacts: Array<Record<string, unknown>>;
  payload?: Record<string, unknown>;
  reason?: string;
  /** Set for `email_owned_by_other_client`: the holder of the address, as the viewer may see it. */
  owner?: EntraQueueOwner | null;
  competingOwners?: EntraQueueEnrichedCompetingOwner[];
  priorOwner?: EntraQueueEnrichedPriorOwner | null;
  groupDisplayNames?: Record<string, string>;
  status: string;
  createdAt: string;
}

export interface EntraOwnershipConflictCompetingOwner {
  mappingId: string;
  clientId: string;
  matchedCriteria: EntraMatchedPartitionCriteria;
}

export interface EntraOwnershipConflictPriorOwner {
  linkId: string;
  clientId: string;
  contactNameId: string;
  isActive: boolean;
}

export interface QueueEntraOwnershipConflictInput {
  tenantId: string;
  managedTenantId: string;
  entraTenantId: string;
  entraObjectId: string;
  userPrincipalName?: string | null;
  displayName?: string | null;
  email?: string | null;
  competingOwners: readonly EntraOwnershipConflictCompetingOwner[];
  priorOwner?: EntraOwnershipConflictPriorOwner | null;
  groupDisplayNames?: Readonly<Record<string, string>>;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
}

export interface ClearResolvedEntraOwnershipConflictsInput {
  tenantId: string;
  managedTenantId: string;
  entraTenantId: string;
  resolvedIdentities: ReadonlyArray<{
    entraObjectId: string;
    outcome: 'owned' | 'unassigned' | 'departed';
  }>;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
}

export interface ReconcileEntraOwnershipConflictQueueInput {
  tenantId: string;
  managedTenantId: string;
  entraTenantId: string;
  conflicts: ReadonlyArray<
    Omit<QueueEntraOwnershipConflictInput, 'tenantId' | 'managedTenantId' | 'entraTenantId'>
  >;
  resolvedIdentities: ReadonlyArray<{
    entraObjectId: string;
    outcome: 'owned' | 'unassigned' | 'departed';
  }>;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  dryRun?: boolean;
}

export interface ReconcileEntraOwnershipConflictQueueResult {
  inserted: number;
  updated: number;
  resolved: number;
  queueItemIds: string[];
}

export interface QueueExcludedContactRetainedDiscrepancyInput {
  tenantId: string;
  clientId: string;
  managedTenantId?: string | null;
  entraTenantId: string;
  entraObjectId: string;
  userPrincipalName?: string | null;
  displayName?: string | null;
  email?: string | null;
  contactNameId: string;
  linkId?: string | null;
  mappingId?: string | null;
  mappingRevision?: number | null;
  unassignedReason: 'excluded' | 'no_matching_rule';
  exclusionReason: string;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
}

export interface ClearExcludedContactRetainedDiscrepanciesInput {
  tenantId: string;
  entraTenantId: string;
  entraObjectId: string;
  clientId: string;
  clearedReason?: string | null;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
}

export interface ClearExcludedContactRetainedDiscrepanciesBatchTarget {
  clientId: string;
  entraObjectId: string;
}

export interface ClearExcludedContactRetainedDiscrepanciesBatchInput {
  tenantId: string;
  entraTenantId: string;
  targets: ReadonlyArray<ClearExcludedContactRetainedDiscrepanciesBatchTarget>;
  clearedReason?: string | null;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
}

interface QueueRow {
  queue_item_id: string;
  managed_tenant_id: string | null;
  client_id: string | null;
  entra_tenant_id: string;
  entra_object_id: string;
  user_principal_name: string | null;
  display_name: string | null;
  email: string | null;
  status: string;
  payload?: unknown;
}

interface ValidatedQueueContext {
  clientId: string;
  managedTenantId: string;
  mappingId: string;
  mappingRevision: number;
  existingLink: {
    linkId: string;
    clientId: string | null;
    contactNameId: string;
    isActive: boolean;
    linkStatus: string;
  } | null;
}

function parsePayloadObject(rawPayload: unknown): Record<string, unknown> {
  if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    return rawPayload as Record<string, unknown>;
  }
  if (typeof rawPayload === 'string' && rawPayload.trim()) {
    try {
      const parsed = JSON.parse(rawPayload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function readPayloadMappingExpectations(rawPayload: unknown): {
  mappingId: string | null;
  mappingRevision: number | undefined;
} {
  const payload = parsePayloadObject(rawPayload);
  const rawMappingId = typeof payload.mappingId === 'string' ? payload.mappingId.trim() : '';
  const rawRevision = payload.mappingRevision;
  const mappingRevision =
    typeof rawRevision === 'number' && Number.isInteger(rawRevision) && rawRevision >= 1
      ? rawRevision
      : undefined;
  return {
    mappingId: rawMappingId || null,
    mappingRevision,
  };
}

function extractCanonicalCompetingOwners(
  rawPayload: unknown
): Array<{ mappingId: string; clientId: string | null }> {
  const payload = parsePayloadObject(rawPayload);
  const rawCompetingOwners = Array.isArray(payload.competingOwners)
    ? payload.competingOwners
    : [];
  const referencedOwners: Array<{ mappingId: string; clientId: string | null }> = [];
  const seenMappingIds = new Set<string>();
  for (const entry of rawCompetingOwners) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const mappingId = typeof record.mappingId === 'string' ? record.mappingId.trim() : '';
    if (!mappingId || seenMappingIds.has(mappingId)) {
      continue;
    }
    seenMappingIds.add(mappingId);
    const clientId = typeof record.clientId === 'string' ? record.clientId.trim() || null : null;
    referencedOwners.push({ mappingId, clientId });
  }
  referencedOwners.sort((a, b) => {
    const byMapping = compareCanonical(a.mappingId, b.mappingId);
    if (byMapping !== 0) {
      return byMapping;
    }
    return compareCanonical(a.clientId ?? '', b.clientId ?? '');
  });
  return referencedOwners;
}

interface QueueRowValidationSnapshot {
  managedTenantId: string | null;
  clientId: string | null;
  entraTenantId: string | null;
  entraObjectId: string | null;
  reason: string | null;
  mappingId: string | null;
  mappingRevision: number | undefined;
  competingOwners: Array<{ mappingId: string; clientId: string | null }>;
}

function buildQueueRowValidationSnapshot(row: QueueRow): QueueRowValidationSnapshot {
  const payload = parsePayloadObject(row.payload);
  const expectations = readPayloadMappingExpectations(row.payload);
  return {
    managedTenantId:
      typeof row.managed_tenant_id === 'string' ? row.managed_tenant_id.trim() || null : null,
    clientId: typeof row.client_id === 'string' ? row.client_id.trim() || null : null,
    entraTenantId: normalizeEntraId(row.entra_tenant_id),
    entraObjectId: normalizeEntraId(row.entra_object_id),
    reason:
      typeof payload.reason === 'string'
        ? payload.reason.trim() || null
        : payload.reason === null || payload.reason === undefined
          ? null
          : String(payload.reason),
    mappingId: expectations.mappingId,
    mappingRevision: expectations.mappingRevision,
    competingOwners: extractCanonicalCompetingOwners(row.payload),
  };
}

function queueRowValidationSnapshotsEqual(
  a: QueueRowValidationSnapshot,
  b: QueueRowValidationSnapshot
): boolean {
  if (
    a.managedTenantId !== b.managedTenantId ||
    a.clientId !== b.clientId ||
    a.entraTenantId !== b.entraTenantId ||
    a.entraObjectId !== b.entraObjectId ||
    a.reason !== b.reason ||
    a.mappingId !== b.mappingId ||
    a.mappingRevision !== b.mappingRevision ||
    a.competingOwners.length !== b.competingOwners.length
  ) {
    return false;
  }
  for (let i = 0; i < a.competingOwners.length; i += 1) {
    if (
      a.competingOwners[i].mappingId !== b.competingOwners[i].mappingId ||
      a.competingOwners[i].clientId !== b.competingOwners[i].clientId
    ) {
      return false;
    }
  }
  return true;
}

const MAX_QUEUE_ACTION_TOCTOU_ATTEMPTS = 3;

class QueueRowSnapshotChangedError extends Error {
  constructor() {
    super('Queue row snapshot changed between unlocked read and FOR UPDATE lock acquisition.');
    this.name = 'QueueRowSnapshotChangedError';
  }
}

function isCallerOwnedTransaction(knex: Knex | Knex.Transaction): boolean {
  const maybeTrx = knex as unknown as {
    isTransaction?: unknown;
    commit?: unknown;
    rollback?: unknown;
  };
  return (
    Boolean(maybeTrx?.isTransaction) ||
    (typeof maybeTrx?.commit === 'function' && typeof maybeTrx?.rollback === 'function')
  );
}

function createQueueItemConcurrentlyModifiedError(): EntraReconciliationQueueError {
  return new EntraReconciliationQueueError(
    'QUEUE_ITEM_CONCURRENTLY_MODIFIED',
    'Reconciliation queue item was modified concurrently before it could be locked. Reload and try again.',
    409
  );
}

async function runQueueActionWithToctouRetry<T>(
  knex: Knex | Knex.Transaction,
  action: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  const callerOwned = isCallerOwnedTransaction(knex);
  const maxAttempts = callerOwned ? 1 : MAX_QUEUE_ACTION_TOCTOU_ATTEMPTS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await withTransaction(knex, action);
    } catch (error) {
      if (error instanceof QueueRowSnapshotChangedError) {
        if (callerOwned || attempt >= maxAttempts) {
          throw createQueueItemConcurrentlyModifiedError();
        }
        continue;
      }
      throw error;
    }
  }

  throw createQueueItemConcurrentlyModifiedError();
}

function serializeCandidates(candidates: EntraContactMatchCandidate[]): Array<Record<string, unknown>> {
  return candidates.map((candidate) => ({
    contactNameId: candidate.contactNameId,
    clientId: candidate.clientId,
    email: candidate.email,
    fullName: candidate.fullName,
    isInactive: candidate.isInactive,
  }));
}

interface ValidatedDirectoryConflictContext {
  scope: 'directory_ownership_conflict';
  managedTenantId: string;
}

interface ValidatedClientQueueContext extends ValidatedQueueContext {
  scope: 'client';
}

type ValidatedQueueScopeContext = ValidatedDirectoryConflictContext | ValidatedClientQueueContext;

const QUEUE_ROW_COLUMNS = [
  'queue_item_id',
  'managed_tenant_id',
  'client_id',
  'entra_tenant_id',
  'entra_object_id',
  'user_principal_name',
  'display_name',
  'email',
  'status',
  'payload',
] as const;

async function readQueueItemUnlocked(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string
): Promise<QueueRow | undefined> {
  const row = await tenantDb(trx, tenantId)
    .table('entra_contact_reconciliation_queue')
    .where({ queue_item_id: queueItemId })
    .first([...QUEUE_ROW_COLUMNS]);
  return row ? (row as QueueRow) : undefined;
}

async function lockQueueItemForUpdate(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string
): Promise<QueueRow | undefined> {
  const query = tenantDb(trx, tenantId)
    .table('entra_contact_reconciliation_queue')
    .where({ queue_item_id: queueItemId });
  const row = await (
    typeof query.forUpdate === 'function' ? query.forUpdate() : query
  ).first([...QUEUE_ROW_COLUMNS]);
  return row ? (row as QueueRow) : undefined;
}

/**
 * Validates mapping liveness, revision, and link ownership for ANY queue item
 * (both directory-scoped `ownership_conflict` and client-scoped items) while
 * acquiring locks strictly in 5-stage canonical order:
 *   1. `entra_managed_tenants` (`managed_tenant_id ASC`)
 *   2. `entra_client_tenant_mappings` (`mapping_id ASC`)
 *   3. Per-identity `pg_advisory_xact_lock`
 *   4. `entra_contact_links` (client-scoped items only)
 *
 * Callers acquire stage 5 (`entra_contact_reconciliation_queue FOR UPDATE`) LAST.
 */
async function validateAndLockQueueItemScope(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    queueRow: QueueRow;
    expectedClientId?: string | null;
    expectedMappingRevision?: number;
    missingClientMessage?: string;
  }
): Promise<ValidatedQueueScopeContext> {
  const clientId = typeof params.queueRow.client_id === 'string' ? params.queueRow.client_id.trim() : '';
  const payload = parsePayloadObject(params.queueRow.payload);
  const payloadReason = payload.reason;

  if (!clientId && payloadReason === ENTRA_OWNERSHIP_CONFLICT_REASON) {
    const managedTenantId = await validateDirectoryScopedOwnershipConflict(trx, {
      tenantId: params.tenantId,
      queueRow: params.queueRow,
      expectedClientId: params.expectedClientId,
    });
    return {
      scope: 'directory_ownership_conflict',
      managedTenantId,
    };
  }

  const clientContext = await validateQueueItemMappingAndOwnership(trx, params);
  return {
    scope: 'client',
    ...clientContext,
  };
}

async function validateQueueItemMappingAndOwnership(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    queueRow: QueueRow;
    expectedClientId?: string | null;
    expectedMappingRevision?: number;
    missingClientMessage?: string;
  }
): Promise<ValidatedQueueContext> {
  const clientId = typeof params.queueRow.client_id === 'string' ? params.queueRow.client_id.trim() : '';
  if (!clientId) {
    throw new EntraReconciliationQueueError(
      'MISSING_CLIENT_ID',
      params.missingClientMessage || 'Queue item does not have an associated client.',
      400
    );
  }

  const expectedClientId =
    typeof params.expectedClientId === 'string' ? params.expectedClientId.trim() : '';
  if (expectedClientId && expectedClientId !== clientId) {
    throw new EntraReconciliationQueueError(
      'CLIENT_MISMATCH',
      'Queue item does not belong to the requested client.',
      409
    );
  }

  const payloadExpectations = readPayloadMappingExpectations(params.queueRow.payload);

  // Strict total lock order Steps 1 & 2:
  //   1. entra_managed_tenants (FOR SHARE, fallback FOR UPDATE)
  //   2. entra_client_tenant_mappings (ORDER BY mapping_id ASC, FOR SHARE, fallback FOR UPDATE)
  let resolvedManagedTenantId: string;
  let activeMappings: Awaited<ReturnType<typeof lockAndValidateManagedDirectoryMappings>>['activeMappings'];
  try {
    const locked = await lockAndValidateManagedDirectoryMappings(trx, {
      tenantId: params.tenantId,
      managedTenantId: params.queueRow.managed_tenant_id,
      entraTenantId: params.queueRow.entra_tenant_id,
    });
    resolvedManagedTenantId = locked.managedTenantId;
    activeMappings = locked.activeMappings;
  } catch (error) {
    if (isEntraContactLinkGuardError(error) && error.code === 'INACTIVE_MAPPING') {
      throw new EntraReconciliationQueueError(
        'OBSOLETE_MAPPING',
        'Reconciliation queue item is obsolete because no active confirmed Entra mapping exists for this client and directory.',
        409
      );
    }
    throw error;
  }

  const mappingRow = activeMappings.find(
    (row) =>
      row.clientId === clientId &&
      (!payloadExpectations.mappingId || row.mappingId === payloadExpectations.mappingId)
  );
  if (!mappingRow) {
    throw new EntraReconciliationQueueError(
      'OBSOLETE_MAPPING',
      'Reconciliation queue item is obsolete because no active confirmed Entra mapping exists for this client and directory.',
      409
    );
  }

  const actualRevision = Number(mappingRow.revision ?? 1);
  const expectedRevision = params.expectedMappingRevision ?? payloadExpectations.mappingRevision;
  if (
    expectedRevision !== undefined &&
    (!Number.isInteger(actualRevision) || actualRevision !== expectedRevision)
  ) {
    throw new EntraReconciliationQueueError(
      'STALE_MAPPING_REVISION',
      `Reconciliation queue item is obsolete because the Entra mapping changed (expected revision ${expectedRevision}, current revision ${actualRevision}).`,
      409
    );
  }

  // Strict total lock order Step 3: per-identity transaction-scoped advisory lock
  // (delegates to canonical lockEntraIdentityAdvisoryInTrx shared with S14).
  await acquireEntraIdentityTransitionLock(trx, {
    tenantId: params.tenantId,
    entraTenantId: params.queueRow.entra_tenant_id,
    entraObjectId: params.queueRow.entra_object_id,
  });

  // Strict total lock order Step 4: canonical entra_contact_links row (FOR UPDATE).
  const existingLinkRow = await selectCanonicalEntraLinkForUpdate(
    trx,
    params.tenantId,
    params.queueRow.entra_tenant_id,
    params.queueRow.entra_object_id
  );

  const existingClientId = existingLinkRow?.client_id ? String(existingLinkRow.client_id) : null;
  if (existingLinkRow && existingClientId !== null && existingClientId !== clientId) {
    throw new EntraReconciliationQueueError(
      'FOREIGN_OWNER',
      'Entra identity is currently owned by a different client; this reconciliation queue item is obsolete.',
      409
    );
  }

  return {
    clientId,
    managedTenantId: resolvedManagedTenantId,
    mappingId: mappingRow.mappingId,
    mappingRevision: actualRevision,
    existingLink: existingLinkRow
      ? {
          linkId: String(existingLinkRow.link_id),
          clientId: existingClientId,
          contactNameId: String(existingLinkRow.contact_name_id),
          isActive: Boolean(existingLinkRow.is_active),
          linkStatus: String(existingLinkRow.link_status),
        }
      : null,
  };
}

async function validateDirectoryScopedOwnershipConflict(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    queueRow: QueueRow;
    expectedClientId?: string | null;
  }
): Promise<string> {
  const expectedClientId =
    typeof params.expectedClientId === 'string' ? params.expectedClientId.trim() : '';
  if (expectedClientId) {
    throw new EntraReconciliationQueueError(
      'CLIENT_MISMATCH',
      'Directory-scoped ownership conflict queue item does not belong to a single client.',
      409
    );
  }

  const managedTenantId =
    typeof params.queueRow.managed_tenant_id === 'string'
      ? params.queueRow.managed_tenant_id.trim()
      : '';
  if (!managedTenantId) {
    throw new EntraReconciliationQueueError(
      'OBSOLETE_MAPPING',
      'Directory-scoped ownership conflict queue item does not have an associated managed directory.',
      409
    );
  }

  const db = tenantDb(trx, params.tenantId);
  // Strict total lock order Step 1: entra_managed_tenants (FOR SHARE, fallback FOR UPDATE)
  // before locking entra_client_tenant_mappings (Step 2) and queue row (Step 5).
  const managedTenantQuery = db
    .table('entra_managed_tenants')
    .where({
      managed_tenant_id: managedTenantId,
    }) as Knex.QueryBuilder & {
    forShare?: () => Knex.QueryBuilder;
    forUpdate?: () => Knex.QueryBuilder;
  };
  const lockedManagedTenantQuery =
    typeof managedTenantQuery.forShare === 'function'
      ? managedTenantQuery.forShare()
      : typeof managedTenantQuery.forUpdate === 'function'
        ? managedTenantQuery.forUpdate()
        : managedTenantQuery;
  const managedTenantRow = await lockedManagedTenantQuery.first([
    'managed_tenant_id',
    'entra_tenant_id',
  ]);

  if (
    !managedTenantRow?.managed_tenant_id ||
    normalizeEntraId(String(managedTenantRow.entra_tenant_id ?? '')) !==
      normalizeEntraId(params.queueRow.entra_tenant_id)
  ) {
    throw new EntraReconciliationQueueError(
      'OBSOLETE_MAPPING',
      'Directory-scoped ownership conflict queue item is obsolete because its managed directory no longer matches.',
      409
    );
  }

  const referencedOwners = extractCanonicalCompetingOwners(params.queueRow.payload);

  if (referencedOwners.length > 0) {
    // Canonical lock order step 2: lock competing active mappings in mapping_id ASC order.
    const competingMappingIds = referencedOwners.map((owner) => owner.mappingId);
    const mappingsQuery = db
      .table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: managedTenantId,
        is_active: true,
        mapping_state: 'mapped',
      })
      .whereIn('mapping_id', competingMappingIds);
    if (typeof mappingsQuery.orderBy === 'function') {
      mappingsQuery.orderBy('mapping_id', 'asc');
    }
    const lockedMappingsQuery = mappingsQuery as Knex.QueryBuilder & {
      forShare?: () => Knex.QueryBuilder;
      forUpdate?: () => Knex.QueryBuilder;
    };
    const activeRows = (await (
      typeof lockedMappingsQuery.forShare === 'function'
        ? lockedMappingsQuery.forShare()
        : typeof lockedMappingsQuery.forUpdate === 'function'
          ? lockedMappingsQuery.forUpdate()
          : mappingsQuery
    ).select(['mapping_id', 'client_id'])) as Array<{
      mapping_id?: unknown;
      client_id?: unknown;
    }>;

    const activeClientByMappingId = new Map<string, string | null>();
    for (const row of activeRows) {
      if (row.mapping_id) {
        activeClientByMappingId.set(
          String(row.mapping_id),
          row.client_id ? String(row.client_id) : null
        );
      }
    }

    const obsoleteOwner = referencedOwners.find((owner) => {
      if (!activeClientByMappingId.has(owner.mappingId)) {
        return true;
      }
      if (owner.clientId && activeClientByMappingId.get(owner.mappingId) !== owner.clientId) {
        return true;
      }
      return false;
    });

    if (obsoleteOwner) {
      throw new EntraReconciliationQueueError(
        'OBSOLETE_MAPPING',
        'Directory-scoped ownership conflict queue item is obsolete because one or more competing Entra mappings are no longer active.',
        409
      );
    }
  }

  // Canonical lock order step 3: acquire per-identity advisory lock strictly after
  // stages 1–2 and before the caller locks entra_contact_reconciliation_queue (step 5).
  await acquireEntraIdentityTransitionLock(trx, {
    tenantId: params.tenantId,
    entraTenantId: params.queueRow.entra_tenant_id,
    entraObjectId: params.queueRow.entra_object_id,
  });

  return managedTenantId;
}

export async function queueAmbiguousEntraMatchWithDb(
  knex: Knex | Knex.Transaction,
  input: QueueAmbiguousEntraMatchInput
): Promise<{ queueItemId: string }> {
  const scopedClientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (scopedClientId) {
    const foreignCandidate = input.candidates.find(
      (candidate) => candidate.clientId !== scopedClientId
    );
    if (foreignCandidate) {
      throw new EntraReconciliationQueueError(
        'FOREIGN_CANDIDATE',
        `Ambiguous match candidate ${foreignCandidate.contactNameId} does not belong to client ${scopedClientId}.`,
        400
      );
    }
  }

  const db = tenantDb(knex, input.tenantId);
  const now = knex.fn.now();
  const payload: Record<string, unknown> = {
    reason: 'multiple_email_matches',
    candidateCount: input.candidates.length,
    ...(input.mappingId ? { mappingId: input.mappingId } : {}),
    ...(input.mappingRevision !== undefined ? { mappingRevision: input.mappingRevision } : {}),
  };
  const serializedCandidates = serializeCandidates(input.candidates);

  const buildScopeQuery = (status: 'open' | 'dismissed') => {
    const filter: Record<string, unknown> = {
      entra_tenant_id: input.user.entraTenantId,
      entra_object_id: input.user.entraObjectId,
      status,
    };
    if (scopedClientId) {
      filter.client_id = scopedClientId;
    }
    if (input.managedTenantId) {
      filter.managed_tenant_id = input.managedTenantId;
    }
    const query = db.table('entra_contact_reconciliation_queue').where(filter);
    if (!scopedClientId && typeof query.whereNull === 'function') {
      query.whereNull('client_id');
    }
    if (typeof query.whereRaw === 'function') {
      query.whereRaw("coalesce(payload->>'reason', 'multiple_email_matches') = ?", [
        'multiple_email_matches',
      ]);
    }
    return query;
  };

  const existing = await buildScopeQuery('open').first(['queue_item_id']);

  if (existing?.queue_item_id) {
    await db
      .table('entra_contact_reconciliation_queue')
      .where({
        queue_item_id: existing.queue_item_id,
      })
      .update({
        managed_tenant_id: input.managedTenantId || null,
        client_id: scopedClientId || null,
        user_principal_name: input.user.userPrincipalName,
        display_name: input.user.displayName,
        email: input.user.email,
        candidate_contacts: knex.raw('?::jsonb', [JSON.stringify(serializedCandidates)]),
        payload: knex.raw('?::jsonb', [JSON.stringify(payload)]),
        updated_at: now,
      });

    return { queueItemId: String(existing.queue_item_id) };
  }

  // A dismissed identity stays dismissed: the operator has already said this
  // ambiguity is not worth their attention, and re-queueing it every sync is
  // how a review queue becomes a screen nobody opens.
  const dismissed = await buildScopeQuery('dismissed').first(['queue_item_id']);

  if (dismissed?.queue_item_id) {
    return { queueItemId: String(dismissed.queue_item_id) };
  }

  const queueItemId = randomUUID();
  await db.table('entra_contact_reconciliation_queue').insert({
    tenant: input.tenantId,
    queue_item_id: queueItemId,
    managed_tenant_id: input.managedTenantId || null,
    client_id: scopedClientId || null,
    entra_tenant_id: input.user.entraTenantId,
    entra_object_id: input.user.entraObjectId,
    user_principal_name: input.user.userPrincipalName,
    display_name: input.user.displayName,
    email: input.user.email,
    candidate_contacts: knex.raw('?::jsonb', [JSON.stringify(serializedCandidates)]),
    status: 'open',
    payload: knex.raw('?::jsonb', [JSON.stringify(payload)]),
    created_at: now,
    updated_at: now,
  });

  return { queueItemId };
}

export async function queueAmbiguousEntraMatch(
  input: QueueAmbiguousEntraMatchInput
): Promise<{ queueItemId: string }> {
  const scopedClientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (scopedClientId) {
    const foreignCandidate = input.candidates.find(
      (candidate) => candidate.clientId !== scopedClientId
    );
    if (foreignCandidate) {
      throw new EntraReconciliationQueueError(
        'FOREIGN_CANDIDATE',
        `Ambiguous match candidate ${foreignCandidate.contactNameId} does not belong to client ${scopedClientId}.`,
        400
      );
    }
  }

  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return queueAmbiguousEntraMatchWithDb(knex, input);
  });
}

/** Where an identity's `email_owned_by_other_client` review stands. `null`: it has never been queued. */
export type EntraEmailConflictStanding = { status: 'open' | 'dismissed'; queueItemId: string } | null;

/**
 * The one read both the sync and its dry run use to decide what an email conflict means for an
 * identity: an open item (still waiting for an operator), else a dismissal (the operator decided;
 * the sync skips it and never reopens it), else nothing. Reads only.
 */
export async function readEntraEmailConflictStandingWithDb(
  knex: Knex | Knex.Transaction,
  tenantId: string,
  identity: { entraTenantId: string; entraObjectId: string }
): Promise<EntraEmailConflictStanding> {
  const reason = ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON;
  const where = { entra_tenant_id: identity.entraTenantId, entra_object_id: identity.entraObjectId };
  const queue = () => tenantDb(knex, tenantId).table('entra_contact_reconciliation_queue');

  const open = await queue().where({ ...where, status: 'open' }).whereRaw("payload->>'reason' = ?", [reason]).first(['queue_item_id']);
  if (open?.queue_item_id) return { status: 'open', queueItemId: String(open.queue_item_id) };

  const dismissed = await queue()
    .where({ ...where, status: 'dismissed' })
    .whereRaw("payload->>'dismissedReason' = ?", [reason])
    .first(['queue_item_id']);
  return dismissed?.queue_item_id ? { status: 'dismissed', queueItemId: String(dismissed.queue_item_id) } : null;
}

/**
 * The address this identity would be created with already belongs to a contact at another
 * client (or at none). The sync never links across that boundary: it records the owner here,
 * skips the identity, and moves on. Dismiss is the only operator action.
 *
 * Idempotent per (tenant, Entra tenant, Entra object id, reason): the identity's transition
 * lock serializes overlapping runs, so there is at most one open item, and an item an
 * operator dismissed is never reopened (the caller is told via `dismissed: true`).
 */
export async function queueEntraEmailConflictWithDb(
  knex: Knex | Knex.Transaction,
  input: QueueEntraEmailConflictInput
): Promise<QueuedEntraEmailConflict> {
  const scopedClientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  const reason = ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON;

  return withTransaction(knex, async (trx) => {
    await acquireEntraIdentityTransitionLock(trx, {
      tenantId: input.tenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
    });

    const db = tenantDb(trx, input.tenantId);
    const now = trx.fn.now();
    const { owner } = input;
    const payload: Record<string, unknown> = {
      reason,
      candidateCount: 1,
      ownerKind: owner.kind,
      ...(input.mappingId ? { mappingId: input.mappingId } : {}),
      ...(input.mappingRevision !== undefined ? { mappingRevision: input.mappingRevision } : {}),
    };
    const serializedOwner = [
      {
        contactNameId: owner.contactNameId,
        clientId: owner.clientId,
        clientName: owner.clientName,
        email: owner.email,
        fullName: owner.fullName,
        isInactive: owner.isInactive,
        kind: owner.kind,
      },
    ];

    const identity = {
      entra_tenant_id: input.user.entraTenantId,
      entra_object_id: input.user.entraObjectId,
    };

    const standing = await readEntraEmailConflictStandingWithDb(trx, input.tenantId, input.user);

    if (standing?.status === 'open') {
      await db
        .table('entra_contact_reconciliation_queue')
        .where({ queue_item_id: standing.queueItemId })
        .update({
          managed_tenant_id: input.managedTenantId || null,
          client_id: scopedClientId || null,
          user_principal_name: input.user.userPrincipalName,
          display_name: input.user.displayName,
          email: input.user.email,
          candidate_contacts: trx.raw('?::jsonb', [JSON.stringify(serializedOwner)]),
          payload: trx.raw('?::jsonb', [JSON.stringify(payload)]),
          updated_at: now,
        });
      return { queueItemId: standing.queueItemId, dismissed: false };
    }

    // A dismissed identity stays dismissed (see queueAmbiguousEntraMatchWithDb): the operator
    // has already decided, and the dismissal keeps the reason it was made under.
    if (standing?.status === 'dismissed') {
      return { queueItemId: standing.queueItemId, dismissed: true };
    }

    const queueItemId = randomUUID();
    await db.table('entra_contact_reconciliation_queue').insert({
      tenant: input.tenantId,
      queue_item_id: queueItemId,
      managed_tenant_id: input.managedTenantId || null,
      client_id: scopedClientId || null,
      ...identity,
      user_principal_name: input.user.userPrincipalName,
      display_name: input.user.displayName,
      email: input.user.email,
      candidate_contacts: trx.raw('?::jsonb', [JSON.stringify(serializedOwner)]),
      status: 'open',
      payload: trx.raw('?::jsonb', [JSON.stringify(payload)]),
      created_at: now,
      updated_at: now,
    });
    return { queueItemId, dismissed: false };
  });
}

export async function queueEntraEmailConflict(
  input: QueueEntraEmailConflictInput
): Promise<QueuedEntraEmailConflict> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return queueEntraEmailConflictWithDb(knex, input);
  });
}

export interface SettleEntraEmailConflictsInput {
  tenantId: string;
  clientId: string;
  /** Identities this run linked to (or created) a contact at `clientId`. */
  identities: ReadonlyArray<{ entraTenantId: string; entraObjectId: string; contactNameId: string }>;
}

/**
 * Closes the open `email_owned_by_other_client` item of every identity the sync has now linked
 * at the client: the operator fixed the contact (moved it to this client, changed its address),
 * so the item's "held by … at …" is no longer true and there is nothing left to decide. Same idea
 * as `clearResolvedEntraOwnershipConflictsWithDb` for main's ownership conflicts. Each identity is
 * settled under its transition lock, so it cannot interleave with a run queueing it again.
 * Dismissed items are left as they are.
 */
export async function settleEntraEmailConflictsWithDb(
  knex: Knex | Knex.Transaction,
  input: SettleEntraEmailConflictsInput
): Promise<{ settled: number; queueItemIds: string[] }> {
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!clientId || input.identities.length === 0) {
    return { settled: 0, queueItemIds: [] };
  }
  const queueItemIds: string[] = [];
  for (const identity of input.identities) {
    const settledId = await withTransaction(knex, async (trx) => {
      await acquireEntraIdentityTransitionLock(trx, {
        tenantId: input.tenantId,
        entraTenantId: identity.entraTenantId,
        entraObjectId: identity.entraObjectId,
      });
      const db = tenantDb(trx, input.tenantId);
      const open = await db
        .table('entra_contact_reconciliation_queue')
        .where({
          entra_tenant_id: identity.entraTenantId,
          entra_object_id: identity.entraObjectId,
          client_id: clientId,
          status: 'open',
        })
        .whereRaw("payload->>'reason' = ?", [ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON])
        .first(['queue_item_id', 'payload']);
      if (!open?.queue_item_id) return null;
      const now = trx.fn.now();
      await db
        .table('entra_contact_reconciliation_queue')
        .where({ queue_item_id: open.queue_item_id, status: 'open' })
        .update({
          status: 'resolved',
          resolution_action: ENTRA_EMAIL_CONFLICT_SETTLED_ACTION,
          resolved_contact_id: identity.contactNameId,
          resolved_at: now,
          payload: trx.raw('?::jsonb', [
            JSON.stringify({ ...parsePayloadObject(open.payload), settledContactNameId: identity.contactNameId }),
          ]),
          updated_at: now,
        });
      return String(open.queue_item_id);
    });
    if (settledId) queueItemIds.push(settledId);
  }
  return { settled: queueItemIds.length, queueItemIds };
}

export async function settleEntraEmailConflicts(
  input: SettleEntraEmailConflictsInput
): Promise<{ settled: number; queueItemIds: string[] }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return settleEntraEmailConflictsWithDb(knex, input);
  });
}

export interface DismissEntraQueueItemInput {
  tenantId: string;
  queueItemId: string;
  userId?: string | null;
  reason?: string | null;
  clientId?: string | null;
  expectedMappingRevision?: number;
}

/**
 * Dismiss an ambiguous match. Until now items could only accumulate, so the
 * queue only ever grew and stopped being worth opening. The resolution is
 * recorded on the row — who dismissed it, when, and why — so a dismissal is
 * auditable rather than a disappearance.
 */
export async function dismissEntraQueueItemWithDb(
  knex: Knex | Knex.Transaction,
  input: DismissEntraQueueItemInput
): Promise<{ queueItemId: string; status: string }> {
  return runQueueActionWithToctouRetry(knex, async (trx) => {
    const db = tenantDb(trx, input.tenantId);
    const now = trx.fn.now();

    // 1. Unlocked read of the queue item to discover directory/client scope without
    //    violating canonical lock order (entra_managed_tenants -> mappings -> links -> queue).
    const initialRow = await readQueueItemUnlocked(trx, input.tenantId, input.queueItemId);
    if (!initialRow?.queue_item_id) {
      throw new EntraReconciliationQueueError(
        'QUEUE_ITEM_NOT_FOUND',
        'Queue item does not exist for this tenant.',
        400
      );
    }

    if (String(initialRow.status) !== 'open') {
      return { queueItemId: input.queueItemId, status: String(initialRow.status) };
    }
    const initialSnapshot = buildQueueRowValidationSnapshot(initialRow);

    // 2. Acquire directory -> mapping -> link locks in canonical order and validate
    //    mapping liveness/revision/ownership.
    await validateAndLockQueueItemScope(trx, {
      tenantId: input.tenantId,
      queueRow: initialRow,
      expectedClientId: input.clientId,
      expectedMappingRevision: input.expectedMappingRevision,
    });

    // 3. Canonical lock order step 5: lock the queue row FOR UPDATE, re-check status,
    //    and verify its scope/payload snapshot did not change since the unlocked read.
    const lockedRow = await lockQueueItemForUpdate(trx, input.tenantId, input.queueItemId);
    if (!lockedRow?.queue_item_id) {
      throw new EntraReconciliationQueueError(
        'QUEUE_ITEM_NOT_FOUND',
        'Queue item does not exist for this tenant.',
        400
      );
    }

    if (String(lockedRow.status) !== 'open') {
      return { queueItemId: input.queueItemId, status: String(lockedRow.status) };
    }

    if (
      !queueRowValidationSnapshotsEqual(initialSnapshot, buildQueueRowValidationSnapshot(lockedRow))
    ) {
      throw new QueueRowSnapshotChangedError();
    }

    await db
      .table('entra_contact_reconciliation_queue')
      .where({ queue_item_id: input.queueItemId })
      .update({
        status: 'dismissed',
        resolution_action: 'dismissed',
        resolved_by: input.userId || null,
        resolved_at: now,
        payload: trx.raw('?::jsonb', [
          JSON.stringify({
            reason: 'dismissed_by_operator',
            note: input.reason || null,
            // The item's own reason is overwritten above; keep it so a dismissed
            // identity can still be recognized (and left dismissed) by the sync.
            dismissedReason: parsePayloadObject(lockedRow.payload).reason ?? null,
          }),
        ]),
        updated_at: now,
      });

    return { queueItemId: input.queueItemId, status: 'dismissed' };
  });
}

export async function dismissEntraQueueItem(
  input: DismissEntraQueueItemInput
): Promise<{ queueItemId: string; status: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return dismissEntraQueueItemWithDb(knex, input);
  });
}

function extractStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
}

function extractGroupDisplayNameMap(payload: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  const rawMap = payload.groupDisplayNames;
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [rawId, rawName] of Object.entries(rawMap as Record<string, unknown>)) {
      const normalizedId = normalizeEntraId(rawId);
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (normalizedId && name) {
        result[normalizedId] = name;
      }
    }
  }
  return result;
}

function parseEnrichedCompetingOwners(
  payload: Record<string, unknown>,
  clientNameById: ReadonlyMap<string, string>,
  groupDisplayNames: Readonly<Record<string, string>>
): EntraQueueEnrichedCompetingOwner[] | undefined {
  if (!Array.isArray(payload.competingOwners)) {
    return undefined;
  }

  const parsed: EntraQueueEnrichedCompetingOwner[] = [];
  for (const entry of payload.competingOwners) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const mappingId = typeof record.mappingId === 'string' ? record.mappingId.trim() : '';
    const clientId = typeof record.clientId === 'string' ? record.clientId.trim() : '';
    if (!clientId && !mappingId) {
      continue;
    }
    const rawCriteria =
      record.matchedCriteria && typeof record.matchedCriteria === 'object'
        ? (record.matchedCriteria as Record<string, unknown>)
        : {};
    const groupIds = extractStringArray(rawCriteria.groupIds);
    const localGroupMap =
      rawCriteria.groupDisplayNames &&
      typeof rawCriteria.groupDisplayNames === 'object' &&
      !Array.isArray(rawCriteria.groupDisplayNames)
        ? (rawCriteria.groupDisplayNames as Record<string, unknown>)
        : null;

    const groups: EntraQueueGroupRef[] = groupIds.map((id) => {
      const normalized = normalizeEntraId(id);
      const localName =
        localGroupMap && typeof localGroupMap[id] === 'string'
          ? String(localGroupMap[id]).trim()
          : normalized && localGroupMap && typeof localGroupMap[normalized] === 'string'
            ? String(localGroupMap[normalized]).trim()
            : '';
      const displayName =
        localName || (normalized ? groupDisplayNames[normalized] : undefined) || null;
      return { id, displayName };
    });

    const explicitClientName =
      typeof record.clientName === 'string' && record.clientName.trim().length > 0
        ? record.clientName.trim()
        : null;

    parsed.push({
      mappingId,
      clientId,
      clientName: clientNameById.get(clientId) ?? explicitClientName,
      matchedCriteria: {
        legacyUnrestricted: Boolean(rawCriteria.legacyUnrestricted),
        groups,
        mailDomains: extractStringArray(rawCriteria.mailDomains),
        upnSuffixes: extractStringArray(rawCriteria.upnSuffixes),
        departments: extractStringArray(rawCriteria.departments),
        companyNames: extractStringArray(rawCriteria.companyNames),
      },
    });
  }

  return parsed;
}

function parseEnrichedPriorOwner(
  payload: Record<string, unknown>,
  clientNameById: ReadonlyMap<string, string>
): EntraQueueEnrichedPriorOwner | null | undefined {
  if (payload.priorOwner === null) {
    return null;
  }
  if (!payload.priorOwner || typeof payload.priorOwner !== 'object') {
    return undefined;
  }
  const record = payload.priorOwner as Record<string, unknown>;
  const clientId = typeof record.clientId === 'string' ? record.clientId.trim() : '';
  if (!clientId) {
    return null;
  }
  const explicitClientName =
    typeof record.clientName === 'string' && record.clientName.trim().length > 0
      ? record.clientName.trim()
      : null;

  return {
    linkId: typeof record.linkId === 'string' ? record.linkId.trim() : '',
    clientId,
    clientName: clientNameById.get(clientId) ?? explicitClientName,
    contactNameId: typeof record.contactNameId === 'string' ? record.contactNameId.trim() : '',
    isActive: Boolean(record.isActive),
  };
}

function ownerDetailsFromQueueRow(
  reason: string,
  rawCandidates: unknown
): EntraQueueOwnerDetails | null {
  if (reason !== ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON) return null;
  const first = Array.isArray(rawCandidates) ? rawCandidates[0] : null;
  if (!first || typeof first !== 'object' || !(first as { contactNameId?: unknown }).contactNameId) {
    return null;
  }
  const candidate = first as Record<string, unknown>;
  return {
    contactNameId: String(candidate.contactNameId),
    fullName: candidate.fullName ? String(candidate.fullName) : '',
    clientId: candidate.clientId ? String(candidate.clientId) : null,
    clientName: candidate.clientName ? String(candidate.clientName) : null,
    kind: candidate.kind === 'additional' ? 'additional' : 'primary',
    isInactive: Boolean(candidate.isInactive),
    email: candidate.email ? String(candidate.email) : null,
  };
}

/**
 * `viewer` decides who may be named: an `email_owned_by_other_client` item names its owner only
 * when the viewer may read that contact and its client. Without a viewer nobody is named.
 */
export async function listOpenEntraReconciliationQueueWithDb(
  knex: Knex,
  tenantId: string,
  limit = 50,
  viewer?: IUserWithRoles
): Promise<EntraReconciliationQueueItem[]> {
  const db = tenantDb(knex, tenantId);
  const rows = await db
    .table('entra_contact_reconciliation_queue')
    .where({ status: 'open' })
    .orderBy('created_at', 'desc')
    .limit(Math.max(1, Math.min(200, Math.floor(limit || 50))))
    .select('*');

  const parsedRows = (Array.isArray(rows) ? rows : []).map((row: any) => ({
    row,
    payload: parsePayloadObject(row.payload),
  }));

  const clientIds = new Set<string>();
  const managedTenantIds = new Set<string>();

  for (const { row, payload } of parsedRows) {
    if (row.client_id) {
      clientIds.add(String(row.client_id).trim());
    }
    if (row.managed_tenant_id) {
      managedTenantIds.add(String(row.managed_tenant_id).trim());
    }
    if (Array.isArray(payload.competingOwners)) {
      for (const owner of payload.competingOwners) {
        const cid =
          owner && typeof owner === 'object' && typeof (owner as { clientId?: unknown }).clientId === 'string'
            ? String((owner as { clientId: string }).clientId).trim()
            : '';
        if (cid) clientIds.add(cid);
      }
    }
    if (payload.priorOwner && typeof payload.priorOwner === 'object') {
      const pid =
        typeof (payload.priorOwner as { clientId?: unknown }).clientId === 'string'
          ? String((payload.priorOwner as { clientId: string }).clientId).trim()
          : '';
      if (pid) clientIds.add(pid);
    }
  }

  const clientNameById = new Map<string, string>();
  const directoryByManagedTenantId = new Map<
    string,
    { displayName: string | null; primaryDomain: string | null }
  >();

  const clientIdList = Array.from(clientIds).filter((id) => id.length > 0);
  if (clientIdList.length > 0) {
    try {
      const clientQuery = db.table('clients');
      if (typeof clientQuery.whereIn === 'function') {
        clientQuery.whereIn('client_id', clientIdList);
      }
      const clientRows = (await clientQuery.select(['client_id', 'client_name'])) as Array<{
        client_id?: unknown;
        client_name?: unknown;
      }>;
      for (const c of Array.isArray(clientRows) ? clientRows : []) {
        const id = c?.client_id ? String(c.client_id).trim() : '';
        const name = c?.client_name ? String(c.client_name).trim() : '';
        if (id && name) {
          clientNameById.set(id, name);
        }
      }
    } catch {
      // Partial unit-test DB doubles may not mock `clients`.
    }
  }

  const managedTenantIdList = Array.from(managedTenantIds).filter((id) => id.length > 0);
  if (managedTenantIdList.length > 0) {
    try {
      const dirQuery = db.table('entra_managed_tenants');
      if (typeof dirQuery.whereIn === 'function') {
        dirQuery.whereIn('managed_tenant_id', managedTenantIdList);
      }
      const dirRows = (await dirQuery.select([
        'managed_tenant_id',
        'display_name',
        'primary_domain',
      ])) as Array<{
        managed_tenant_id?: unknown;
        display_name?: unknown;
        primary_domain?: unknown;
      }>;
      for (const d of Array.isArray(dirRows) ? dirRows : []) {
        const id = d?.managed_tenant_id ? String(d.managed_tenant_id).trim() : '';
        if (!id) continue;
        directoryByManagedTenantId.set(id, {
          displayName: d.display_name ? String(d.display_name).trim() || null : null,
          primaryDomain: d.primary_domain ? String(d.primary_domain).trim() || null : null,
        });
      }
    } catch {
      // Partial unit-test DB doubles may not mock `entra_managed_tenants`.
    }
  }

  // One scope context for the whole list: the viewer and its rules resolve once.
  let viewerScope: Awaited<ReturnType<typeof createClientScopeContext>> | undefined;
  const ownerFor = async (details: EntraQueueOwnerDetails | null): Promise<EntraQueueOwner | null> => {
    if (!details) return null;
    if (!viewer) return { visible: false };
    viewerScope ??= await createClientScopeContext(knex, tenantId, viewer).catch(() => undefined);
    const visible = viewerScope
      ? await permitsContactRecordRead(knex, tenantId, viewer, details, viewerScope)
      : false;
    return visible ? { visible: true, ...details } : { visible: false };
  };

  return Promise.all(parsedRows.map(async ({ row, payload }) => {
    const clientId = row.client_id ? String(row.client_id) : null;
    const managedTenantId = row.managed_tenant_id ? String(row.managed_tenant_id) : null;
    const dir = managedTenantId ? directoryByManagedTenantId.get(managedTenantId) : undefined;
    const groupDisplayNames = extractGroupDisplayNameMap(payload);
    const competingOwners = parseEnrichedCompetingOwners(payload, clientNameById, groupDisplayNames);
    const priorOwner = parseEnrichedPriorOwner(payload, clientNameById);
    const reason =
      typeof payload.reason === 'string' && payload.reason.trim().length > 0
        ? payload.reason.trim()
        : 'multiple_email_matches';
    const owner = await ownerFor(ownerDetailsFromQueueRow(reason, row.candidate_contacts));

    return {
      queueItemId: String(row.queue_item_id),
      managedTenantId,
      clientId,
      clientName: clientId ? clientNameById.get(clientId) ?? null : null,
      directoryDisplayName: dir?.displayName ?? null,
      directoryPrimaryDomain: dir?.primaryDomain ?? null,
      entraTenantId: String(row.entra_tenant_id),
      entraObjectId: String(row.entra_object_id),
      userPrincipalName: row.user_principal_name ? String(row.user_principal_name) : null,
      displayName: row.display_name ? String(row.display_name) : null,
      email: row.email ? String(row.email) : null,
      // A conflict item's only candidate is the owner: it travels as `owner`, never twice.
      candidateContacts:
        reason === ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON
          ? []
          : Array.isArray(row.candidate_contacts)
            ? row.candidate_contacts
            : [],
      payload,
      reason,
      ...(owner ? { owner } : {}),
      ...(competingOwners ? { competingOwners } : {}),
      ...(priorOwner !== undefined ? { priorOwner } : {}),
      ...(Object.keys(groupDisplayNames).length > 0 ? { groupDisplayNames } : {}),
      status: String(row.status),
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    };
  }));
}

export async function listOpenEntraReconciliationQueue(
  tenantId: string,
  limit = 50,
  viewer?: IUserWithRoles
): Promise<EntraReconciliationQueueItem[]> {
  return runWithTenant(tenantId, async () => {
    const { knex } = await createTenantKnex();
    return listOpenEntraReconciliationQueueWithDb(knex, tenantId, limit, viewer);
  });
}

async function loadOpenQueueItemUnlocked(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string
): Promise<QueueRow> {
  const queueRow = await readQueueItemUnlocked(trx, tenantId, queueItemId);
  if (!queueRow || String(queueRow.status) !== 'open') {
    throw new EntraReconciliationQueueError(
      'QUEUE_ITEM_NOT_FOUND',
      'Reconciliation queue item not found or already resolved.',
      400
    );
  }
  return queueRow;
}

async function lockOpenQueueItemForUpdate(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string
): Promise<QueueRow> {
  const queueRow = await lockQueueItemForUpdate(trx, tenantId, queueItemId);
  if (!queueRow || String(queueRow.status) !== 'open') {
    throw new EntraReconciliationQueueError(
      'QUEUE_ITEM_NOT_FOUND',
      'Reconciliation queue item not found or already resolved.',
      400
    );
  }
  return queueRow;
}

function queueRowToSyncUser(queueRow: QueueRow): EntraSyncUser {
  return {
    entraTenantId: queueRow.entra_tenant_id,
    entraObjectId: queueRow.entra_object_id,
    userPrincipalName: queueRow.user_principal_name || null,
    email: queueRow.email || queueRow.user_principal_name || null,
    displayName: queueRow.display_name || null,
    givenName: null,
    surname: null,
    accountEnabled: true,
    userType: null,
    assignedLicenseCount: null,
    jobTitle: null,
    mobilePhone: null,
    businessPhones: [],
    raw: {},
  };
}

async function resolveQueueItem(
  trx: Knex.Transaction,
  tenantId: string,
  queueItemId: string,
  contactNameId: string,
  resolutionAction: 'link_existing' | 'create_new',
  resolvedBy?: string
): Promise<void> {
  const now = trx.fn.now();
  await tenantDb(trx, tenantId).table('entra_contact_reconciliation_queue')
    .where({
      queue_item_id: queueItemId,
    })
    .update({
      status: 'resolved',
      resolution_action: resolutionAction,
      resolved_contact_id: contactNameId,
      resolved_by: resolvedBy || null,
      resolved_at: now,
      updated_at: now,
    });
}

function assertManualContactResolutionAllowed(queueRow: QueueRow): void {
  const reason = parsePayloadObject(queueRow.payload).reason;
  if (
    reason === ENTRA_EXCLUDED_CONTACT_RETAINED_REASON ||
    reason === ENTRA_OWNERSHIP_CONFLICT_REASON ||
    reason === ENTRA_EMAIL_OWNED_BY_OTHER_CLIENT_REASON ||
    reason === ENTRA_PORTAL_CONFLICT_REASON
  ) {
    throw new EntraReconciliationQueueError(
      'UNSUPPORTED_QUEUE_ITEM_REASON',
      reason === ENTRA_PORTAL_CONFLICT_REASON
        ? 'Portal identity conflict queue items cannot be resolved through contact-match resolution.'
        : `Reconciliation queue items with reason "${reason}" cannot be resolved by linking or creating a contact.`,
      409
    );
  }
}

export async function resolveEntraQueueToExistingContactWithDb(
  knex: Knex | Knex.Transaction,
  input: {
    tenantId: string;
    queueItemId: string;
    contactNameId: string;
    resolvedBy?: string;
    expectedMappingRevision?: number;
  }
): Promise<{ queueItemId: string; contactNameId: string }> {
  return runQueueActionWithToctouRetry(knex, async (trx) => {
    // 1. Unlocked initial read to inspect scope without violating canonical lock order.
    const initialQueueRow = await loadOpenQueueItemUnlocked(trx, input.tenantId, input.queueItemId);
    const initialSnapshot = buildQueueRowValidationSnapshot(initialQueueRow);

    // 2. Validate mapping liveness/retirement/revision/ownership under canonical locks
    //    BEFORE checking manual-resolution reason eligibility so obsolete ownership_conflict
    //    and excluded_contact_retained items uniformly reject with 409 OBSOLETE_MAPPING.
    const validatedScope = await validateAndLockQueueItemScope(trx, {
      tenantId: input.tenantId,
      queueRow: initialQueueRow,
      expectedMappingRevision: input.expectedMappingRevision,
    });
    assertManualContactResolutionAllowed(initialQueueRow);
    if (validatedScope.scope !== 'client') {
      throw new EntraReconciliationQueueError(
        'UNSUPPORTED_QUEUE_ITEM_REASON',
        'Directory-scoped queue items cannot be resolved by linking a contact.',
        409
      );
    }
    const validated = validatedScope;

    // 3. Canonical lock order step 5: lock the queue row FOR UPDATE, verify still open,
    //    and confirm its scope/payload snapshot did not change since the unlocked read.
    //    Because stages 1–3 (directory, mapping, and per-identity advisory lock) are
    //    already held, subsequent link insertion/upsert cannot invert lock order even
    //    when no entra_contact_links row existed at step 2.
    const queueRow = await lockOpenQueueItemForUpdate(trx, input.tenantId, input.queueItemId);
    if (
      !queueRowValidationSnapshotsEqual(initialSnapshot, buildQueueRowValidationSnapshot(queueRow))
    ) {
      throw new QueueRowSnapshotChangedError();
    }
    assertManualContactResolutionAllowed(queueRow);

    const db = tenantDb(trx, input.tenantId);
    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: input.contactNameId,
      })
      .first(['contact_name_id', 'client_id']);

    if (!contactRow?.contact_name_id) {
      throw new EntraReconciliationQueueError(
        'CONTACT_NOT_FOUND',
        'Contact does not exist for this tenant.',
        400
      );
    }

    if (!contactRow.client_id || String(contactRow.client_id) !== validated.clientId) {
      throw new EntraReconciliationQueueError(
        'CONTACT_CLIENT_MISMATCH',
        'Queue item and contact belong to different clients.',
        409
      );
    }

    const existingContactLink = await db
      .table('entra_contact_links')
      .where({
        contact_name_id: String(contactRow.contact_name_id),
        is_active: true,
      })
      .first(['link_id', 'entra_tenant_id', 'entra_object_id']);

    if (
      existingContactLink &&
      (String(existingContactLink.entra_tenant_id) !== queueRow.entra_tenant_id ||
        String(existingContactLink.entra_object_id) !== queueRow.entra_object_id)
    ) {
      throw new EntraReconciliationQueueError(
        'CONTACT_ALREADY_LINKED',
        'Target contact is already actively linked to a different Entra identity.',
        409
      );
    }

    const syncUser = queueRowToSyncUser(queueRow);
    await upsertEntraContactLinkActive(trx, {
      tenantId: input.tenantId,
      clientId: validated.clientId,
      contactNameId: String(contactRow.contact_name_id),
      user: syncUser,
      managedTenantId: validated.managedTenantId,
      mappingId: validated.mappingId,
      expectedMappingRevision: validated.mappingRevision,
      expectedPriorClientId: validated.existingLink?.clientId ?? null,
    });

    await resolveQueueItem(
      trx,
      input.tenantId,
      input.queueItemId,
      String(contactRow.contact_name_id),
      'link_existing',
      input.resolvedBy
    );

    return {
      queueItemId: input.queueItemId,
      contactNameId: String(contactRow.contact_name_id),
    };
  });
}

export async function resolveEntraQueueToExistingContact(input: {
  tenantId: string;
  queueItemId: string;
  contactNameId: string;
  resolvedBy?: string;
  expectedMappingRevision?: number;
}): Promise<{ queueItemId: string; contactNameId: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return resolveEntraQueueToExistingContactWithDb(knex, input);
  });
}

/**
 * Operator-initiated "resolve as new": the only caller is the resolve-new route, which gates on
 * `requireEntraAccess('update')` and passes the signed-in user as `actor`. The contact is therefore created
 * through the one actor create command (RBAC `contact:create`, record-create scope on the queue item's client,
 * scope-projected duplicate check), which also queues the single `contact.created` event. A refusal throws
 * before the link or the queue resolution is written, and the transaction rolls back.
 */
export async function resolveEntraQueueToNewContactWithDb(
  knex: Knex | Knex.Transaction,
  input: {
    tenantId: string;
    queueItemId: string;
    actor: ContactCreateActor;
    resolvedBy?: string;
    expectedMappingRevision?: number;
  }
): Promise<{ queueItemId: string; contactNameId: string }> {
  return runQueueActionWithToctouRetry(knex, async (trx) => {
    // 1. Unlocked initial read to inspect scope without violating canonical lock order.
    const initialQueueRow = await loadOpenQueueItemUnlocked(trx, input.tenantId, input.queueItemId);
    const initialSnapshot = buildQueueRowValidationSnapshot(initialQueueRow);

    // 2. Validate mapping liveness/retirement/revision/ownership under canonical locks
    //    BEFORE checking manual-resolution reason eligibility so obsolete ownership_conflict
    //    and excluded_contact_retained items uniformly reject with 409 OBSOLETE_MAPPING.
    const validatedScope = await validateAndLockQueueItemScope(trx, {
      tenantId: input.tenantId,
      queueRow: initialQueueRow,
      expectedMappingRevision: input.expectedMappingRevision,
      missingClientMessage: 'Queue item does not have an associated client for contact creation.',
    });
    assertManualContactResolutionAllowed(initialQueueRow);
    if (validatedScope.scope !== 'client') {
      throw new EntraReconciliationQueueError(
        'UNSUPPORTED_QUEUE_ITEM_REASON',
        'Directory-scoped queue items cannot be resolved by creating a contact.',
        409
      );
    }
    const validated = validatedScope;

    // 3. Canonical lock order step 5: lock the queue row FOR UPDATE, verify still open,
    //    and confirm its scope/payload snapshot did not change since the unlocked read.
    //    Because stages 1–3 (directory, mapping, and per-identity advisory lock) are
    //    already held, subsequent link insertion/upsert cannot invert lock order even
    //    when no entra_contact_links row existed at step 2.
    const queueRow = await lockOpenQueueItemForUpdate(trx, input.tenantId, input.queueItemId);
    if (
      !queueRowValidationSnapshotsEqual(initialSnapshot, buildQueueRowValidationSnapshot(queueRow))
    ) {
      throw new QueueRowSnapshotChangedError();
    }
    assertManualContactResolutionAllowed(queueRow);

    if (validated.existingLink?.isActive) {
      throw new EntraReconciliationQueueError(
        'IDENTITY_ALREADY_LINKED',
        'Entra identity is already actively linked to an existing contact.',
        409
      );
    }

    const email = (queueRow.email || queueRow.user_principal_name || '').trim().toLowerCase();
    if (!email) {
      throw new EntraReconciliationQueueError(
        'MISSING_EMAIL',
        'Queue item does not include a valid email identity for contact creation.',
        400
      );
    }

    const created = await createContactAs(trx, {
      tenant: input.tenantId,
      actor: input.actor,
      input: {
        full_name: queueRow.display_name || email.split('@')[0] || 'Entra Contact',
        email,
        client_id: validated.clientId,
        is_inactive: false,
      },
    });

    await upsertEntraContactLinkActive(trx, {
      tenantId: input.tenantId,
      clientId: validated.clientId,
      contactNameId: String(created.contact_name_id),
      user: queueRowToSyncUser(queueRow),
      managedTenantId: validated.managedTenantId,
      mappingId: validated.mappingId,
      expectedMappingRevision: validated.mappingRevision,
      expectedPriorClientId: validated.existingLink?.clientId ?? null,
    });

    await resolveQueueItem(
      trx,
      input.tenantId,
      input.queueItemId,
      String(created.contact_name_id),
      'create_new',
      input.resolvedBy
    );

    return {
      queueItemId: input.queueItemId,
      contactNameId: String(created.contact_name_id),
    };
  });
}

export async function resolveEntraQueueToNewContact(input: {
  tenantId: string;
  queueItemId: string;
  actor: ContactCreateActor;
  resolvedBy?: string;
  expectedMappingRevision?: number;
}): Promise<{ queueItemId: string; contactNameId: string }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return resolveEntraQueueToNewContactWithDb(knex, input);
  });
}

function buildOwnershipConflictPayload(
  input: QueueEntraOwnershipConflictInput
): Record<string, unknown> {
  return {
    reason: ENTRA_OWNERSHIP_CONFLICT_REASON,
    competingOwners: input.competingOwners.map((owner) => ({
      mappingId: owner.mappingId,
      clientId: owner.clientId,
      matchedCriteria: {
        legacyUnrestricted: owner.matchedCriteria.legacyUnrestricted,
        groupIds: [...owner.matchedCriteria.groupIds],
        mailDomains: [...owner.matchedCriteria.mailDomains],
        upnSuffixes: [...owner.matchedCriteria.upnSuffixes],
        departments: [...owner.matchedCriteria.departments],
        companyNames: [...owner.matchedCriteria.companyNames],
      },
    })),
    priorOwner: input.priorOwner
      ? {
          linkId: input.priorOwner.linkId,
          clientId: input.priorOwner.clientId,
          contactNameId: input.priorOwner.contactNameId,
          isActive: input.priorOwner.isActive,
        }
      : null,
    ...(input.groupDisplayNames && Object.keys(input.groupDisplayNames).length > 0
      ? { groupDisplayNames: { ...input.groupDisplayNames } }
      : {}),
    ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
    ...(input.snapshotRevision ? { snapshotRevision: input.snapshotRevision } : {}),
  };
}

/**
 * Atomically persists or updates a single open directory-scoped ownership-conflict
 * queue entry for `(tenant, managed_tenant_id, entra_tenant_id, entra_object_id)`.
 *
 * Backed by the partial unique index `ux_entra_reconciliation_queue_open_ownership_conflict`
 * (`client_id IS NULL`, `managed_tenant_id IS NOT NULL`, `status = 'open'`,
 * `(payload->>'reason') = 'ownership_conflict'`) so overlapping/concurrent sync runs
 * deduplicate atomically into the same open item without colliding with client-scoped
 * `multiple_email_matches` rows or historical resolved/dismissed conflict rows.
 */
export async function queueEntraOwnershipConflictWithDb(
  knex: Knex,
  input: QueueEntraOwnershipConflictInput
): Promise<{ queueItemId: string; action: 'inserted' | 'updated' }> {
  // Validate tenant scope upfront even though the atomic upsert executes via raw SQL.
  tenantDb(knex, input.tenantId);
  const managedTenantId =
    typeof input.managedTenantId === 'string' ? input.managedTenantId.trim() : '';
  if (!managedTenantId) {
    throw new Error('managedTenantId is required to queue a directory-scoped Entra ownership conflict');
  }
  const entraTenantId = normalizeEntraId(input.entraTenantId);
  if (!entraTenantId) {
    throw new Error('entraTenantId is required to queue a directory-scoped Entra ownership conflict');
  }
  const entraObjectId = normalizeEntraId(input.entraObjectId);
  if (!entraObjectId) {
    throw new Error('entraObjectId is required to queue a directory-scoped Entra ownership conflict');
  }

  // Bind a literal Date rather than NOW(): Citus requires IMMUTABLE expressions in
  // ON CONFLICT DO UPDATE SET on distributed tables.
  const now = new Date();
  const payload = buildOwnershipConflictPayload(input);
  const queueItemId = randomUUID();

  const upsertResult = await knex.raw(
    `
      INSERT INTO entra_contact_reconciliation_queue (
        tenant,
        queue_item_id,
        managed_tenant_id,
        client_id,
        entra_tenant_id,
        entra_object_id,
        user_principal_name,
        display_name,
        email,
        candidate_contacts,
        status,
        payload,
        created_at,
        updated_at
      )
      VALUES (
        ?,
        ?,
        ?,
        NULL,
        ?,
        ?,
        ?,
        ?,
        ?,
        '[]'::jsonb,
        'open',
        ?::jsonb,
        ?,
        ?
      )
      ON CONFLICT (tenant, managed_tenant_id, entra_tenant_id, entra_object_id)
      WHERE status = 'open'
        AND client_id IS NULL
        AND managed_tenant_id IS NOT NULL
        AND (payload->>'reason') = '${ENTRA_OWNERSHIP_CONFLICT_REASON}'
      DO UPDATE SET
        user_principal_name = EXCLUDED.user_principal_name,
        display_name = EXCLUDED.display_name,
        email = EXCLUDED.email,
        candidate_contacts = EXCLUDED.candidate_contacts,
        payload = EXCLUDED.payload,
        updated_at = EXCLUDED.updated_at
      RETURNING queue_item_id, (xmax = 0) AS inserted
    `,
    [
      input.tenantId,
      queueItemId,
      managedTenantId,
      entraTenantId,
      entraObjectId,
      input.userPrincipalName ?? null,
      input.displayName ?? null,
      input.email ?? null,
      JSON.stringify(payload),
      now,
      now,
    ]
  );

  const row = (
    upsertResult as { rows?: Array<{ queue_item_id?: string; inserted?: boolean }> }
  ).rows?.[0];
  if (!row?.queue_item_id) {
    throw new Error(
      `Failed to upsert Entra ownership conflict queue item for ${entraTenantId}/${entraObjectId}`
    );
  }

  const inserted =
    typeof row.inserted === 'boolean'
      ? row.inserted
      : String(row.queue_item_id) === queueItemId;

  return {
    queueItemId: String(row.queue_item_id),
    action: inserted ? 'inserted' : 'updated',
  };
}

export async function queueEntraOwnershipConflict(
  input: QueueEntraOwnershipConflictInput
): Promise<{ queueItemId: string; action: 'inserted' | 'updated' }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return queueEntraOwnershipConflictWithDb(knex, input);
  });
}

/**
 * Automatically marks open directory-scoped ownership-conflict queue entries resolved
 * ONLY for identities whose latest complete evaluation resolved out of conflict
 * (`owned`, `unassigned`, or `departed`). Deferred/incomplete identities must never
 * be passed here and are never cleared.
 */
export async function clearResolvedEntraOwnershipConflictsWithDb(
  knex: Knex,
  input: ClearResolvedEntraOwnershipConflictsInput
): Promise<{ resolved: number; queueItemIds: string[] }> {
  if (input.resolvedIdentities.length === 0) {
    return { resolved: 0, queueItemIds: [] };
  }

  const managedTenantId =
    typeof input.managedTenantId === 'string' ? input.managedTenantId.trim() : '';
  const normalizedEntraTenantId = normalizeEntraId(input.entraTenantId);
  if (!managedTenantId || !normalizedEntraTenantId) {
    return { resolved: 0, queueItemIds: [] };
  }

  const outcomeByNormalizedObjectId = new Map<string, 'owned' | 'unassigned' | 'departed'>();
  for (const item of input.resolvedIdentities) {
    const normalizedId = normalizeEntraId(item.entraObjectId);
    if (normalizedId) {
      outcomeByNormalizedObjectId.set(normalizedId, item.outcome);
    }
  }
  if (outcomeByNormalizedObjectId.size === 0) {
    return { resolved: 0, queueItemIds: [] };
  }

  const db = tenantDb(knex, input.tenantId);
  const openQuery = db
    .table('entra_contact_reconciliation_queue')
    .where({
      managed_tenant_id: managedTenantId,
      status: 'open',
    });
  if (typeof openQuery.whereNull === 'function') {
    openQuery.whereNull('client_id');
  }
  if (typeof openQuery.orderBy === 'function') {
    openQuery.orderBy('queue_item_id', 'asc');
  }
  const openRows = (await openQuery.select([
    'queue_item_id',
    'entra_tenant_id',
    'entra_object_id',
    'payload',
  ])) as Array<{
    queue_item_id: string;
    entra_tenant_id?: string | null;
    entra_object_id: string;
    payload?: unknown;
  }>;

  const now = knex.fn.now();
  const resolvedQueueItemIds: string[] = [];

  for (const row of openRows) {
    const existingPayload = parsePayloadObject(row.payload);
    if (existingPayload.reason !== ENTRA_OWNERSHIP_CONFLICT_REASON) {
      continue;
    }

    if (normalizeEntraId(row.entra_tenant_id) !== normalizedEntraTenantId) {
      continue;
    }

    const normalizedObjectId = normalizeEntraId(row.entra_object_id);
    if (!normalizedObjectId) {
      continue;
    }

    const resolvedOutcome = outcomeByNormalizedObjectId.get(normalizedObjectId);
    if (!resolvedOutcome) {
      continue;
    }

    const updatedPayload = {
      ...existingPayload,
      resolvedOutcome,
      ...(input.snapshotId ? { resolvedSnapshotId: input.snapshotId } : {}),
      ...(input.snapshotRevision ? { resolvedSnapshotRevision: input.snapshotRevision } : {}),
    };

    const updatedCount = await db
      .table('entra_contact_reconciliation_queue')
      .where({ queue_item_id: row.queue_item_id, status: 'open' })
      .update({
        status: 'resolved',
        resolution_action: ENTRA_OWNERSHIP_RESOLVED_ACTION,
        resolved_at: now,
        payload: knex.raw('?::jsonb', [JSON.stringify(updatedPayload)]),
        updated_at: now,
      });

    if (Number(updatedCount) > 0) {
      resolvedQueueItemIds.push(String(row.queue_item_id));
    }
  }

  return {
    resolved: resolvedQueueItemIds.length,
    queueItemIds: resolvedQueueItemIds,
  };
}

export async function clearResolvedEntraOwnershipConflicts(
  input: ClearResolvedEntraOwnershipConflictsInput
): Promise<{ resolved: number; queueItemIds: string[] }> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return clearResolvedEntraOwnershipConflictsWithDb(knex, input);
  });
}

/**
 * Directory-level ownership conflict queue reconciliation.
 * Strict dry-run guard: when `dryRun: true`, performs zero database reads or writes.
 */
export async function reconcileEntraOwnershipConflictQueueWithDb(
  knex: Knex,
  input: ReconcileEntraOwnershipConflictQueueInput
): Promise<ReconcileEntraOwnershipConflictQueueResult> {
  if (input.dryRun) {
    return { inserted: 0, updated: 0, resolved: 0, queueItemIds: [] };
  }

  let inserted = 0;
  let updated = 0;
  const queueItemIds: string[] = [];

  for (const conflict of input.conflicts) {
    const res = await queueEntraOwnershipConflictWithDb(knex, {
      tenantId: input.tenantId,
      managedTenantId: input.managedTenantId,
      entraTenantId: input.entraTenantId,
      ...conflict,
      snapshotId: conflict.snapshotId ?? input.snapshotId,
      snapshotRevision: conflict.snapshotRevision ?? input.snapshotRevision,
    });
    if (res.action === 'inserted') {
      inserted += 1;
    } else {
      updated += 1;
    }
    queueItemIds.push(res.queueItemId);
  }

  const cleared = await clearResolvedEntraOwnershipConflictsWithDb(knex, {
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
    entraTenantId: input.entraTenantId,
    resolvedIdentities: input.resolvedIdentities,
    snapshotId: input.snapshotId,
    snapshotRevision: input.snapshotRevision,
  });

  return {
    inserted,
    updated,
    resolved: cleared.resolved,
    queueItemIds,
  };
}

export async function reconcileEntraOwnershipConflictQueue(
  input: ReconcileEntraOwnershipConflictQueueInput
): Promise<ReconcileEntraOwnershipConflictQueueResult> {
  if (input.dryRun) {
    return { inserted: 0, updated: 0, resolved: 0, queueItemIds: [] };
  }

  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return reconcileEntraOwnershipConflictQueueWithDb(knex, input);
  });
}

function buildPortalConflictPayload(
  input: QueueEntraPortalConflictInput
): Record<string, unknown> {
  const mappingId =
    typeof input.mappingId === 'string' && input.mappingId.trim().length > 0
      ? input.mappingId.trim()
      : null;
  const contactNameId =
    typeof input.contactNameId === 'string' && input.contactNameId.trim().length > 0
      ? input.contactNameId.trim()
      : null;
  return {
    reason: ENTRA_PORTAL_CONFLICT_REASON,
    conflictType: input.conflictType,
    source: input.source,
    ...(mappingId ? { mappingId } : {}),
    ...(contactNameId ? { contactNameId } : {}),
    ...(input.message ? { message: input.message } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
  };
}

/**
 * Persists or updates a deduplicated open review item in `entra_contact_reconciliation_queue`
 * for portal provisioning or Microsoft sign-in identity conflicts (email, OAuth link,
 * contact, role, or sign-in evidence mismatch). Scoped to
 * `(tenant, managed_tenant_id, client_id, entra_tenant_id, entra_object_id)` so it
 * never collides with `multiple_email_matches`, `ownership_conflict`, or
 * `excluded_contact_retained` rows.
 */
export async function queueEntraPortalConflictWithDb(
  knex: Knex,
  input: QueueEntraPortalConflictInput
): Promise<QueueEntraPortalConflictResult> {
  const db = tenantDb(knex, input.tenantId);
  const managedTenantId =
    typeof input.managedTenantId === 'string' && input.managedTenantId.trim().length > 0
      ? input.managedTenantId.trim()
      : null;
  const clientId =
    typeof input.clientId === 'string' && input.clientId.trim().length > 0
      ? input.clientId.trim()
      : null;
  const entraTenantId = normalizeEntraId(input.entraTenantId);
  if (!entraTenantId) {
    throw new Error('entraTenantId is required to queue an Entra portal identity conflict');
  }
  const entraObjectId = normalizeEntraId(input.entraObjectId);
  if (!entraObjectId) {
    throw new Error('entraObjectId is required to queue an Entra portal identity conflict');
  }

  const runUpsert = async (conn: Knex): Promise<QueueEntraPortalConflictResult> => {
    const scopedDb = tenantDb(conn, input.tenantId);
    if (typeof conn.raw === 'function') {
      const lockKey = `${input.tenantId}:${managedTenantId || 'none'}:${clientId || 'none'}:${entraTenantId}:${entraObjectId}`;
      await conn.raw('select pg_advisory_xact_lock(hashtext(?), hashtext(?))', [
        'entra_portal_conflict',
        lockKey,
      ]);
    }

    const query = scopedDb
      .table('entra_contact_reconciliation_queue')
      .where({
        status: 'open',
      })
      .andWhereRaw('lower(entra_tenant_id) = ?', [entraTenantId])
      .andWhereRaw('lower(entra_object_id) = ?', [entraObjectId])
      .andWhereRaw("payload->>'reason' = ?", [ENTRA_PORTAL_CONFLICT_REASON]);

    if (managedTenantId) {
      query.andWhere('managed_tenant_id', managedTenantId);
    } else if (typeof query.whereNull === 'function') {
      query.whereNull('managed_tenant_id');
    }

    if (clientId) {
      query.andWhere('client_id', clientId);
    } else if (typeof query.whereNull === 'function') {
      query.whereNull('client_id');
    }

    const existing = await query.first(['queue_item_id', 'payload']);
    const now = new Date();
    const payload = buildPortalConflictPayload(input);

    if (existing?.queue_item_id) {
      const existingPayload = parsePayloadObject(existing.payload);
      const mergedPayload = {
        ...existingPayload,
        ...payload,
        evidence: {
          ...parsePayloadObject(existingPayload.evidence),
          ...parsePayloadObject(payload.evidence),
        },
      };
      await scopedDb
        .table('entra_contact_reconciliation_queue')
        .where({ queue_item_id: existing.queue_item_id })
        .update({
          user_principal_name: input.userPrincipalName ?? null,
          display_name: input.displayName ?? null,
          email: input.email ?? null,
          payload: conn.raw('?::jsonb', [JSON.stringify(mergedPayload)]),
          updated_at: now,
        });
      return { queueItemId: String(existing.queue_item_id), action: 'updated' };
    }

    const queueItemId = randomUUID();
    await scopedDb.table('entra_contact_reconciliation_queue').insert({
      tenant: input.tenantId,
      queue_item_id: queueItemId,
      managed_tenant_id: managedTenantId,
      client_id: clientId,
      entra_tenant_id: entraTenantId,
      entra_object_id: entraObjectId,
      user_principal_name: input.userPrincipalName ?? null,
      display_name: input.displayName ?? null,
      email: input.email ?? null,
      candidate_contacts: conn.raw("'[]'::jsonb"),
      status: 'open',
      payload: conn.raw('?::jsonb', [JSON.stringify(payload)]),
      created_at: now,
      updated_at: now,
    });

    return { queueItemId, action: 'inserted' };
  };

  // Validate tenant scope up front even if we open a transaction below.
  void db;
  if (!(knex as Knex & { isTransaction?: boolean }).isTransaction && typeof knex.transaction === 'function') {
    return withTransaction(knex, (trx) => runUpsert(trx));
  }
  return runUpsert(knex);
}

export async function queueEntraPortalConflict(
  input: QueueEntraPortalConflictInput
): Promise<QueueEntraPortalConflictResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return queueEntraPortalConflictWithDb(knex, input);
  });
}

function buildExcludedContactRetainedPayload(
  input: QueueExcludedContactRetainedDiscrepancyInput
): Record<string, unknown> {
  return {
    reason: ENTRA_EXCLUDED_CONTACT_RETAINED_REASON,
    unassignedReason: input.unassignedReason,
    exclusionReason: input.exclusionReason,
    contactNameId: input.contactNameId,
    ...(input.linkId ? { linkId: input.linkId } : {}),
    ...(input.mappingId ? { mappingId: input.mappingId } : {}),
    ...(input.mappingRevision !== undefined && input.mappingRevision !== null
      ? { mappingRevision: input.mappingRevision }
      : {}),
    ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
    ...(input.snapshotRevision ? { snapshotRevision: input.snapshotRevision } : {}),
  };
}

/**
 * Atomically persists or updates a single open client-scoped discrepancy entry
 * when an excluded identity's local contact is intentionally retained active
 * (`deactivateExcludedContacts: false`).
 *
 * Backed by `ux_entra_reconciliation_queue_open_excluded_retained` so repeated
 * unchanged sync runs deduplicate into the same open item without colliding with
 * `multiple_email_matches` or directory-scoped `ownership_conflict` rows.
 */
export async function queueExcludedContactRetainedDiscrepancyWithDb(
  knex: Knex | Knex.Transaction,
  input: QueueExcludedContactRetainedDiscrepancyInput
): Promise<{ queueItemId: string; action: 'inserted' | 'updated' }> {
  tenantDb(knex, input.tenantId);

  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  if (!clientId) {
    throw new Error(
      'clientId is required to queue a client-scoped Entra retained-exclusion discrepancy'
    );
  }
  const entraTenantId = normalizeEntraId(input.entraTenantId);
  if (!entraTenantId) {
    throw new Error('entraTenantId is required to queue a retained-exclusion discrepancy');
  }
  const entraObjectId = normalizeEntraId(input.entraObjectId);
  if (!entraObjectId) {
    throw new Error('entraObjectId is required to queue a retained-exclusion discrepancy');
  }

  // Bind a literal Date rather than NOW() for Citus compatibility in ON CONFLICT DO UPDATE.
  const now = new Date();
  const payload = buildExcludedContactRetainedPayload(input);
  const queueItemId = randomUUID();

  const upsertResult = await knex.raw(
    `
      INSERT INTO entra_contact_reconciliation_queue (
        tenant,
        queue_item_id,
        managed_tenant_id,
        client_id,
        entra_tenant_id,
        entra_object_id,
        user_principal_name,
        display_name,
        email,
        candidate_contacts,
        status,
        payload,
        created_at,
        updated_at
      )
      VALUES (
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?,
        '[]'::jsonb,
        'open',
        ?::jsonb,
        ?,
        ?
      )
      ON CONFLICT (tenant, client_id, entra_tenant_id, entra_object_id)
      WHERE status = 'open'
        AND client_id IS NOT NULL
        AND (payload->>'reason') = '${ENTRA_EXCLUDED_CONTACT_RETAINED_REASON}'
      DO UPDATE SET
        managed_tenant_id = EXCLUDED.managed_tenant_id,
        user_principal_name = EXCLUDED.user_principal_name,
        display_name = EXCLUDED.display_name,
        email = EXCLUDED.email,
        payload = EXCLUDED.payload,
        updated_at = EXCLUDED.updated_at
      RETURNING queue_item_id, (xmax = 0) AS inserted
    `,
    [
      input.tenantId,
      queueItemId,
      input.managedTenantId ?? null,
      clientId,
      entraTenantId,
      entraObjectId,
      input.userPrincipalName ?? null,
      input.displayName ?? null,
      input.email ?? null,
      JSON.stringify(payload),
      now,
      now,
    ]
  );

  const row = (
    upsertResult as { rows?: Array<{ queue_item_id?: string; inserted?: boolean }> }
  ).rows?.[0];
  if (!row?.queue_item_id) {
    throw new Error(
      `Failed to upsert Entra retained-exclusion discrepancy for ${entraTenantId}/${entraObjectId}`
    );
  }

  const inserted =
    typeof row.inserted === 'boolean'
      ? row.inserted
      : String(row.queue_item_id) === queueItemId;

  return {
    queueItemId: String(row.queue_item_id),
    action: inserted ? 'inserted' : 'updated',
  };
}

/**
 * Locks and clears open client-scoped `excluded_contact_retained` discrepancy queue rows
 * across one or more `(clientId, entraObjectId)` targets in a SINGLE query ordered by
 * `queue_item_id ASC FOR UPDATE`, ensuring transaction-wide canonical queue lock ordering.
 * Never touches `multiple_email_matches` or `ownership_conflict` rows.
 */
export async function clearExcludedContactRetainedDiscrepanciesBatchWithDb(
  knex: Knex | Knex.Transaction,
  input: ClearExcludedContactRetainedDiscrepanciesBatchInput
): Promise<{ resolved: number; queueItemIds: string[] }> {
  const normalizedEntraTenantId = normalizeEntraId(input.entraTenantId);
  if (!normalizedEntraTenantId || input.targets.length === 0) {
    return { resolved: 0, queueItemIds: [] };
  }

  const clientIdSet = new Set<string>();
  const objectIdSet = new Set<string>();
  const targetKeySet = new Set<string>();

  for (const target of input.targets) {
    const scopedClientId = typeof target.clientId === 'string' ? target.clientId.trim() : '';
    const normalizedEntraObjectId = normalizeEntraId(target.entraObjectId);
    if (!scopedClientId || !normalizedEntraObjectId) {
      continue;
    }
    clientIdSet.add(scopedClientId);
    objectIdSet.add(normalizedEntraObjectId);
    targetKeySet.add(`${scopedClientId}\0${normalizedEntraObjectId}`);
  }

  if (targetKeySet.size === 0) {
    return { resolved: 0, queueItemIds: [] };
  }

  const clientIds = Array.from(clientIdSet).sort(compareCanonical);
  const normalizedObjectIds = Array.from(objectIdSet).sort(compareCanonical);

  return withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, input.tenantId);
    const query =
      clientIds.length === 1
        ? db.table('entra_contact_reconciliation_queue').where({
            status: 'open',
            client_id: clientIds[0],
          })
        : db.table('entra_contact_reconciliation_queue').where({
            status: 'open',
          });

    if (clientIds.length > 1 && typeof query.whereIn === 'function') {
      query.whereIn('client_id', clientIds);
    }
    if (typeof query.whereRaw === 'function') {
      query.whereRaw("(payload->>'reason') = ?", [ENTRA_EXCLUDED_CONTACT_RETAINED_REASON]);
      const placeholders = normalizedObjectIds.map(() => '?').join(', ');
      query.whereRaw(
        `LOWER(BTRIM(entra_tenant_id)) = ? AND LOWER(BTRIM(entra_object_id)) IN (${placeholders})`,
        [normalizedEntraTenantId, ...normalizedObjectIds]
      );
    }
    if (typeof query.orderBy === 'function') {
      query.orderBy('queue_item_id', 'asc');
    }

    const lockedQuery = typeof query.forUpdate === 'function' ? query.forUpdate() : query;
    const openRows = (await lockedQuery.select([
      'queue_item_id',
      'client_id',
      'entra_tenant_id',
      'entra_object_id',
      'payload',
    ])) as Array<{
      queue_item_id: string;
      client_id?: string | null;
      entra_tenant_id?: string | null;
      entra_object_id?: string | null;
      payload?: unknown;
    }>;

    const matchingRows = openRows
      .filter((row) => {
        const rowClientId = String(row.client_id ?? '').trim();
        if (!rowClientId) {
          return false;
        }
        const existingPayload = parsePayloadObject(row.payload);
        if (existingPayload.reason !== ENTRA_EXCLUDED_CONTACT_RETAINED_REASON) {
          return false;
        }
        const rowEntraTenantId = normalizeEntraId(row.entra_tenant_id);
        const rowEntraObjectId = normalizeEntraId(row.entra_object_id);
        if (rowEntraTenantId !== normalizedEntraTenantId || !rowEntraObjectId) {
          return false;
        }
        return targetKeySet.has(`${rowClientId}\0${rowEntraObjectId}`);
      })
      .sort((a, b) => compareCanonical(String(a.queue_item_id), String(b.queue_item_id)));

    const now = trx.fn.now();
    const resolvedQueueItemIds: string[] = [];

    for (const row of matchingRows) {
      const rowClientId = String(row.client_id ?? '').trim();
      const existingPayload = parsePayloadObject(row.payload);
      const updatedPayload = {
        ...existingPayload,
        ...(input.clearedReason ? { clearedReason: input.clearedReason } : {}),
        ...(input.snapshotId ? { resolvedSnapshotId: input.snapshotId } : {}),
        ...(input.snapshotRevision ? { resolvedSnapshotRevision: input.snapshotRevision } : {}),
      };

      const updatedCount = await db
        .table('entra_contact_reconciliation_queue')
        .where({ queue_item_id: row.queue_item_id, client_id: rowClientId, status: 'open' })
        .update({
          status: 'resolved',
          resolution_action: ENTRA_EXCLUDED_CONTACT_DISCREPANCY_RESOLVED_ACTION,
          resolved_at: now,
          payload: trx.raw('?::jsonb', [JSON.stringify(updatedPayload)]),
          updated_at: now,
        });

      if (Number(updatedCount) > 0) {
        resolvedQueueItemIds.push(String(row.queue_item_id));
      }
    }

    return {
      resolved: resolvedQueueItemIds.length,
      queueItemIds: resolvedQueueItemIds,
    };
  });
}

/**
 * Clears open client-scoped `excluded_contact_retained` discrepancy queue rows
 * for a given Entra identity (e.g. after transfer, departure, return, or policy-driven
 * deactivation). Never touches `multiple_email_matches` or `ownership_conflict` rows.
 */
export async function clearExcludedContactRetainedDiscrepanciesWithDb(
  knex: Knex | Knex.Transaction,
  input: ClearExcludedContactRetainedDiscrepanciesInput
): Promise<{ resolved: number; queueItemIds: string[] }> {
  const scopedClientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
  const normalizedEntraTenantId = normalizeEntraId(input.entraTenantId);
  const normalizedEntraObjectId = normalizeEntraId(input.entraObjectId);
  if (!scopedClientId || !normalizedEntraTenantId || !normalizedEntraObjectId) {
    return { resolved: 0, queueItemIds: [] };
  }

  return clearExcludedContactRetainedDiscrepanciesBatchWithDb(knex, {
    tenantId: input.tenantId,
    entraTenantId: normalizedEntraTenantId,
    targets: [{ clientId: scopedClientId, entraObjectId: normalizedEntraObjectId }],
    clearedReason: input.clearedReason,
    snapshotId: input.snapshotId,
    snapshotRevision: input.snapshotRevision,
  });
}
