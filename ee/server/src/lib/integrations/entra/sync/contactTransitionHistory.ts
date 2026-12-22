import { randomUUID } from 'crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { normalizeEntraId } from '../ownership/criteria';
import type { EntraSyncUser } from './types';
import { DEACTIVATABLE_EXCLUSION_REASONS } from './userFilterPipeline';

export type EntraContactLinkTransitionKind = 'transfer' | 'exclusion' | 'departure' | 'return';

/**
 * Values of `contacts.entra_sync_status_reason` written exclusively by Entra sync
 * deactivation paths. Only contacts carrying one of these sync-managed reasons may
 * be automatically reactivated on return or return-transfer; manually deactivated
 * contacts (`is_inactive = true` with `entra_sync_status_reason IS NULL`) must
 * remain inactive.
 */
export const ENTRA_SYNC_MANAGED_INACTIVE_REASONS = [
  'excluded_by_filter',
  'disabled_upstream',
  'deleted_upstream',
  'transferred_out',
] as const;

export type EntraSyncManagedInactiveReason =
  (typeof ENTRA_SYNC_MANAGED_INACTIVE_REASONS)[number];

const SYNC_MANAGED_INACTIVE_REASON_SET = new Set<string>(ENTRA_SYNC_MANAGED_INACTIVE_REASONS);

export function isEntraSyncManagedInactiveReason(
  reason: string | null | undefined
): reason is EntraSyncManagedInactiveReason {
  if (typeof reason !== 'string') {
    return false;
  }
  return SYNC_MANAGED_INACTIVE_REASON_SET.has(reason.trim());
}

/**
 * Whether an exclusion reason is eligible for deactivation or policy-retained
 * exclusion discrepancy surfacing. Non-deactivatable exclusions (such as
 * `shared_mailbox`, `service_account`, or `missing_identity`) are neither
 * deactivated nor surfaced as retained-exclusion discrepancies.
 */
export function isExclusionReasonDeactivatable(
  unassignedReason: 'excluded' | 'no_matching_rule',
  exclusionReason: string
): boolean {
  if (unassignedReason === 'no_matching_rule') {
    return true;
  }
  return DEACTIVATABLE_EXCLUSION_REASONS.includes(
    exclusionReason as (typeof DEACTIVATABLE_EXCLUSION_REASONS)[number]
  );
}

/**
 * Shared guard determining whether a returning or transferred-in Entra user may
 * reactivate an inactive local contact.
 *
 * Rules:
 *   - Active contacts return `false` (no reactivation needed).
 *   - Manually deactivated contacts (`entraSyncStatusReason` null/empty) NEVER
 *     reactivate automatically.
 *   - An upstream-disabled user (`accountEnabled === false`) may ONLY reactivate
 *     a contact when it is a shared mailbox (`mailboxKind === 'shared'`) whose
 *     local contact is explicitly classified as `contact_kind === 'shared_mailbox'`
 *     and was previously disabled upstream (`disabled_upstream`). Pre-reconciliation
 *     `'person'` or legacy `null` `contact_kind` contacts stay inactive.
 *   - An upstream-enabled user reactivates only sync-managed inactive reasons
 *     (`ENTRA_SYNC_MANAGED_INACTIVE_REASONS`).
 */
export function canReactivateEntraContactOnSync(
  contact: {
    isInactive: boolean;
    entraSyncStatusReason: string | null | undefined;
    contactKind?: string | null | undefined;
  },
  user: Pick<EntraSyncUser, 'accountEnabled' | 'mailboxKind'>
): boolean {
  if (!contact.isInactive) {
    return false;
  }
  const reason =
    typeof contact.entraSyncStatusReason === 'string'
      ? contact.entraSyncStatusReason.trim()
      : '';
  if (!reason) {
    return false;
  }
  if (!user.accountEnabled) {
    return (
      user.mailboxKind === 'shared' &&
      contact.contactKind === 'shared_mailbox' &&
      reason === 'disabled_upstream'
    );
  }
  return isEntraSyncManagedInactiveReason(reason);
}

