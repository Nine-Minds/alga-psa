import { randomUUID } from 'crypto';
import type { ContactPhoneNumberInput } from '@alga-psa/types';
import type { Knex } from 'knex';
import { createTenantKnex, runWithTenant } from '@/lib/db';
import { tenantDb, withSavepoint, withTransaction } from '@alga-psa/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { queueContactCreated, trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import { compareCanonical, normalizeEntraId } from '../ownership/criteria';
import { toNullableBooleanValue } from '../entraRowMappers';
import {
  clearExcludedContactRetainedDiscrepanciesBatchWithDb,
  queueAmbiguousEntraMatchWithDb,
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
  isEntraContactLinkGuardError,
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
  canAutoLinkEntraUserByEmail,
  type EntraContactMatchCandidate,
} from './contactMatcher';
import {
  canReactivateEntraContactOnSync,
  findPriorVerifiedContactInClientFromHistory,
  recordEntraContactLinkTransition,
} from './contactTransitionHistory';
import {
  buildPortalTransitionUserSnapshot,
} from './clientPortalTransitionEffect';
import type { ResolvedMappingClientPortalPolicy } from './clientPortalEntitlementResolution';
import type { EntraSyncUser } from './types';
import {
  EMPTY_ENTRA_USER_FILTER_CONFIG,
  mergeEntraUserFilterConfig,
  parseEntraUserFilterConfig,
  parseEntraUserFilterOverride,
} from './userFilterConfig';

export interface ExecuteEntraContactTransferInput {
  tenantId: string;
  managedTenantId?: string | null;
  fromClientId: string;
  fromContactNameId: string;
  fromLinkId?: string | null;
  fromMappingId?: string | null;
  expectedFromMappingRevision?: number | null;
  /**
   * Optional fallback when source mapping has no explicit override and no filter
   * rows exist in DB. When the source mapping row in DB specifies an explicit
   * boolean (`true` or `false`), the DB mapping policy always wins.
   */
  deactivateSourceContact?: boolean;
  /**
   * Whether the canonical link must currently be active (`is_active = true`) on
   * source client A. Defaults to `true` for standard A -> B transfers; set to
   * `false` only when explicitly transferring an inactive prior link from A to B.
   */
  requireActiveSourceLink?: boolean;
  toClientId: string;
  toMappingId?: string | null;
  expectedToMappingRevision?: number;
  expectedSiblingMappings?: readonly EntraExpectedSiblingMapping[];
  expectedPriorLinkStatus?: string | null;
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
  sourcePortalPolicy?: ResolvedMappingClientPortalPolicy | null;
  destinationPortalPolicy?: ResolvedMappingClientPortalPolicy | null;
  /**
   * Internal flag for multi-link callers (e.g. `remapEntraMappingWithDb`) that defer
   * `excluded_contact_retained` queue cleanup to a single transaction-wide ascending
   * `queue_item_id` lock pass after all link transfers complete. Defaults to `false`.
   */
  skipQueueDiscrepancyCleanup?: boolean;
}

export interface EntraContactTransferAppliedResult {
  action: 'transferred';
  linkId: string;
  linkStatus: 'active' | 'pending_reconciliation';
  transitionId: string;
  fromClientId: string;
  fromContactNameId: string;
  toClientId: string;
  toContactNameId: string;
  destinationResolution: 'prior_history' | 'email_match' | 'created';
  sourceDeactivated: boolean;
  reactivatedDestinationContact: boolean;
  fieldsUpdated: boolean;
  pendingEffectIds: string[];
}

export interface EntraContactTransferAmbiguousResult {
  action: 'ambiguous';
  queueItemId: string;
  fromClientId: string;
  fromContactNameId: string;
  toClientId: string;
  sourceDeactivated: false;
  candidates: EntraContactMatchCandidate[];
}

export type ExecuteEntraContactTransferResult =
  | EntraContactTransferAppliedResult
  | EntraContactTransferAmbiguousResult;

class EntraTransferAmbiguousDestinationError extends Error {
  public readonly candidates: EntraContactMatchCandidate[];
  public readonly managedTenantId: string | null;
  public readonly toMappingId: string | null;
  public readonly toMappingRevision: number;

  constructor(params: {
    candidates: EntraContactMatchCandidate[];
    managedTenantId: string | null;
    toMappingId: string | null;
    toMappingRevision: number;
  }) {
    super('Destination client has multiple local email matches for Entra transfer.');
    this.name = 'EntraTransferAmbiguousDestinationError';
    this.candidates = params.candidates;
    this.managedTenantId = params.managedTenantId;
    this.toMappingId = params.toMappingId;
    this.toMappingRevision = params.toMappingRevision;
  }
}

function requireNonEmptyId(value: string | null | undefined, code: 'MISSING_CLIENT_ID' | 'PRIOR_OWNER_MISMATCH', message: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new EntraContactLinkGuardError(code, message);
  }
  return trimmed;
}

