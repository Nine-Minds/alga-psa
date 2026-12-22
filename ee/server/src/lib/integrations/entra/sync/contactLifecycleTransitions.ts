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
import { lockEntraIdentityAdvisoryInTrx } from './identityLock';
import {
  executeEntraContactTransferWithDb,
  type ExecuteEntraContactTransferResult,
} from './contactTransferCommand';
import {
  canReactivateEntraContactOnSync,
  isExclusionReasonDeactivatable,
  recordEntraContactLinkTransition,
} from './contactTransitionHistory';
import type {
  EntraDirectorySyncPlan,
  EntraPriorCanonicalLink,
  EntraSyncDepartureTransition,
  EntraSyncExclusionTransition,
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

/**
 * Acquires canonical lock stages 1 and 2 before stage 3 (`pg_advisory_xact_lock`)
 * for exclusion and departure lifecycle transitions:
 *   1. `entra_managed_tenants` (`FOR UPDATE`, `managed_tenant_id ASC` when looked up by directory)
 *   2. `entra_client_tenant_mappings` (`FOR UPDATE`, `mapping_id ASC`)
 *
 * Unlike transfer/return/upsert, exclusion and departure preserve existing no-op /
 * non-throwing semantics if a directory or mapping row is absent or inactive; locking
 * whatever rows exist in canonical order prevents FK/lock-order inversions (`40P01`)
 * against directory-first writers.
 */
async function lockDirectoryAndClientMappingsForLifecycleInTrx(
  trx: Knex.Transaction,
  params: {
    tenantId: string;
    managedTenantId?: string | null;
    entraTenantId: string;
    clientId: string;
  }
): Promise<void> {
  const db = tenantDb(trx, params.tenantId);
  const requestedManagedTenantId =
    typeof params.managedTenantId === 'string' ? params.managedTenantId.trim() : '';

  // Canonical lock order step 1: lock entra_managed_tenants FOR UPDATE.
  let lockedManagedTenantIds: string[] = [];
  if (requestedManagedTenantId) {
    const managedTenantQuery = db
      .table('entra_managed_tenants')
      .where({ managed_tenant_id: requestedManagedTenantId });
    const managedTenantRow = (await (
      typeof managedTenantQuery.forUpdate === 'function'
        ? managedTenantQuery.forUpdate()
        : managedTenantQuery
    ).first(['managed_tenant_id'])) as { managed_tenant_id?: string } | undefined;

    if (managedTenantRow?.managed_tenant_id) {
      lockedManagedTenantIds = [String(managedTenantRow.managed_tenant_id)];
    }
  } else {
    const managedTenantQuery = db
      .table('entra_managed_tenants')
      .where({ entra_tenant_id: params.entraTenantId });
    if (typeof managedTenantQuery.orderBy === 'function') {
      managedTenantQuery.orderBy('managed_tenant_id', 'asc');
    }
    const lockedQuery =
      typeof managedTenantQuery.forUpdate === 'function'
        ? managedTenantQuery.forUpdate()
        : managedTenantQuery;
    const managedTenantRows =
      typeof lockedQuery.select === 'function'
        ? ((await lockedQuery.select(['managed_tenant_id'])) as Array<{
            managed_tenant_id?: string;
          }>)
        : ([await lockedQuery.first(['managed_tenant_id'])].filter(Boolean) as Array<{
            managed_tenant_id?: string;
          }>);
    lockedManagedTenantIds = managedTenantRows
      .map((row) => (row?.managed_tenant_id ? String(row.managed_tenant_id) : ''))
      .filter(Boolean);
  }

  // Canonical lock order step 2: lock client mapping rows for the locked directory(ies)
  // in mapping_id ASC order before acquiring stage 3 (per-identity advisory lock).
  if (lockedManagedTenantIds.length === 0) {
    return;
  }

  const mappingQuery =
    lockedManagedTenantIds.length === 1
      ? db.table('entra_client_tenant_mappings').where({
          managed_tenant_id: lockedManagedTenantIds[0],
          client_id: params.clientId,
        })
      : db.table('entra_client_tenant_mappings').where({
          client_id: params.clientId,
        });

  if (lockedManagedTenantIds.length > 1 && typeof mappingQuery.whereIn === 'function') {
    mappingQuery.whereIn('managed_tenant_id', lockedManagedTenantIds);
  }
  if (typeof mappingQuery.orderBy === 'function') {
    mappingQuery.orderBy('mapping_id', 'asc');
  }

  const lockedMappingQuery =
    typeof (mappingQuery as { forUpdate?: unknown }).forUpdate === 'function'
      ? (mappingQuery as Knex.QueryBuilder).forUpdate()
      : mappingQuery;

  if (typeof lockedMappingQuery.select === 'function') {
    await lockedMappingQuery.select(['mapping_id']);
  } else {
    await lockedMappingQuery.first(['mapping_id']);
  }
}

// ============================================================================
// F026: Confirmed Exclusion Reconciliation
// ============================================================================

export interface ApplyEntraContactExclusionInput {
  tenantId: string;
  managedTenantId?: string | null;
  transition: EntraSyncExclusionTransition;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  syncRunId?: string | null;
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

    // Canonical lock order steps 1–2: lock entra_managed_tenants and
    // entra_client_tenant_mappings FOR UPDATE before acquiring stage 3 so
    // retained-exclusion queue INSERTs (FK on entra_managed_tenants) cannot
    // invert lock order against directory-first writers.
    await lockDirectoryAndClientMappingsForLifecycleInTrx(trx, {
      tenantId: input.tenantId,
      managedTenantId: input.managedTenantId,
      entraTenantId: transition.identity.entraTenantId,
      clientId,
    });

    // Canonical lock order step 3: acquire per-identity advisory lock before
    // locking entra_contact_links (step 4) and reconciliation queue rows (step 5).
    await lockEntraIdentityAdvisoryInTrx(trx, {
      tenantId: input.tenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
    });

    // Lock the canonical link scoped strictly to priorOwner.clientId.
    const linkQuery = db.table('entra_contact_links').where({
      client_id: clientId,
      entra_tenant_id: transition.identity.entraTenantId,
      entra_object_id: transition.identity.entraObjectId,
      is_active: true,
    });
    if (transition.priorOwner?.contactNameId) {
      linkQuery.andWhere('contact_name_id', transition.priorOwner.contactNameId);
    }

    const linkRow = await (
      typeof linkQuery.forUpdate === 'function' ? linkQuery.forUpdate() : linkQuery
    ).first(['link_id', 'contact_name_id', 'client_id', 'is_active']);

    if (!linkRow?.link_id) {
      return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
    }

    const linkId = String(linkRow.link_id);
    const contactNameId = String(linkRow.contact_name_id);

    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first(['contact_name_id', 'is_inactive', 'entra_sync_status_reason']);

    if (!contactRow?.contact_name_id) {
      return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
    }

    const now = trx.fn.now();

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

      const { transitionId } = await recordEntraContactLinkTransition(trx, {
        tenantId: input.tenantId,
        linkId,
        managedTenantId: input.managedTenantId ?? null,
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
        },
      });

      return {
        action: 'deactivated' as const,
        deactivated: true,
        discrepancySurfaced: false,
        linkId,
        contactNameId,
        transitionId,
      };
    }

    // Effective policy is false (retain contact active) -> keep contact and link untouched,
    // persist/deduplicate client-scoped discrepancy queue entry, and record transition history
    // when first surfaced.
    if (contactRow.is_inactive) {
      return { action: 'noop' as const, deactivated: false, discrepancySurfaced: false };
    }

    const discrepancy = await queueExcludedContactRetainedDiscrepancyWithDb(trx, {
      tenantId: input.tenantId,
      clientId,
      managedTenantId: input.managedTenantId ?? null,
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
        managedTenantId: input.managedTenantId ?? null,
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
}

/**
 * Reconciles a single active `entra_contact_links` row orphaned by unmapping or
 * retargeting its owning mapping row inside the caller's transaction (F008).
 *
 * Always records an `exclusion` transition (never a `departure` transition and
 * never `disabled_upstream`/`deleted_upstream`). When `deactivateContact` is
 * `true`, deactivates sync-eligible active contacts with `excluded_by_filter`
 * via `trackContactUpdates` while preserving manual-inactivity protection. When
 * `deactivateContact` is `false`, leaves the local contact record untouched and
 * releases only the orphaned link.
 */
export async function applyEntraMappingRetirementLinkExclusionInTrx(
  trx: Knex.Transaction,
  input: ApplyEntraMappingRetirementLinkExclusionInput
): Promise<ApplyEntraMappingRetirementLinkExclusionResult> {
  const db = tenantDb(trx, input.tenantId);
  const now = trx.fn.now();

  const linkRow = await db
    .table('entra_contact_links')
    .where({
      link_id: input.linkId,
      client_id: input.clientId,
      entra_tenant_id: input.entraTenantId,
      entra_object_id: input.entraObjectId,
      is_active: true,
    })
    .first(['link_id', 'contact_name_id', 'client_id', 'is_active']);

  if (!linkRow?.link_id) {
    return {
      linkId: input.linkId,
      contactNameId: input.contactNameId,
      entraObjectId: input.entraObjectId,
      linkDeactivated: false,
      contactDeactivated: false,
      preservedManualInactivity: false,
      transitionId: null,
    };
  }

  const linkId = String(linkRow.link_id);
  const contactNameId = String(linkRow.contact_name_id);

  let contactDeactivated = false;
  let preservedManualInactivity = false;

  if (input.deactivateContact) {
    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: input.clientId,
      })
      .first(['contact_name_id', 'is_inactive', 'entra_sync_status_reason']);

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

  const { transitionId } = await recordEntraContactLinkTransition(trx, {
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

  return {
    linkId,
    contactNameId,
    entraObjectId: input.entraObjectId,
    linkDeactivated: true,
    contactDeactivated,
    preservedManualInactivity,
    transitionId,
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
  markInactiveWhenDisabled?: boolean;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  syncRunId?: string | null;
}

export interface ApplyEntraContactDepartureResult {
  action: 'deactivated' | 'already_inactive' | 'protected_shared_mailbox' | 'noop';
  deactivated: boolean;
  linkId?: string;
  contactNameId?: string;
  transitionId?: string;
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

    // Canonical lock order steps 1–2: lock entra_managed_tenants and
    // entra_client_tenant_mappings FOR UPDATE before acquiring stage 3.
    await lockDirectoryAndClientMappingsForLifecycleInTrx(trx, {
      tenantId: input.tenantId,
      managedTenantId: input.managedTenantId,
      entraTenantId: transition.identity.entraTenantId,
      clientId,
    });

    // Canonical lock order step 3: acquire per-identity advisory lock before
    // locking entra_contact_links (step 4) and reconciliation queue rows (step 5).
    await lockEntraIdentityAdvisoryInTrx(trx, {
      tenantId: input.tenantId,
      entraTenantId: transition.identity.entraTenantId,
      entraObjectId: transition.identity.entraObjectId,
    });

    const linkQuery = db.table('entra_contact_links').where({
      client_id: clientId,
      entra_tenant_id: transition.identity.entraTenantId,
      entra_object_id: transition.identity.entraObjectId,
    });
    if (transition.priorOwner?.contactNameId) {
      linkQuery.andWhere('contact_name_id', transition.priorOwner.contactNameId);
    }

    const linkRow = await (
      typeof linkQuery.forUpdate === 'function' ? linkQuery.forUpdate() : linkQuery
    ).first(['link_id', 'contact_name_id', 'client_id', 'is_active']);

    if (!linkRow?.link_id) {
      return { action: 'noop' as const, deactivated: false };
    }

    const linkId = String(linkRow.link_id);
    const contactNameId = String(linkRow.contact_name_id);

    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first(['contact_name_id', 'is_inactive', 'contact_kind', 'entra_sync_status_reason']);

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
      return {
        action: 'already_inactive' as const,
        deactivated: false,
        linkId,
        contactNameId,
      };
    }

    const now = trx.fn.now();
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

    const { transitionId } = await recordEntraContactLinkTransition(trx, {
      tenantId: input.tenantId,
      linkId,
      managedTenantId: input.managedTenantId ?? null,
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
      },
    });

    return {
      action: 'deactivated' as const,
      deactivated: true,
      linkId,
      contactNameId,
      transitionId,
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
  priorLink: EntraPriorCanonicalLink;
  user: EntraSyncUser;
  fieldSyncConfig?: Record<string, unknown>;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  syncRunId?: string | null;
}

export interface ApplyEntraContactReturnResult {
  action: 'returned';
  linkId: string;
  contactNameId: string;
  reactivated: boolean;
  preservedManualInactivity: boolean;
  fieldsUpdated: boolean;
  transitionId: string;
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

    // 1. Canonical lock order step 1: resolve managed_tenant_id (unlocked if omitted)
    //    and lock entra_managed_tenants FOR UPDATE before mappings and contact links.
    const mappingIdInput = typeof input.mappingId === 'string' ? input.mappingId.trim() : '';
    const requestedManagedTenantId =
      typeof input.managedTenantId === 'string' ? input.managedTenantId.trim() : '';

    let candidateManagedTenantId = requestedManagedTenantId;
    if (!candidateManagedTenantId) {
      const lookupQuery = db
        .table('entra_client_tenant_mappings as m')
        .where({
          'm.client_id': clientId,
          'm.is_active': true,
          'm.mapping_state': 'mapped',
          't.entra_tenant_id': input.user.entraTenantId,
        })
        .select({ managed_tenant_id: 'm.managed_tenant_id' });
      db.tenantJoin(
        lookupQuery,
        'entra_managed_tenants as t',
        'm.managed_tenant_id',
        't.managed_tenant_id'
      );
      if (mappingIdInput) {
        lookupQuery.andWhere('m.mapping_id', mappingIdInput);
      }
      const lookupRow = (await lookupQuery.first()) as
        | { managed_tenant_id?: string }
        | undefined;
      candidateManagedTenantId = lookupRow?.managed_tenant_id
        ? String(lookupRow.managed_tenant_id)
        : '';
    }

    if (!candidateManagedTenantId) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        `No active confirmed Entra mapping exists for client ${clientId}.`,
        { clientId, mappingId: mappingIdInput || null }
      );
    }

    const managedTenantQuery = db
      .table('entra_managed_tenants')
      .where({ managed_tenant_id: candidateManagedTenantId });
    const managedTenantRow = (await (
      typeof managedTenantQuery.forUpdate === 'function'
        ? managedTenantQuery.forUpdate()
        : managedTenantQuery
    ).first(['managed_tenant_id', 'entra_tenant_id'])) as
      | { managed_tenant_id?: string; entra_tenant_id?: string }
      | undefined;

    if (
      !managedTenantRow?.managed_tenant_id ||
      normalizeEntraId(String(managedTenantRow.entra_tenant_id ?? '')) !==
        normalizeEntraId(input.user.entraTenantId)
    ) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        `No active confirmed Entra mapping exists for client ${clientId}.`,
        { clientId, mappingId: mappingIdInput || null }
      );
    }

    const resolvedManagedTenantId = String(managedTenantRow.managed_tenant_id);

    // 2. Canonical lock order step 2: lock active confirmed mapping row in mapping_id ASC order.
    const mappingQuery = db
      .table('entra_client_tenant_mappings')
      .where({
        managed_tenant_id: resolvedManagedTenantId,
        client_id: clientId,
        is_active: true,
        mapping_state: 'mapped',
      });
    if (mappingIdInput) {
      mappingQuery.andWhere('mapping_id', mappingIdInput);
    }
    if (typeof mappingQuery.orderBy === 'function') {
      mappingQuery.orderBy('mapping_id', 'asc');
    }

    const mappingRow = await (
      typeof (mappingQuery as { forUpdate?: unknown }).forUpdate === 'function'
        ? (mappingQuery as Knex.QueryBuilder).forUpdate()
        : mappingQuery
    ).first(['mapping_id', 'managed_tenant_id', 'revision']);

    if (!mappingRow?.mapping_id) {
      throw new EntraContactLinkGuardError(
        'INACTIVE_MAPPING',
        `No active confirmed Entra mapping exists for client ${clientId}.`,
        { clientId, mappingId: mappingIdInput || null }
      );
    }

    const actualRevision = Number(mappingRow.revision);
    if (
      input.expectedMappingRevision !== undefined &&
      (!Number.isInteger(actualRevision) || actualRevision !== input.expectedMappingRevision)
    ) {
      throw new EntraContactLinkGuardError(
        'STALE_MAPPING_REVISION',
        `Entra mapping revision ${actualRevision} does not match expected revision ${input.expectedMappingRevision}.`,
        {
          clientId,
          mappingId: String(mappingRow.mapping_id),
          expectedMappingRevision: input.expectedMappingRevision,
          actualMappingRevision: actualRevision,
        }
      );
    }

    const resolvedMappingId = String(mappingRow.mapping_id);

    // 3. Canonical lock order step 3: acquire per-identity advisory lock.
    await lockEntraIdentityAdvisoryInTrx(trx, {
      tenantId: input.tenantId,
      entraTenantId: input.user.entraTenantId,
      entraObjectId: input.user.entraObjectId,
    });

    // 4. Canonical lock order step 4: lock canonical link row and verify inactive prior ownership.
    const linkQuery = db.table('entra_contact_links').where({
      entra_tenant_id: input.user.entraTenantId,
      entra_object_id: input.user.entraObjectId,
    });
    const existingLink = await (
      typeof linkQuery.forUpdate === 'function' ? linkQuery.forUpdate() : linkQuery
    ).first(['link_id', 'client_id', 'contact_name_id', 'is_active', 'link_status']);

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
    if (
      actualClientId !== clientId ||
      actualContactNameId !== input.priorLink.contactNameId ||
      Boolean(existingLink.is_active)
    ) {
      throw new EntraContactLinkGuardError(
        'PRIOR_OWNER_MISMATCH',
        `Prior Entra contact link for ${input.user.entraObjectId} does not match expected inactive link (${clientId}, ${input.priorLink.contactNameId}).`,
        {
          clientId,
          expectedContactNameId: input.priorLink.contactNameId,
          actualClientId,
          actualContactNameId,
          actualIsActive: Boolean(existingLink.is_active),
        }
      );
    }

    const linkId = String(existingLink.link_id);
    const contactNameId = actualContactNameId;

    // 3. Load verified local contact in clientId.
    const contactRow = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: clientId,
      })
      .first(['contact_name_id', 'client_id', 'is_inactive', 'entra_sync_status_reason', 'contact_kind']);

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

    // 4. Re-bind canonical link active on the verified local contact.
    await db
      .table('entra_contact_links')
      .where({
        link_id: linkId,
        client_id: clientId,
        contact_name_id: contactNameId,
      })
      .update({
        is_active: true,
        link_status: 'active',
        last_seen_at: nowIso,
        last_synced_at: nowIso,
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

    // 7. Insert return transition history row inside the same transaction.
    const { transitionId } = await recordEntraContactLinkTransition(trx, {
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
      },
    });

    return {
      action: 'returned' as const,
      linkId,
      contactNameId,
      reactivated: canReactivate,
      preservedManualInactivity,
      fieldsUpdated,
      transitionId,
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

    try {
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
        toClientId: transition.toClientId,
        toMappingId: transition.toMappingId,
        expectedToMappingRevision: expectedToRevision,
        user: transition.user,
        fieldSyncConfig: options?.fieldSyncConfig,
        snapshotId: plan.snapshotId,
        snapshotRevision: plan.snapshotRevision,
        syncRunId: options?.syncRunId ?? null,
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