export interface RecordEntraContactLinkTransitionInput {
  transitionId?: string | null;
  tenantId: string;
  linkId?: string | null;
  managedTenantId?: string | null;
  entraTenantId: string;
  entraObjectId: string;
  transitionKind: EntraContactLinkTransitionKind;
  reason?: string | null;
  fromClientId?: string | null;
  fromContactNameId?: string | null;
  fromMappingId?: string | null;
  toClientId?: string | null;
  toContactNameId?: string | null;
  toMappingId?: string | null;
  sourceDeactivated?: boolean;
  discrepancySurfaced?: boolean;
  snapshotId?: string | null;
  snapshotRevision?: string | null;
  syncRunId?: string | null;
  metadata?: Record<string, unknown>;
}

async function computeMonotonicTransitionAppliedAt(
  trx: Knex.Transaction,
  input: RecordEntraContactLinkTransitionInput
): Promise<unknown> {
  if (typeof trx.raw !== 'function') {
    return trx.fn.now();
  }

  const predicates: string[] = ['(entra_tenant_id = ? AND entra_object_id = ?)'];
  const bindings: unknown[] = [input.tenantId, input.entraTenantId, input.entraObjectId];

  const seenPairs = new Set<string>();
  const addContactPair = (
    clientId: string | null | undefined,
    contactNameId: string | null | undefined
  ) => {
    const trimmedClient = typeof clientId === 'string' ? clientId.trim() : '';
    const trimmedContact = typeof contactNameId === 'string' ? contactNameId.trim() : '';
    if (!trimmedClient || !trimmedContact) {
      return;
    }
    const pairKey = `${trimmedClient}:${trimmedContact}`;
    if (seenPairs.has(pairKey)) {
      return;
    }
    seenPairs.add(pairKey);
    predicates.push(
      '(from_client_id = ? AND from_contact_name_id = ?)',
      '(to_client_id = ? AND to_contact_name_id = ?)'
    );
    bindings.push(trimmedClient, trimmedContact, trimmedClient, trimmedContact);
  };

  addContactPair(input.fromClientId, input.fromContactNameId);
  addContactPair(input.toClientId, input.toContactNameId);

  // Compute a strictly monotonic write-time application timestamp in PostgreSQL
  // and format it with to_char(..., 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') in UTC so
  // pg preserves full 6-digit microsecond precision independently of session
  // DateStyle and TimeZone (avoiding timestamptz::text ambiguities such as
  // Europe/Dublin summer IST under SQL, DMY). Standalone SELECT + bound param
  // in INSERT is Citus-safe (no VOLATILE expression in UPDATE / DO UPDATE).
  const result = (await trx.raw(
    `SELECT to_char(
       GREATEST(
         clock_timestamp(),
         COALESCE(MAX(applied_at) + interval '1 microsecond', clock_timestamp())
       ) AT TIME ZONE 'UTC',
       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
     ) AS applied_at
     FROM entra_contact_link_transitions
     WHERE tenant = ?
       AND (${predicates.join(' OR ')})`,
    bindings
  )) as { rows?: Array<{ applied_at?: unknown }> } | undefined;

  const computed = result?.rows?.[0]?.applied_at;
  if (computed instanceof Date || (typeof computed === 'string' && computed.trim().length > 0)) {
    return computed;
  }

  return trx.raw('clock_timestamp()');
}

export async function recordEntraContactLinkTransition(
  trx: Knex.Transaction,
  input: RecordEntraContactLinkTransitionInput
): Promise<{ transitionId: string }> {
  const transitionId =
    typeof input.transitionId === 'string' && input.transitionId.trim().length > 0
      ? input.transitionId.trim()
      : randomUUID();
  const appliedAt = await computeMonotonicTransitionAppliedAt(trx, input);
  const db = tenantDb(trx, input.tenantId);

  await db.table('entra_contact_link_transitions').insert({
    tenant: input.tenantId,
    transition_id: transitionId,
    link_id: input.linkId ?? null,
    managed_tenant_id: input.managedTenantId ?? null,
    entra_tenant_id: input.entraTenantId,
    entra_object_id: input.entraObjectId,
    transition_kind: input.transitionKind,
    reason: input.reason ?? null,
    from_client_id: input.fromClientId ?? null,
    from_contact_name_id: input.fromContactNameId ?? null,
    from_mapping_id: input.fromMappingId ?? null,
    to_client_id: input.toClientId ?? null,
    to_contact_name_id: input.toContactNameId ?? null,
    to_mapping_id: input.toMappingId ?? null,
    source_deactivated: Boolean(input.sourceDeactivated),
    discrepancy_surfaced: Boolean(input.discrepancySurfaced),
    snapshot_id: input.snapshotId ?? null,
    snapshot_revision: input.snapshotRevision ?? null,
    sync_run_id: input.syncRunId ?? null,
    metadata: trx.raw('?::jsonb', [JSON.stringify(input.metadata ?? {})]),
    applied_at: appliedAt,
    created_at: appliedAt,
  });

  return { transitionId };
}