function normalizeEmail(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function fallbackDisplayName(user: EntraSyncUser): string {
  if (user.displayName && user.displayName.trim()) {
    return user.displayName.trim();
  }
  const givenName = user.givenName?.trim() || '';
  const surname = user.surname?.trim() || '';
  const fullName = `${givenName} ${surname}`.trim();
  if (fullName) {
    return fullName;
  }
  const emailIdentity = user.email || user.userPrincipalName || 'Entra Contact';
  return emailIdentity.split('@')[0] || emailIdentity;
}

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

async function detectContactFieldChangesInTrx(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string,
  contactNameId: string,
  directContactPatch: Record<string, unknown>,
  phoneNumbers: ContactPhoneNumberInput[] | undefined
): Promise<boolean> {
  const db = tenantDb(trx, tenantId);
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

async function findLocalEmailMatchesInTrx(
  conn: Knex | Knex.Transaction,
  tenantId: string,
  clientId: string,
  user: EntraSyncUser
): Promise<EntraContactMatchCandidate[]> {
  if (!canAutoLinkEntraUserByEmail(user)) {
    return [];
  }
  const normalizedEmail = normalizeEmail(user.email || user.userPrincipalName);
  if (!normalizedEmail) {
    return [];
  }

  const rows = await tenantDb(conn, tenantId)
    .table('contacts')
    .where({ client_id: clientId })
    .andWhereRaw('lower(email) = ?', [normalizedEmail])
    .select(['contact_name_id', 'client_id', 'email', 'full_name', 'is_inactive'])
    .orderBy('updated_at', 'desc');

  return rows.map((row: Record<string, unknown>) => ({
    contactNameId: String(row.contact_name_id),
    clientId: row.client_id ? String(row.client_id) : null,
    email: row.email ? String(row.email) : null,
    fullName: row.full_name ? String(row.full_name) : null,
    isInactive: Boolean(row.is_inactive),
  }));
}

async function resolveEffectiveSourceDeactivationPolicy(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    managedTenantId: string;
    sourceMappingOverride: boolean | null;
    callerFallback?: boolean;
  }
): Promise<boolean> {
  if (params.sourceMappingOverride !== null) {
    return params.sourceMappingOverride;
  }

  const db = tenantDb(trx, params.tenantId);
  const [settingsRow, overrideRow] = await Promise.all([
    Promise.resolve(db.table('entra_sync_settings').first(['user_filter_config'])).catch(
      () => undefined
    ),
    Promise.resolve(
      db
        .table('entra_managed_tenant_user_filters')
        .where({ managed_tenant_id: params.managedTenantId })
        .first(['filter_config'])
    ).catch((error: { code?: string }) => {
      if (error?.code === '42P01') {
        return undefined;
      }
      throw error;
    }),
  ]);

  if (!settingsRow && !overrideRow && params.callerFallback !== undefined) {
    return Boolean(params.callerFallback);
  }

  const defaults = parseEntraUserFilterConfig(
    (settingsRow as { user_filter_config?: unknown } | undefined)?.user_filter_config
  );
  const override = overrideRow
    ? parseEntraUserFilterOverride((overrideRow as { filter_config?: unknown }).filter_config)
    : null;
  const effective = mergeEntraUserFilterConfig(
    defaults || EMPTY_ENTRA_USER_FILTER_CONFIG,
    override
  );
  return effective.deactivateExcludedContacts;
}

export interface PreflightDestContactRow {
  contact_name_id: string;
  client_id: string;
  email: string | null;
  entra_user_principal_name?: string | null;
  is_inactive: boolean;
  entra_sync_status_reason: string | null;
  contact_kind: string | null;
}

export type EntraTransferDestinationPreflightResult =
  | {
      status: 'ambiguous';
      candidates: EntraContactMatchCandidate[];
    }
  | {
      status: 'create';
      normalizedDestEmail: string;
    }
  | {
      status: 'existing';
      destinationResolution: 'prior_history' | 'email_match';
      destinationContactId: string;
      destContactRow: PreflightDestContactRow;
      normalizedDestEmail: string | null;
    };

/**
 * Strictly read-only destination preflight shared by `executeEntraContactTransferWithDb`
 * and `remapEntraMappingWithDb`. Checks prior verified history, local email matches,
 * destination client ownership (`CONTACT_CLIENT_MISMATCH`), conflicting active foreign
 * links (`FOREIGN_OWNER`), and missing email before any source mutations occur.
 */
export async function preflightEntraContactTransferDestinationInTrx(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    toClientId: string;
    user: EntraSyncUser;
    actualLinkId?: string | null;
  }
): Promise<EntraTransferDestinationPreflightResult> {
  const db = tenantDb(conn, params.tenantId);
  const normalizedDestEmail = normalizeEmail(params.user.email || params.user.userPrincipalName);
  const priorBContact = await findPriorVerifiedContactInClientFromHistory(conn, {
    tenantId: params.tenantId,
    clientId: params.toClientId,
    entraTenantId: params.user.entraTenantId,
    entraObjectId: params.user.entraObjectId,
  });

  let destinationContactId: string | null = null;
  let destinationResolution: 'prior_history' | 'email_match' | null = null;

  if (priorBContact) {
    destinationContactId = priorBContact.contactNameId;
    destinationResolution = 'prior_history';
  } else {
    const localCandidates = await findLocalEmailMatchesInTrx(
      conn,
      params.tenantId,
      params.toClientId,
      params.user
    );

    if (localCandidates.length > 1) {
      return {
        status: 'ambiguous',
        candidates: localCandidates,
      };
    }

    if (localCandidates.length === 1) {
      destinationContactId = localCandidates[0].contactNameId;
      destinationResolution = 'email_match';
    } else {
      if (!normalizedDestEmail) {
        throw new Error('Cannot create destination contact for Entra transfer without email/UPN.');
      }
      return {
        status: 'create',
        normalizedDestEmail,
      };
    }
  }

  const destContactRow = (await db
    .table('contacts')
    .where({
      contact_name_id: destinationContactId,
      client_id: params.toClientId,
    })
    .first([
      'contact_name_id',
      'client_id',
      'email',
      'entra_user_principal_name',
      'is_inactive',
      'entra_sync_status_reason',
      'contact_kind',
    ])) as PreflightDestContactRow | undefined;

  if (!destContactRow?.contact_name_id) {
    throw new EntraContactLinkGuardError(
      'CONTACT_CLIENT_MISMATCH',
      `Destination contact ${destinationContactId} does not belong to client ${params.toClientId}.`,
      { toClientId: params.toClientId, contactNameId: destinationContactId }
    );
  }

  const conflictingActiveContactLink = await db
    .table('entra_contact_links')
    .where({
      contact_name_id: destinationContactId,
      is_active: true,
    })
    .first(['link_id', 'entra_tenant_id', 'entra_object_id']);

  if (
    conflictingActiveContactLink &&
    (!params.actualLinkId ||
      String(conflictingActiveContactLink.link_id) !== params.actualLinkId) &&
    (normalizeEntraId(String(conflictingActiveContactLink.entra_tenant_id ?? '')) !==
      normalizeEntraId(params.user.entraTenantId) ||
      normalizeEntraId(String(conflictingActiveContactLink.entra_object_id ?? '')) !==
        normalizeEntraId(params.user.entraObjectId))
  ) {
    throw new EntraContactLinkGuardError(
      'FOREIGN_OWNER',
      `Destination contact ${destinationContactId} in client ${params.toClientId} is already actively linked to another Entra identity.`,
      {
        toClientId: params.toClientId,
        contactNameId: destinationContactId,
        conflictingLinkId: String(conflictingActiveContactLink.link_id),
      }
    );
  }

  return {
    status: 'existing',
    destinationResolution: destinationResolution!,
    destinationContactId,
    destContactRow,
    normalizedDestEmail,
  };
}

/**
 * The ONE explicit cross-client transfer command (F025).
 *
 * This is the only write path permitted to touch both source client A and
 * destination client B. All other sync writers (`upsertEntraContactLinkActive`,
 * `contactReconciler`, `contactMatcher`, `reconciliationQueueService`) remain
 * strictly scoped to a single owning client with `FOREIGN_OWNER` intact.
 *
 * Executes every A -> B ownership transfer inside one atomic database boundary
 * (PostgreSQL savepoint when invoked on a caller-owned transaction, or a fresh
 * transaction otherwise), acquiring locks in canonical order:
 *   1. `entra_managed_tenants` (`FOR SHARE`)
 *   2. `entra_client_tenant_mappings` (`FOR SHARE`, `mapping_id ASC`)
 *   3. Per-identity `pg_advisory_xact_lock`
 *   4. `entra_contact_links` (`FOR UPDATE`)
 *   5. `contacts` (`FOR NO KEY UPDATE`, `contact_name_id ASC`)
 *   6. `entra_contact_reconciliation_queue` (`queue_item_id ASC`)
 *
 * Destination eligibility (history, email match, ambiguity, `CONTACT_CLIENT_MISMATCH`,
 * `FOREIGN_OWNER`, missing email) is preflighted read-only before touching client A.
 */