export interface PriorClientContactHistoryMatch {
  contactNameId: string;
  clientId: string;
  email: string | null;
  fullName: string | null;
  isInactive: boolean;
  entraSyncStatusReason: string | null;
  contactKind: string | null;
}

/**
 * Finds the most recently verified local contact for `(tenant, entraTenantId, entraObjectId)`
 * inside `clientId` from `entra_contact_link_transitions` (e.g. during an A -> B -> A return
 * transfer), verifying the contact still exists in `clientId` and is not actively linked to a
 * different Entra identity.
 */
export async function findPriorVerifiedContactInClientFromHistory(
  conn: Knex | Knex.Transaction,
  params: {
    tenantId: string;
    clientId: string;
    entraTenantId: string;
    entraObjectId: string;
  }
): Promise<PriorClientContactHistoryMatch | null> {
  const db = tenantDb(conn, params.tenantId);
  const normalizedTenantId = normalizeEntraId(params.entraTenantId);
  const normalizedObjectId = normalizeEntraId(params.entraObjectId);
  if (!normalizedTenantId || !normalizedObjectId) {
    return null;
  }

  const historyRows = (await db
    .table('entra_contact_link_transitions')
    .where({
      entra_tenant_id: params.entraTenantId,
      entra_object_id: params.entraObjectId,
    })
    .andWhere((qb) => {
      qb.where({ from_client_id: params.clientId }).orWhere({ to_client_id: params.clientId });
    })
    .orderBy('applied_at', 'desc')
    .orderBy('created_at', 'desc')
    .select([
      'from_client_id',
      'from_contact_name_id',
      'to_client_id',
      'to_contact_name_id',
    ])) as Array<{
    from_client_id?: string | null;
    from_contact_name_id?: string | null;
    to_client_id?: string | null;
    to_contact_name_id?: string | null;
  }>;

  const candidateContactIds: string[] = [];
  const seen = new Set<string>();
  for (const row of historyRows) {
    const ids: Array<string | null | undefined> = [];
    if (row.to_client_id && String(row.to_client_id) === params.clientId) {
      ids.push(row.to_contact_name_id);
    }
    if (row.from_client_id && String(row.from_client_id) === params.clientId) {
      ids.push(row.from_contact_name_id);
    }
    for (const rawId of ids) {
      if (rawId) {
        const id = String(rawId);
        if (!seen.has(id)) {
          seen.add(id);
          candidateContactIds.push(id);
        }
      }
    }
  }

  for (const contactNameId of candidateContactIds) {
    const contact = await db
      .table('contacts')
      .where({
        contact_name_id: contactNameId,
        client_id: params.clientId,
      })
      .first([
        'contact_name_id',
        'client_id',
        'email',
        'full_name',
        'is_inactive',
        'entra_sync_status_reason',
        'contact_kind',
      ]);

    if (!contact?.contact_name_id) {
      continue;
    }

    const activeOtherLink = await db
      .table('entra_contact_links')
      .where({
        contact_name_id: contactNameId,
        is_active: true,
      })
      .first(['entra_tenant_id', 'entra_object_id']);

    if (
      activeOtherLink &&
      (normalizeEntraId(String(activeOtherLink.entra_tenant_id ?? '')) !== normalizedTenantId ||
        normalizeEntraId(String(activeOtherLink.entra_object_id ?? '')) !== normalizedObjectId)
    ) {
      continue;
    }

    return {
      contactNameId: String(contact.contact_name_id),
      clientId: String(contact.client_id),
      email: contact.email ? String(contact.email) : null,
      fullName: contact.full_name ? String(contact.full_name) : null,
      isInactive: Boolean(contact.is_inactive),
      entraSyncStatusReason: contact.entra_sync_status_reason
        ? String(contact.entra_sync_status_reason)
        : null,
      contactKind: contact.contact_kind ? String(contact.contact_kind) : null,
    };
  }

  return null;
}