export async function executeEntraContactTransferWithDb(
  knex: Knex | Knex.Transaction,
  input: ExecuteEntraContactTransferInput
): Promise<ExecuteEntraContactTransferResult> {
  const fromClientId = requireNonEmptyId(
    input.fromClientId,
    'MISSING_CLIENT_ID',
    'A valid source clientId (fromClientId) is required to transfer an Entra contact link.'
  );
  const toClientId = requireNonEmptyId(
    input.toClientId,
    'MISSING_CLIENT_ID',
    'A valid destination clientId (toClientId) is required to transfer an Entra contact link.'
  );
  const fromContactNameId = requireNonEmptyId(
    input.fromContactNameId,
    'PRIOR_OWNER_MISMATCH',
    'A valid source contactNameId (fromContactNameId) is required to transfer an Entra contact link.'
  );

  if (fromClientId === toClientId) {
    throw new EntraContactLinkGuardError(
      'PRIOR_OWNER_MISMATCH',
      `Source and destination clients must differ for an Entra transfer (${fromClientId}).`,
      { fromClientId, toClientId }
    );
  }

  const requireActiveSourceLink = input.requireActiveSourceLink !== false;
  const runAtomic = <T>(fn: (trx: Knex.Transaction) => Promise<T>): Promise<T> => {
    const maybeTrx = knex as Knex.Transaction;
    if (Boolean(maybeTrx?.isTransaction) && typeof maybeTrx?.transaction === 'function') {
      return withSavepoint(maybeTrx, fn);
    }
    return withTransaction(knex, fn);
  };

  try {
    return await runAtomic(async (trx) => {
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

      const toMappingIdInput =
        typeof input.toMappingId === 'string' ? input.toMappingId.trim() : '';
      const toMappingRow = activeMappings.find(
        (row) => row.clientId === toClientId && (!toMappingIdInput || row.mappingId === toMappingIdInput)
      );

      if (!toMappingRow) {
        throw new EntraContactLinkGuardError(
          'INACTIVE_MAPPING',
          `No active confirmed destination Entra mapping exists for client ${toClientId}.`,
          {
            toClientId,
            toMappingId: toMappingIdInput || null,
            managedTenantId: resolvedManagedTenantId,
          }
        );
      }

      const actualToRevision = toMappingRow.revision;
      if (
        input.expectedToMappingRevision !== undefined &&
        (!Number.isInteger(actualToRevision) || actualToRevision !== input.expectedToMappingRevision)
      ) {
        throw new EntraContactLinkGuardError(
          'STALE_MAPPING_REVISION',
          `Destination Entra mapping revision ${actualToRevision} does not match expected revision ${input.expectedToMappingRevision}.`,
          {
            toClientId,
            toMappingId: toMappingRow.mappingId,
            expectedMappingRevision: input.expectedToMappingRevision,
            actualMappingRevision: actualToRevision,
          }
        );
      }

      const resolvedToMappingId = toMappingRow.mappingId;

      const fromMappingIdInput =
        typeof input.fromMappingId === 'string' ? input.fromMappingId.trim() : '';
      const fromMappingRow = activeMappings.find(
        (row) =>
          row.clientId === fromClientId &&
          (!fromMappingIdInput || row.mappingId === fromMappingIdInput)
      );

      if (
        input.expectedFromMappingRevision !== undefined &&
        input.expectedFromMappingRevision !== null
      ) {
        if (!fromMappingRow) {
          throw new EntraContactLinkGuardError(
            'INACTIVE_MAPPING',
            `Expected active source Entra mapping for client ${fromClientId} is no longer active.`,
            {
              fromClientId,
              fromMappingId: fromMappingIdInput || null,
            }
          );
        }
        const actualFromRevision = fromMappingRow.revision;
        if (
          !Number.isInteger(actualFromRevision) ||
          actualFromRevision !== input.expectedFromMappingRevision
        ) {
          throw new EntraContactLinkGuardError(
            'STALE_MAPPING_REVISION',
            `Source Entra mapping revision ${actualFromRevision} does not match expected revision ${input.expectedFromMappingRevision}.`,
            {
              fromClientId,
              fromMappingId: fromMappingRow.mappingId,
              expectedMappingRevision: input.expectedFromMappingRevision,
              actualMappingRevision: actualFromRevision,
            }
          );
        }
      }

      let retiredSourceMappingRow:
        | {
            mapping_id?: string;
            deactivate_excluded_contacts?: unknown;
          }
        | undefined;
      if (!fromMappingRow && fromMappingIdInput) {
        retiredSourceMappingRow = await db
          .table('entra_client_tenant_mappings')
          .where({
            mapping_id: fromMappingIdInput,
            client_id: fromClientId,
            managed_tenant_id: resolvedManagedTenantId,
          })
          .first(['mapping_id', 'deactivate_excluded_contacts']);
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

      // Refuse normal transitions when identity is mid-recovery.
      await assertNotPendingReconciliation(trx, {
        tenantId: input.tenantId,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
        existingLink,
      });

      if (!existingLink?.link_id) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `No canonical Entra link exists for ${input.user.entraObjectId}; cannot transfer from client ${fromClientId}.`,
          {
            fromClientId,
            toClientId,
            entraTenantId: input.user.entraTenantId,
            entraObjectId: input.user.entraObjectId,
          }
        );
      }

      const actualClientId = existingLink.client_id ? String(existingLink.client_id) : null;
      const actualContactNameId = existingLink.contact_name_id
        ? String(existingLink.contact_name_id)
        : null;
      const actualLinkId = String(existingLink.link_id);
      const actualIsActive = Boolean(existingLink.is_active);
      const actualLinkStatus = existingLink.link_status ? String(existingLink.link_status) : null;

      if (
        actualClientId !== fromClientId ||
        actualContactNameId !== fromContactNameId ||
        (input.fromLinkId && actualLinkId !== input.fromLinkId)
      ) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link for ${input.user.entraObjectId} is owned by (${actualClientId ?? 'none'}, ${actualContactNameId ?? 'none'}), not expected source (${fromClientId}, ${fromContactNameId}).`,
          {
            expectedFromClientId: fromClientId,
            expectedFromContactNameId: fromContactNameId,
            actualClientId,
            actualContactNameId,
          }
        );
      }

      if (
        input.expectedPriorLinkStatus !== undefined &&
        actualLinkStatus !== input.expectedPriorLinkStatus
      ) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link ${actualLinkId} status ${actualLinkStatus ?? 'none'} does not match expected ${input.expectedPriorLinkStatus ?? 'none'}.`,
          {
            fromClientId,
            fromContactNameId,
            linkId: actualLinkId,
            expectedPriorLinkStatus: input.expectedPriorLinkStatus,
            actualLinkStatus,
          }
        );
      }

      if (requireActiveSourceLink && !actualIsActive) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link ${actualLinkId} in source client ${fromClientId} is not active; refusing transfer.`,
          {
            fromClientId,
            fromContactNameId,
            linkId: actualLinkId,
            isActive: actualIsActive,
          }
        );
      }

      if (!requireActiveSourceLink && actualIsActive) {
        throw new EntraContactLinkGuardError(
          'PRIOR_OWNER_MISMATCH',
          `Canonical Entra link ${actualLinkId} in source client ${fromClientId} became active since planning; refusing transfer.`,
          {
            fromClientId,
            fromContactNameId,
            linkId: actualLinkId,
            isActive: actualIsActive,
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

      const resolvedFromMappingId =
        fromMappingRow?.mappingId ??
        (retiredSourceMappingRow?.mapping_id ? String(retiredSourceMappingRow.mapping_id) : null) ??
        (fromMappingIdInput || null);
      const sourceMappingOverride = fromMappingRow
        ? fromMappingRow.deactivateExcludedContacts
        : retiredSourceMappingRow
          ? toNullableBooleanValue(
              retiredSourceMappingRow.deactivate_excluded_contacts,
              'deactivate_excluded_contacts'
            )
          : null;

      const effectiveDeactivateSource = actualIsActive
        ? await resolveEffectiveSourceDeactivationPolicy(trx, {
            tenantId: input.tenantId,
            managedTenantId: resolvedManagedTenantId,
            sourceMappingOverride,
            callerFallback: input.deactivateSourceContact,
          })
        : false;

      // Pre-check destination resolution & ownership conflicts strictly read-only BEFORE
      // mutating source client A so ambiguous B-local matches, FOREIGN_OWNER,
      // CONTACT_CLIENT_MISMATCH, or missing email leave A untouched without registering
      // spurious contact update hooks.
      const destPreflight = await preflightEntraContactTransferDestinationInTrx(trx, {
        tenantId: input.tenantId,
        toClientId,
        user: input.user,
        actualLinkId,
      });

      if (destPreflight.status === 'ambiguous') {
        throw new EntraTransferAmbiguousDestinationError({
          candidates: destPreflight.candidates,
          managedTenantId: resolvedManagedTenantId,
          toMappingId: resolvedToMappingId,
          toMappingRevision: actualToRevision,
        });
      }

      const normalizedDestEmail = destPreflight.normalizedDestEmail;
      const now = trx.fn.now();
      const nowIso = new Date().toISOString();

      // 2. Release A's active ownership of the canonical link inside the transaction.
      if (actualIsActive) {
        await db
          .table('entra_contact_links')
          .where({
            link_id: actualLinkId,
            client_id: fromClientId,
            contact_name_id: fromContactNameId,
          })
          .update({
            is_active: false,
            link_status: 'inactive',
            last_synced_at: nowIso,
            updated_at: nowIso,
          });
      }

      // 3. Apply A's effective deactivateExcludedContacts policy.
      //    Always preserve A's contact row, tickets, history, and billing records untouched.
      //    Strict total lock order Step 5: lock all involved existing `contacts` rows
      //    ([fromContactNameId] when creating, or deduplicated [fromContactNameId,
      //    destPreflight.destinationContactId] when reusing an existing destination contact)
      //    in a SINGLE ascending `contact_name_id ASC` `FOR NO KEY UPDATE` pass (after
      //    `entra_contact_links FOR UPDATE` and before any contact write or `planEffectsInTrx`).
      //    This prevents opposite-direction cross-transfer deadlocks (40P01) and serializes
      //    against concurrent `inviteCoManagedSeatTechnician` (`contacts FOR SHARE`) without
      //    blocking FK `FOR KEY SHARE` checks.
      const contactIdsToLock = Array.from(
        new Set(
          destPreflight.status === 'existing'
            ? [fromContactNameId, destPreflight.destinationContactId]
            : [fromContactNameId]
        )
      ).sort(compareCanonical);

      const lockedContactRows = (await db
        .table('contacts')
        .whereIn('contact_name_id', contactIdsToLock)
        .orderBy('contact_name_id', 'asc')
        .forNoKeyUpdate()
        .select([
          'contact_name_id',
          'client_id',
          'email',
          'entra_user_principal_name',
          'is_inactive',
          'entra_sync_status_reason',
          'contact_kind',
        ])) as PreflightDestContactRow[];

      const lockedContactsById = new Map<string, PreflightDestContactRow>();
      for (const row of lockedContactRows) {
        if (row?.contact_name_id) {
          lockedContactsById.set(String(row.contact_name_id), row);
        }
      }

      const lockedSourceRow = lockedContactsById.get(fromContactNameId);
      const sourceContact =
        lockedSourceRow && String(lockedSourceRow.client_id ?? '') === fromClientId
          ? lockedSourceRow
          : undefined;

      let lockedDestContactRow: PreflightDestContactRow | undefined;
      if (destPreflight.status === 'existing') {
        const candidateDest = lockedContactsById.get(destPreflight.destinationContactId);
        if (
          !candidateDest?.contact_name_id ||
          String(candidateDest.client_id ?? '') !== toClientId
        ) {
          throw new EntraContactLinkGuardError(
            'CONTACT_CLIENT_MISMATCH',
            `Destination contact ${destPreflight.destinationContactId} does not belong to client ${toClientId}.`,
            { toClientId, contactNameId: destPreflight.destinationContactId }
          );
        }
        lockedDestContactRow = candidateDest;
      }

      let sourceDeactivated = false;
      if (actualIsActive && effectiveDeactivateSource) {
        if (sourceContact?.contact_name_id && !sourceContact.is_inactive) {
          await trackContactUpdates(trx, input.tenantId, [fromContactNameId], ['is_inactive'], () =>
            db
              .table('contacts')
              .where({
                contact_name_id: fromContactNameId,
                client_id: fromClientId,
                is_inactive: false,
              })
              .update({
                is_inactive: true,
                entra_account_enabled: true,
                entra_sync_status: 'inactive',
                entra_sync_status_reason: 'transferred_out',
                last_entra_sync_at: now,
                updated_at: now,
              })
          );
          sourceDeactivated = true;
        }
      }

      // 4. Resolve destination contact strictly inside client B.
      let destinationContactId: string;
      let destinationResolution: 'prior_history' | 'email_match' | 'created';
      let destContactRow: PreflightDestContactRow;
      let reactivatedDestinationContact = false;
      let fieldsUpdated = false;
      let releasedSourceEmail: string | null = null;
      const sourceContactEmailBeforeRelease =
        sourceContact?.email ? String(sourceContact.email) : null;
      const sourceContactUpnBeforeUpdate =
        sourceContact?.entra_user_principal_name
          ? String(sourceContact.entra_user_principal_name)
          : null;
      const sourceContactNormalizedEmail = normalizeEmail(sourceContactEmailBeforeRelease);

      const releaseSourceEmailIfSame = async () => {
        if (
          !releasedSourceEmail &&
          normalizedDestEmail &&
          sourceContactNormalizedEmail === normalizedDestEmail
        ) {
          await trackContactUpdates(trx, input.tenantId, [fromContactNameId], ['email'], () =>
            db
              .table('contacts')
              .where({
                contact_name_id: fromContactNameId,
                client_id: fromClientId,
              })
              .update({
                email: null,
                updated_at: now,
              })
          );
          releasedSourceEmail = normalizedDestEmail;
        }
      };

      if (destPreflight.status === 'existing') {
        destinationContactId = destPreflight.destinationContactId;
        destinationResolution = destPreflight.destinationResolution;
        destContactRow = lockedDestContactRow!;
      } else {
        // Under contacts(tenant, email) uniqueness, if the transferring source contact in A
        // holds this exact email, release A's primary email claim atomically inside this
        // transaction (preserving A's contact row, UPN, tickets, history, and billing) so the
        // new canonical owner in B can claim it. Unrelated contacts are never touched.
        await releaseSourceEmailIfSame();

        const created = await ContactModel.createContact(
          {
            full_name: fallbackDisplayName(input.user),
            email: destPreflight.normalizedDestEmail,
            client_id: toClientId,
            phone_numbers: buildEntraContactPhoneNumbers(input.user),
            role: input.user.jobTitle || undefined,
            is_inactive: false,
            ...(input.user.mailboxKind === 'shared' ? { contact_kind: 'shared_mailbox' } : {}),
          },
          input.tenantId,
          trx
        );
        destinationContactId = String(created.contact_name_id);
        destinationResolution = 'created';

        const createdRow = (await db
          .table('contacts')
          .where({
            contact_name_id: destinationContactId,
            client_id: toClientId,
          })
          .first([
            'contact_name_id',
            'client_id',
            'email',
            'entra_user_principal_name',
            'is_inactive',
            'entra_sync_status_reason',
            'contact_kind',
          ])) as PreflightDestContactRow | undefined;

        if (!createdRow?.contact_name_id) {
          throw new EntraContactLinkGuardError(
            'CONTACT_CLIENT_MISMATCH',
            `Destination contact ${destinationContactId} does not belong to client ${toClientId}.`,
            { toClientId, contactNameId: destinationContactId }
          );
        }
        destContactRow = createdRow;
      }

      const destContactEmailBeforeUpdate =
        destContactRow?.email ? String(destContactRow.email) : null;
      const destContactUpnBeforeUpdate =
        destContactRow?.entra_user_principal_name
          ? String(destContactRow.entra_user_principal_name)
          : null;

      // 5. Plan cross-boundary effects and re-bind the sole canonical
      //    entra_contact_links row to client B & destinationContactId.
      //    Invariant: whenever any cross-boundary effects are planned (block and/or
      //    enable), destination B stays safely in is_active = false,
      //    link_status = 'pending_reconciliation' until ALL required block and
      //    enable effects complete (never active in both A and B, and never active
      //    before enable succeeds).
      const transitionId = randomUUID();
      const effectRegistry = input.effectRegistry ?? defaultEntraTransitionEffectRegistry;
      const effectPlanContext = {
        tenantId: input.tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
        transitionKind: 'transfer' as const,
        transitionId,
        linkId: actualLinkId,
        sourceClientId: fromClientId,
        sourceContactNameId: fromContactNameId,
        sourceMappingId: resolvedFromMappingId,
        destinationClientId: toClientId,
        destinationContactNameId: destinationContactId,
        destinationMappingId: resolvedToMappingId,
        sourceDeactivated,
        reason:
          destinationResolution === 'prior_history'
            ? 'transferred_return'
            : 'ownership_transfer',
        snapshotId: input.snapshotId ?? null,
        snapshotRevision: input.snapshotRevision ?? null,
        syncRunId: input.syncRunId ?? null,
        metadata: {
          user: buildPortalTransitionUserSnapshot(input.user),
          ...(input.sourcePortalPolicy ? { sourcePortalPolicy: input.sourcePortalPolicy } : {}),
          ...(input.destinationPortalPolicy
            ? { destinationPortalPolicy: input.destinationPortalPolicy }
            : {}),
        },
      };
      const plannedEffects = await effectRegistry.planEffectsInTrx(trx, effectPlanContext);
      const hasPendingEffects = plannedEffects.length > 0;
      const finalLinkStatus: 'active' | 'pending_reconciliation' = hasPendingEffects
        ? ENTRA_PENDING_RECONCILIATION_LINK_STATUS
        : 'active';
      const finalLinkIsActive = !hasPendingEffects;
      const nextLinkMetadata = mergeSnapshotWatermarkIntoLinkMetadata(
        existingLink.metadata,
        snapshotFreshness,
        hasPendingEffects
          ? {
              pendingReconciliationTransitionId: transitionId,
              pendingReconciliationMappingId: resolvedToMappingId,
            }
          : {
              pendingReconciliationTransitionId: undefined,
              pendingReconciliationMappingId: undefined,
            }
      );

      await db
        .table('entra_contact_links')
        .where({
          link_id: actualLinkId,
          entra_tenant_id: input.user.entraTenantId,
          entra_object_id: input.user.entraObjectId,
        })
        .update({
          client_id: toClientId,
          contact_name_id: destinationContactId,
          is_active: finalLinkIsActive,
          link_status: finalLinkStatus,
          last_seen_at: nowIso,
          last_synced_at: nowIso,
          metadata: trx.raw('?::jsonb', [JSON.stringify(nextLinkMetadata)]),
          updated_at: nowIso,
        });

      // Update destination contact:
      // - For reused B contact: restore ONLY sync-managed state (never reactivate manually
      //   deactivated contacts), apply configured field sync, preserve manual fields, restore
      //   no revoked privileges.
      // - For newly created B contact: stamp Entra bookkeeping metadata and queue single contact.created.
      if (destinationResolution === 'created') {
        await db
          .table('contacts')
          .where({
            contact_name_id: destinationContactId,
            client_id: toClientId,
          })
          .update({
            ...(input.user.mailboxKind === 'shared' ? { contact_kind: 'shared_mailbox' } : {}),
            entra_object_id: input.user.entraObjectId,
            entra_sync_source: 'entra_sync',
            last_entra_sync_at: now,
            entra_user_principal_name: input.user.userPrincipalName,
            entra_account_enabled: input.user.accountEnabled,
            entra_sync_status: 'active',
            entra_sync_status_reason: null,
            updated_at: now,
          });
        const finalRow = await ContactModel.getContactById(
          destinationContactId,
          input.tenantId,
          trx
        );
        queueContactCreated(trx, input.tenantId, (finalRow ?? destContactRow) as any);
      } else {
        const destReason = destContactRow.entra_sync_status_reason
          ? String(destContactRow.entra_sync_status_reason)
          : null;
        const destContactKind = destContactRow.contact_kind
          ? String(destContactRow.contact_kind)
          : null;
        const destIsInactive = Boolean(destContactRow.is_inactive);
        const canReactivate = canReactivateEntraContactOnSync(
          {
            isInactive: destIsInactive,
            entraSyncStatusReason: destReason,
            contactKind: destContactKind,
          },
          input.user
        );

        const syncedFieldPatch = buildContactFieldSyncPatch(
          input.user,
          input.fieldSyncConfig || {}
        );
        const { phone_numbers, ...directContactPatch } = syncedFieldPatch as Record<
          string,
          unknown
        > & {
          phone_numbers?: unknown;
        };

        const destCurrentEmail = normalizeEmail(
          destContactRow.email ? String(destContactRow.email) : null
        );
        const wantsEmailRestore =
          normalizedDestEmail !== null &&
          (destCurrentEmail === null ||
            (typeof directContactPatch.email === 'string' &&
              normalizeEmail(directContactPatch.email) === normalizedDestEmail));

        if (wantsEmailRestore && destCurrentEmail !== normalizedDestEmail) {
          await releaseSourceEmailIfSame();
          if (destCurrentEmail === null && directContactPatch.email === undefined) {
            directContactPatch.email = normalizedDestEmail;
          }
        }

        await trackContactUpdates(
          trx,
          input.tenantId,
          [destinationContactId],
          entraContactEventKeys(input.user, input.fieldSyncConfig),
          async () => {
            fieldsUpdated = await detectContactFieldChangesInTrx(
              trx,
              input.tenantId,
              toClientId,
              destinationContactId,
              directContactPatch,
              phone_numbers as ContactPhoneNumberInput[] | undefined
            );

            if (phone_numbers !== undefined) {
              await ContactModel.updateContact(
                destinationContactId,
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
              : !destContactRow.is_inactive
                ? {
                    entra_sync_status: 'active',
                    entra_sync_status_reason: null,
                  }
                : {};

            await db
              .table('contacts')
              .where({
                contact_name_id: destinationContactId,
                client_id: toClientId,
              })
              .update({
                ...(input.user.mailboxKind === 'shared' && (!destIsInactive || canReactivate)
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
        reactivatedDestinationContact = canReactivate;
      }

      // 6. Clear open retained-exclusion discrepancy queue items for the participating
      // source and destination clients in a single ascending queue_item_id lock pass
      // (unless deferred to a transaction-wide batch pass by a multi-link caller).
      if (!input.skipQueueDiscrepancyCleanup) {
        await clearExcludedContactRetainedDiscrepanciesBatchWithDb(trx, {
          tenantId: input.tenantId,
          entraTenantId: input.user.entraTenantId,
          targets: [
            { clientId: fromClientId, entraObjectId: input.user.entraObjectId },
            { clientId: toClientId, entraObjectId: input.user.entraObjectId },
          ],
          clearedReason: 'transferred',
          snapshotId: input.snapshotId,
          snapshotRevision: input.snapshotRevision,
        });
      }

      // 7. Record additive transfer transition history and persist any planned
      //    cross-boundary effects atomically inside the same transaction.
      await recordEntraContactLinkTransition(trx, {
        transitionId,
        tenantId: input.tenantId,
        linkId: actualLinkId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
        transitionKind: 'transfer',
        reason:
          destinationResolution === 'prior_history'
            ? 'transferred_return'
            : 'ownership_transfer',
        fromClientId,
        fromContactNameId,
        fromMappingId: resolvedFromMappingId,
        toClientId,
        toContactNameId: destinationContactId,
        toMappingId: resolvedToMappingId,
        sourceDeactivated,
        discrepancySurfaced: false,
        snapshotId: input.snapshotId,
        snapshotRevision: input.snapshotRevision,
        syncRunId: input.syncRunId,
        metadata: {
          destinationResolution,
          reactivatedDestinationContact,
          fieldsUpdated,
          sourcePolicyDeactivate: effectiveDeactivateSource,
          returnedToPriorClient: destinationResolution === 'prior_history',
          priorLinkWasActive: actualIsActive,
          pendingReconciliation: hasPendingEffects,
          ...(input.snapshotCollectedAt ? { snapshotCollectedAt: input.snapshotCollectedAt } : {}),
          ...(releasedSourceEmail ? { releasedSourceEmail } : {}),
        },
      });

      const persistedEffects = await persistPlannedEntraTransitionEffectsInTrx(trx, {
        context: effectPlanContext,
        plannedEffects,
      });

      // S12 (F038): Read-only detection of suspect legacy co-managed seat assignments
      // (`contact_id IS NULL`) on the source or destination client. Never revokes,
      // withdraws, deactivates, or backfills `contact_id` by email.
      await recordSuspectLegacyCoManagedSeatReviewsInTrx(trx, {
        tenantId: input.tenantId,
        managedTenantId: resolvedManagedTenantId,
        entraTenantId: input.user.entraTenantId,
        entraObjectId: input.user.entraObjectId,
        triggerKind: 'transfer',
        clientIds: [fromClientId, toClientId],
        candidateEmails: collectNormalizedIdentityEmails({
          email: input.user.email,
          userPrincipalName: input.user.userPrincipalName,
          contactEmails: [
            sourceContactEmailBeforeRelease,
            sourceContactUpnBeforeUpdate,
            destContactEmailBeforeUpdate,
            destContactUpnBeforeUpdate,
          ],
        }),
        transitionId,
        linkId: actualLinkId,
        sourceClientId: fromClientId,
        sourceContactNameId: fromContactNameId,
        destinationClientId: toClientId,
        destinationContactNameId: destinationContactId,
        entraDisplayName: input.user.displayName,
        entraEmail: input.user.email,
        entraUserPrincipalName: input.user.userPrincipalName,
        snapshotId: input.snapshotId ?? null,
        snapshotRevision: input.snapshotRevision ?? null,
        syncRunId: input.syncRunId ?? null,
        reason:
          destinationResolution === 'prior_history'
            ? 'transferred_return'
            : 'ownership_transfer',
      });

      return {
        action: 'transferred' as const,
        linkId: actualLinkId,
        linkStatus: finalLinkStatus,
        transitionId,
        fromClientId,
        fromContactNameId,
        toClientId,
        toContactNameId: destinationContactId,
        destinationResolution,
        sourceDeactivated,
        reactivatedDestinationContact,
        fieldsUpdated,
        pendingEffectIds: persistedEffects.insertedEffectIds,
      };
    });
  } catch (error) {
    if (error instanceof EntraTransferAmbiguousDestinationError) {
      // Source client A was not mutated; queue the B-local ambiguity cleanly on the
      // caller's connection/transaction.
      const queued = await queueAmbiguousEntraMatchWithDb(knex, {
        tenantId: input.tenantId,
        managedTenantId: error.managedTenantId,
        clientId: toClientId,
        mappingId: error.toMappingId,
        mappingRevision: error.toMappingRevision,
        user: input.user,
        candidates: error.candidates,
      });
      return {
        action: 'ambiguous',
        queueItemId: queued.queueItemId,
        fromClientId,
        fromContactNameId,
        toClientId,
        sourceDeactivated: false,
        candidates: error.candidates,
      };
    }
    throw error;
  }
}

export async function executeEntraContactTransfer(
  input: ExecuteEntraContactTransferInput
): Promise<ExecuteEntraContactTransferResult> {
  return runWithTenant(input.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return executeEntraContactTransferWithDb(knex, input);
  });
}

export type EntraTransferDestinationPreviewBlockedCode =
  | 'FOREIGN_OWNER'
  | 'CONTACT_CLIENT_MISMATCH'
  | 'MISSING_EMAIL';

export type EntraTransferDestinationPreviewResult =
  | {
      bucket: 'create' | 'link' | 'needs_decision';
      willReactivate: boolean;
      blocked?: false;
      destinationContactNameId?: string | null;
    }
  | {
      bucket: 'no_change';
      willReactivate: false;
      blocked: true;
      blockedCode: EntraTransferDestinationPreviewBlockedCode;
      message: string;
    };

/**
 * Strictly read-only classification of an incoming transfer destination for `dryRun: true`.
 * Reuses `preflightEntraContactTransferDestinationInTrx` so `prior_history`, single
 * `email_match`, `CONTACT_CLIENT_MISMATCH`, `FOREIGN_OWNER`, and missing-email checks
 * match real transfer execution identically.
 */
export async function previewEntraContactTransferDestinationWithDb(
  knex: Knex,
  params: {
    tenantId: string;
    toClientId: string;
    user: EntraSyncUser;
    actualLinkId?: string | null;
  }
): Promise<EntraTransferDestinationPreviewResult> {
  try {
    const preflight = await preflightEntraContactTransferDestinationInTrx(knex, {
      tenantId: params.tenantId,
      toClientId: params.toClientId,
      user: params.user,
      actualLinkId: params.actualLinkId,
    });

    if (preflight.status === 'ambiguous') {
      return { bucket: 'needs_decision', willReactivate: false };
    }
    if (preflight.status === 'create') {
      return { bucket: 'create', willReactivate: false };
    }

    return {
      bucket: 'link',
      willReactivate: canReactivateEntraContactOnSync(
        {
          isInactive: Boolean(preflight.destContactRow.is_inactive),
          entraSyncStatusReason: preflight.destContactRow.entra_sync_status_reason
            ? String(preflight.destContactRow.entra_sync_status_reason)
            : null,
          contactKind: preflight.destContactRow.contact_kind
            ? String(preflight.destContactRow.contact_kind)
            : null,
        },
        params.user
      ),
      destinationContactNameId: preflight.destinationContactId,
    };
  } catch (error) {
    if (
      isEntraContactLinkGuardError(error) &&
      (error.code === 'FOREIGN_OWNER' || error.code === 'CONTACT_CLIENT_MISMATCH')
    ) {
      return {
        bucket: 'no_change',
        willReactivate: false,
        blocked: true,
        blockedCode: error.code,
        message: error.message,
      };
    }
    if (
      error instanceof Error &&
      error.message.includes('Cannot create destination contact for Entra transfer without email/UPN.')
    ) {
      return {
        bucket: 'no_change',
        willReactivate: false,
        blocked: true,
        blockedCode: 'MISSING_EMAIL',
        message: error.message,
      };
    }
    throw error;
  }
}

export async function previewEntraContactTransferDestination(params: {
  tenantId: string;
  toClientId: string;
  user: EntraSyncUser;
  actualLinkId?: string | null;
}): Promise<EntraTransferDestinationPreviewResult> {
  return runWithTenant(params.tenantId, async () => {
    const { knex } = await createTenantKnex();
    return previewEntraContactTransferDestinationWithDb(knex, params);
  });
}
