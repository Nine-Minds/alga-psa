/**
 * Durable marketplace workflow occurrence persistence, retry-safe post-commit
 * workflow event delivery, and tenant-authorized record reference resolution
 * (plan pl-1c2265e9, slice S14, features F029, F031).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 *
 * Hard invariants:
 * - Every DB query flows through `tenantDb(conn, tenant)`.
 * - Issue-opened occurrences are committed in the exact same DB transaction as
 *   the S9 issue and history row (`recordIssueOpenedOccurrenceInTransaction`).
 * - Unique `(tenant, occurrence_key)` and deterministic `event_id` make retries
 *   idempotent at occurrence persistence, event ingestion, and workflow run creation.
 * - Cross-tenant record reference lookups fail fast with `cross_tenant_forbidden`.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { publishBuiltWorkflowPayload } from '@alga-psa/event-bus/publishers';
import type {
  MarketplaceIssueOpenedEventPayload,
  MarketplaceIssueRecordReference,
  MarketplaceRenewalRecordReference,
  MarketplaceRenewalWindowDueEventPayload,
} from '@alga-psa/event-schemas';
import { stripCitusShardSuffix } from './catalogMappingContracts';
import type { MarketplaceIssueOpenedTransition } from './reconciliationIssueContracts';
import {
  MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
  buildMarketplaceRenewalWindowDuePayloadFromSnapshot,
  parseRenewalTimestamp,
} from './renewalWindowContracts';
import {
  MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
  MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
  MarketplaceWorkflowOccurrenceError,
  assertAuthorizedMarketplaceIssueReference,
  assertOccurrenceUuid,
  buildMarketplaceIssueOpenedPayloadFromSnapshot,
  buildMarketplaceIssueOpenedPayloadFromTransition,
  buildMarketplaceIssueRecordReference,
  computeIssueOpenedOccurrenceKey,
  computeMarketplaceOccurrenceEventId,
  computeMarketplaceOccurrenceId,
  scrubOccurrenceErrorMessage,
  type MarketplaceWorkflowDeliveryStatus,
  type MarketplaceWorkflowOccurrenceKind,
} from './workflowOccurrenceContracts';

// ── Table Names, Row Types & Accessors ───────────────────────────────────────

export const MARKETPLACE_WORKFLOW_OCCURRENCE_TABLES = {
  occurrences: 'marketplace_workflow_occurrences',
} as const;

export interface MarketplaceWorkflowOccurrenceRow {
  tenant: string;
  occurrence_id: string;
  occurrence_kind: MarketplaceWorkflowOccurrenceKind;
  event_type: string;
  occurrence_key: string;
  event_id: string;
  issue_id: string | null;
  history_id: string | null;
  issue_sequence_number: number | null;
  transition_kind: 'opened' | 'reopened' | null;
  provider_key: string | null;
  connection_id: string | null;
  source_id: string | null;
  client_id: string | null;
  binding_id: string | null;
  client_contract_id: string | null;
  contract_line_id: string | null;
  service_id: string | null;
  subject_mapping_id: string | null;
  supplier_offer_id: string | null;
  external_identity_id?: string | null;
  renewal_window_rule_id?: string | null;
  term_fingerprint?: string | null;
  scheduled_for: Date | string | null;
  invalidated_at: Date | string | null;
  invalidation_reason: string | null;
  occurred_at: Date | string;
  payload_schema_ref: string;
  payload_snapshot:
    | MarketplaceIssueOpenedEventPayload
    | MarketplaceRenewalWindowDueEventPayload
    | Record<string, unknown>;
  record_reference:
    | MarketplaceIssueRecordReference
    | MarketplaceRenewalRecordReference
    | Record<string, unknown>;
  delivery_status: MarketplaceWorkflowDeliveryStatus;
  delivery_attempts: number;
  last_attempt_at: Date | string | null;
  delivered_at: Date | string | null;
  last_error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceWorkflowOccurrenceTableAccessors {
  occurrences: () => Knex.QueryBuilder<
    MarketplaceWorkflowOccurrenceRow,
    MarketplaceWorkflowOccurrenceRow[]
  >;
}

export function marketplaceWorkflowOccurrenceTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplaceWorkflowOccurrenceTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    occurrences: () =>
      scoped.table<MarketplaceWorkflowOccurrenceRow>(
        MARKETPLACE_WORKFLOW_OCCURRENCE_TABLES.occurrences
      ),
  };
}

function mapPgConstraintError(error: unknown): never {
  const pgErr = error as { code?: string; constraint?: string; message?: string };
  if (pgErr?.code === '23505') {
    const base = stripCitusShardSuffix(pgErr.constraint);
    throw new MarketplaceWorkflowOccurrenceError(
      'duplicate_conflict',
      `Duplicate marketplace workflow occurrence conflict (${pgErr.message ?? base}).`
    );
  }
  throw error;
}

// ── Atomic Issue-Opened Occurrence Persistence (S9 -> S14 Seam) ──────────────

export interface RecordIssueOpenedOccurrenceResult {
  readonly occurrence: MarketplaceWorkflowOccurrenceRow;
  readonly created: boolean;
}

/**
 * Commit one durable `issue_opened` occurrence inside the caller's exact DB
 * transaction (alongside the S9 issue and history row).
 *
 * Idempotent on `(tenant, occurrence_key)`: retries for the exact same
 * `(issueId, historyId, sequenceNumber)` return the original persisted row
 * with `created: false` and never duplicate occurrences.
 */
export async function recordIssueOpenedOccurrenceInTransaction(
  trx: Knex.Transaction,
  transition: MarketplaceIssueOpenedTransition
): Promise<RecordIssueOpenedOccurrenceResult> {
  const tenant = assertOccurrenceUuid(transition.tenant, 'tenant');
  const occurrenceKey = computeIssueOpenedOccurrenceKey({
    issueId: transition.issueId,
    historyId: transition.historyId,
    sequenceNumber: transition.sequenceNumber,
  });
  const occurrenceId = computeMarketplaceOccurrenceId(tenant, occurrenceKey);
  const eventId = computeMarketplaceOccurrenceEventId(tenant, occurrenceKey);
  const payload = buildMarketplaceIssueOpenedPayloadFromTransition({
    occurrenceId,
    transition,
  });

  const tables = marketplaceWorkflowOccurrenceTables(trx, tenant);
  const nowIso = new Date().toISOString();

  try {
    const inserted = await tables
      .occurrences()
      .insert({
        tenant,
        occurrence_id: occurrenceId,
        occurrence_kind: 'issue_opened',
        event_type: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
        occurrence_key: occurrenceKey,
        event_id: eventId,
        issue_id: transition.issueId,
        history_id: transition.historyId,
        issue_sequence_number: transition.sequenceNumber,
        transition_kind: transition.transitionKind,
        provider_key: transition.providerKey,
        connection_id: transition.connectionId,
        source_id: transition.sourceId,
        client_id: transition.clientId,
        binding_id: transition.bindingId,
        client_contract_id: transition.clientContractId,
        contract_line_id: transition.contractLineId,
        service_id: transition.serviceId,
        subject_mapping_id: transition.subjectMappingId,
        supplier_offer_id: transition.supplierOfferId,
        scheduled_for: null,
        invalidated_at: null,
        invalidation_reason: null,
        occurred_at: payload.occurredAt,
        payload_schema_ref: MARKETPLACE_ISSUE_OPENED_SCHEMA_REF,
        payload_snapshot: JSON.stringify(payload) as unknown as Record<
          string,
          unknown
        >,
        record_reference: JSON.stringify(
          payload.recordReference
        ) as unknown as Record<string, unknown>,
        delivery_status: 'pending',
        delivery_attempts: 0,
        last_attempt_at: null,
        delivered_at: null,
        last_error: null,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .onConflict(['tenant', 'occurrence_key'])
      .ignore()
      .returning('*');

    if (inserted.length > 0) {
      return { occurrence: inserted[0]!, created: true };
    }
  } catch (error) {
    mapPgConstraintError(error);
  }

  const existing = await tables
    .occurrences()
    .where({ occurrence_key: occurrenceKey })
    .first();
  if (!existing) {
    throw new MarketplaceWorkflowOccurrenceError(
      'occurrence_not_found',
      `Failed to load marketplace workflow occurrence for key "${occurrenceKey}" after conflict.`
    );
  }
  return { occurrence: existing, created: false };
}

// ── Post-Commit Durable Occurrence Delivery ──────────────────────────────────

export interface DeliverMarketplaceWorkflowOccurrenceOptions {
  /**
   * Re-publish an already-delivered occurrence to the workflow event bus using
   * its deterministic `event_id` (downstream consumers still deduplicate).
   */
  readonly forceRedeliver?: boolean;
  /**
   * Injectable evaluation clock for `renewal_window` due/expiry checks.
   * Defaults to `new Date()`.
   */
  readonly now?: Date | string;
}

export interface DeliverMarketplaceWorkflowOccurrenceResult {
  readonly status: 'delivered' | 'already_delivered' | 'invalidated' | 'not_yet_due';
  readonly occurrence: MarketplaceWorkflowOccurrenceRow;
  readonly published: boolean;
}

async function invalidatePendingOccurrence(
  tables: MarketplaceWorkflowOccurrenceTableAccessors,
  occurrenceId: string,
  reason: string,
  nowIso: string
): Promise<MarketplaceWorkflowOccurrenceRow | undefined> {
  const [updated] = await tables
    .occurrences()
    .where({ occurrence_id: occurrenceId })
    .whereIn('delivery_status', ['pending', 'failed'])
    .update({
      delivery_status: 'invalidated',
      invalidated_at: nowIso,
      invalidation_reason: reason,
      updated_at: nowIso,
    })
    .returning('*');
  return updated;
}

/**
 * Publish one durable marketplace workflow occurrence through the existing
 * workflow event bus (`publishBuiltWorkflowPayload`) using its deterministic
 * `event_id`, updating delivery status and retry counters safely.
 */
export async function deliverMarketplaceWorkflowOccurrence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  occurrenceId: string,
  options: DeliverMarketplaceWorkflowOccurrenceOptions = {}
): Promise<DeliverMarketplaceWorkflowOccurrenceResult> {
  const normalizedTenant = assertOccurrenceUuid(tenant, 'tenant');
  const normalizedOccurrenceId = assertOccurrenceUuid(
    occurrenceId,
    'occurrenceId'
  );
  const tables = marketplaceWorkflowOccurrenceTables(conn, normalizedTenant);

  const occurrence = await tables
    .occurrences()
    .where({ occurrence_id: normalizedOccurrenceId })
    .first();

  if (!occurrence) {
    throw new MarketplaceWorkflowOccurrenceError(
      'occurrence_not_found',
      `Marketplace workflow occurrence "${normalizedOccurrenceId}" was not found in tenant.`
    );
  }

  if (occurrence.delivery_status === 'invalidated') {
    return { status: 'invalidated', occurrence, published: false };
  }

  if (occurrence.delivery_status === 'delivered' && !options.forceRedeliver) {
    return { status: 'already_delivered', occurrence, published: false };
  }

  if (
    occurrence.occurrence_kind !== 'issue_opened' &&
    occurrence.occurrence_kind !== 'renewal_window'
  ) {
    throw new MarketplaceWorkflowOccurrenceError(
      'invalid_input',
      `Unsupported marketplace workflow occurrence kind "${occurrence.occurrence_kind}".`
    );
  }

  const nowParsed = parseRenewalTimestamp(options.now ?? new Date(), 'now');
  const attemptAt = nowParsed.iso;
  const nextAttempts = Number(occurrence.delivery_attempts ?? 0) + 1;

  if (occurrence.occurrence_kind === 'renewal_window' && !options.forceRedeliver) {
    // Guard against delivering before the lead window opens.
    if (occurrence.scheduled_for !== null && occurrence.scheduled_for !== undefined) {
      const scheduledParsed = parseRenewalTimestamp(
        occurrence.scheduled_for,
        'scheduled_for'
      );
      if (nowParsed.ms < scheduledParsed.ms) {
        return { status: 'not_yet_due', occurrence, published: false };
      }
    }

    // Re-validate snapshot and enforce deadline expiry & live rule/identity status.
    const previewPayload = buildMarketplaceRenewalWindowDuePayloadFromSnapshot(
      occurrence.payload_snapshot
    );
    const deadlineParsed = parseRenewalTimestamp(
      previewPayload.effectiveDeadlineAt,
      'effectiveDeadlineAt'
    );
    if (nowParsed.ms > deadlineParsed.ms) {
      const updated = await invalidatePendingOccurrence(
        tables,
        normalizedOccurrenceId,
        'window_expired',
        attemptAt
      );
      return {
        status: 'invalidated',
        occurrence: updated ?? occurrence,
        published: false,
      };
    }

    const scoped = tenantDb(conn, normalizedTenant);
    if (occurrence.renewal_window_rule_id) {
      const rule = (await scoped
        .table('marketplace_renewal_window_rules')
        .where({ rule_id: occurrence.renewal_window_rule_id })
        .first('status')) as { status?: string } | undefined;
      if (!rule || rule.status !== 'active') {
        const updated = await invalidatePendingOccurrence(
          tables,
          normalizedOccurrenceId,
          'rule_disabled',
          attemptAt
        );
        return {
          status: 'invalidated',
          occurrence: updated ?? occurrence,
          published: false,
        };
      }
    }

    if (occurrence.connection_id) {
      const connection = (await scoped
        .table('marketplace_connections')
        .where({ connection_id: occurrence.connection_id })
        .first('status')) as { status?: string } | undefined;
      if (!connection || connection.status !== 'active') {
        const updated = await invalidatePendingOccurrence(
          tables,
          normalizedOccurrenceId,
          'source_inactive',
          attemptAt
        );
        return {
          status: 'invalidated',
          occurrence: updated ?? occurrence,
          published: false,
        };
      }
    }

    if (occurrence.source_id && occurrence.connection_id) {
      const source = (await scoped
        .table('marketplace_sources')
        .where({
          connection_id: occurrence.connection_id,
          source_id: occurrence.source_id,
        })
        .first('status')) as { status?: string } | undefined;
      if (!source || source.status !== 'active') {
        const updated = await invalidatePendingOccurrence(
          tables,
          normalizedOccurrenceId,
          'source_inactive',
          attemptAt
        );
        return {
          status: 'invalidated',
          occurrence: updated ?? occurrence,
          published: false,
        };
      }
    }

    if (occurrence.external_identity_id && occurrence.connection_id) {
      const identity = (await scoped
        .table('marketplace_external_identities')
        .where({
          connection_id: occurrence.connection_id,
          identity_id: occurrence.external_identity_id,
        })
        .first('status')) as { status?: string } | undefined;
      if (!identity || identity.status !== 'active') {
        const updated = await invalidatePendingOccurrence(
          tables,
          normalizedOccurrenceId,
          'subscription_removed',
          attemptAt
        );
        return {
          status: 'invalidated',
          occurrence: updated ?? occurrence,
          published: false,
        };
      }
    }
  }

  try {
    if (occurrence.occurrence_kind === 'issue_opened') {
      const builtPayload = buildMarketplaceIssueOpenedPayloadFromSnapshot(
        occurrence.payload_snapshot
      );
      await publishBuiltWorkflowPayload(
        {
          eventType: MARKETPLACE_ISSUE_OPENED_EVENT_TYPE,
          payload: builtPayload,
        },
        {
          eventId: occurrence.event_id,
          strict: true,
          ...(options.forceRedeliver ? { force: true } : {}),
        }
      );
    } else {
      const builtPayload = buildMarketplaceRenewalWindowDuePayloadFromSnapshot(
        occurrence.payload_snapshot
      );
      await publishBuiltWorkflowPayload(
        {
          eventType: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
          payload: builtPayload,
        },
        {
          eventId: occurrence.event_id,
          strict: true,
          ...(options.forceRedeliver ? { force: true } : {}),
        }
      );
    }

    const [updated] = await tables
      .occurrences()
      .where({ occurrence_id: normalizedOccurrenceId })
      .update({
        delivery_status: 'delivered',
        delivery_attempts: nextAttempts,
        last_attempt_at: attemptAt,
        delivered_at: occurrence.delivered_at ?? attemptAt,
        last_error: null,
        updated_at: attemptAt,
      })
      .returning('*');

    return {
      status: 'delivered',
      occurrence: updated ?? occurrence,
      published: true,
    };
  } catch (error) {
    const message = scrubOccurrenceErrorMessage(error);
    // Preserve 'delivered' if a forced redelivery failed; otherwise record 'failed'.
    const nextStatus: MarketplaceWorkflowDeliveryStatus =
      occurrence.delivery_status === 'delivered' ? 'delivered' : 'failed';
    await tables
      .occurrences()
      .where({ occurrence_id: normalizedOccurrenceId })
      .update({
        delivery_status: nextStatus,
        delivery_attempts: nextAttempts,
        last_attempt_at: attemptAt,
        delivered_at:
          nextStatus === 'delivered' ? (occurrence.delivered_at ?? attemptAt) : null,
        last_error: message,
        updated_at: attemptAt,
      });

    throw new MarketplaceWorkflowOccurrenceError(
      'delivery_failed',
      `Failed to deliver marketplace workflow occurrence "${normalizedOccurrenceId}": ${message}`
    );
  }
}

export interface DeliverPendingMarketplaceWorkflowOccurrencesInput {
  readonly occurrenceIds?: readonly string[];
  readonly occurrenceKind?: MarketplaceWorkflowOccurrenceKind;
  readonly limit?: number;
  readonly forceRedeliver?: boolean;
  readonly now?: Date | string;
}

export interface DeliverPendingMarketplaceWorkflowOccurrencesResult {
  readonly delivered: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly alreadyDelivered: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly invalidated: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly notYetDue: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly failed: readonly {
    readonly occurrenceId: string;
    readonly error: string;
  }[];
}

/**
 * Deliver pending or previously failed marketplace workflow occurrences for a
 * tenant. Safe to invoke immediately post-commit or from retry sweeps.
 */
export async function deliverPendingMarketplaceWorkflowOccurrences(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: DeliverPendingMarketplaceWorkflowOccurrencesInput = {}
): Promise<DeliverPendingMarketplaceWorkflowOccurrencesResult> {
  const normalizedTenant = assertOccurrenceUuid(tenant, 'tenant');
  const limit =
    input.limit !== undefined
      ? Math.max(1, Math.min(500, Math.floor(input.limit)))
      : 100;
  const nowIso = parseRenewalTimestamp(input.now ?? new Date(), 'now').iso;

  const query = marketplaceWorkflowOccurrenceTables(conn, normalizedTenant)
    .occurrences()
    .orderBy('occurred_at', 'asc')
    .orderBy('occurrence_id', 'asc')
    .limit(limit);

  if (input.occurrenceIds && input.occurrenceIds.length > 0) {
    const normalizedIds = input.occurrenceIds.map((id) =>
      assertOccurrenceUuid(id, 'occurrenceId')
    );
    query.whereIn('occurrence_id', normalizedIds);
    if (!input.forceRedeliver) {
      query.whereIn('delivery_status', ['pending', 'failed']);
    }
  } else {
    query.whereIn('delivery_status', ['pending', 'failed']);
  }

  if (input.occurrenceKind) {
    query.andWhere('occurrence_kind', input.occurrenceKind);
  }

  if (!input.forceRedeliver) {
    query.andWhere((qb) => {
      qb.where('occurrence_kind', '!=', 'renewal_window')
        .orWhereNull('scheduled_for')
        .orWhere('scheduled_for', '<=', nowIso);
    });
  }

  const rows = await query;

  const delivered: MarketplaceWorkflowOccurrenceRow[] = [];
  const alreadyDelivered: MarketplaceWorkflowOccurrenceRow[] = [];
  const invalidated: MarketplaceWorkflowOccurrenceRow[] = [];
  const notYetDue: MarketplaceWorkflowOccurrenceRow[] = [];
  const failed: Array<{ occurrenceId: string; error: string }> = [];

  for (const row of rows) {
    try {
      const outcome = await deliverMarketplaceWorkflowOccurrence(
        conn,
        normalizedTenant,
        row.occurrence_id,
        { forceRedeliver: input.forceRedeliver, now: nowIso }
      );
      if (outcome.status === 'delivered') {
        delivered.push(outcome.occurrence);
      } else if (outcome.status === 'already_delivered') {
        alreadyDelivered.push(outcome.occurrence);
      } else if (outcome.status === 'invalidated') {
        invalidated.push(outcome.occurrence);
      } else if (outcome.status === 'not_yet_due') {
        notYetDue.push(outcome.occurrence);
      }
    } catch (error) {
      failed.push({
        occurrenceId: row.occurrence_id,
        error: scrubOccurrenceErrorMessage(error),
      });
    }
  }

  return { delivered, alreadyDelivered, invalidated, notYetDue, failed };
}

// ── Tenant-Scoped Occurrence Queries & Authorized Record Resolution ──────────

export async function getMarketplaceWorkflowOccurrence(
  conn: Knex | Knex.Transaction,
  tenant: string,
  occurrenceId: string
): Promise<MarketplaceWorkflowOccurrenceRow | null> {
  const normalizedTenant = assertOccurrenceUuid(tenant, 'tenant');
  const normalizedId = assertOccurrenceUuid(occurrenceId, 'occurrenceId');
  const row = await marketplaceWorkflowOccurrenceTables(conn, normalizedTenant)
    .occurrences()
    .where({ occurrence_id: normalizedId })
    .first();
  return row ?? null;
}

export interface ListMarketplaceWorkflowOccurrencesFilter {
  readonly occurrenceKind?: MarketplaceWorkflowOccurrenceKind;
  readonly deliveryStatus?: MarketplaceWorkflowDeliveryStatus;
  readonly issueId?: string;
  readonly bindingId?: string;
  readonly clientId?: string;
  readonly externalIdentityId?: string;
  readonly renewalWindowRuleId?: string;
  readonly limit?: number;
}

export async function listMarketplaceWorkflowOccurrences(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListMarketplaceWorkflowOccurrencesFilter = {}
): Promise<MarketplaceWorkflowOccurrenceRow[]> {
  const normalizedTenant = assertOccurrenceUuid(tenant, 'tenant');
  const query = marketplaceWorkflowOccurrenceTables(
    conn,
    normalizedTenant
  ).occurrences();

  if (filter.occurrenceKind) {
    query.andWhere('occurrence_kind', filter.occurrenceKind);
  }
  if (filter.deliveryStatus) {
    query.andWhere('delivery_status', filter.deliveryStatus);
  }
  if (filter.issueId) {
    query.andWhere('issue_id', assertOccurrenceUuid(filter.issueId, 'issueId'));
  }
  if (filter.bindingId) {
    query.andWhere(
      'binding_id',
      assertOccurrenceUuid(filter.bindingId, 'bindingId')
    );
  }
  if (filter.clientId) {
    query.andWhere(
      'client_id',
      assertOccurrenceUuid(filter.clientId, 'clientId')
    );
  }
  if (filter.externalIdentityId) {
    query.andWhere(
      'external_identity_id',
      assertOccurrenceUuid(filter.externalIdentityId, 'externalIdentityId')
    );
  }
  if (filter.renewalWindowRuleId) {
    query.andWhere(
      'renewal_window_rule_id',
      assertOccurrenceUuid(filter.renewalWindowRuleId, 'renewalWindowRuleId')
    );
  }
  if (filter.limit !== undefined) {
    query.limit(Math.max(1, Math.min(500, Math.floor(filter.limit))));
  }

  return query.orderBy('occurred_at', 'asc').orderBy('occurrence_id', 'asc');
}

export interface ResolvedAuthorizedMarketplaceIssueReference {
  readonly issue: Record<string, unknown>;
  readonly history: readonly Record<string, unknown>[];
  readonly recordReference: MarketplaceIssueRecordReference;
}

/**
 * Resolve an authorized marketplace reconciliation issue record reference (or
 * canonical URI) strictly within `authorizedTenantId`.
 *
 * Verifies tenant ownership before touching the database, queries strictly
 * through `tenantDb(conn, authorizedTenantId)`, and rejects cross-tenant
 * lookups fail-fast.
 */
export async function resolveAuthorizedMarketplaceIssueReference(
  conn: Knex | Knex.Transaction,
  authorizedTenantId: string,
  referenceOrUri: MarketplaceIssueRecordReference | string
): Promise<ResolvedAuthorizedMarketplaceIssueReference> {
  const { tenantId, issueId } = assertAuthorizedMarketplaceIssueReference(
    authorizedTenantId,
    referenceOrUri
  );

  const scoped = tenantDb(conn, tenantId);
  const issue = (await scoped
    .table('marketplace_reconciliation_issues')
    .where({ issue_id: issueId })
    .first()) as Record<string, unknown> | undefined;

  if (!issue) {
    throw new MarketplaceWorkflowOccurrenceError(
      'issue_not_found',
      `Reconciliation issue "${issueId}" was not found in authorized tenant "${tenantId}".`
    );
  }

  const history = (await scoped
    .table('marketplace_reconciliation_issue_history')
    .where({ issue_id: issueId })
    .orderBy('sequence_number', 'asc')) as Record<string, unknown>[];

  const recordReference = buildMarketplaceIssueRecordReference({
    tenantId,
    issueId: String(issue.issue_id),
    bindingId: String(issue.binding_id),
    clientId: issue.client_id ? String(issue.client_id) : null,
    clientContractId: String(issue.client_contract_id),
    contractLineId: String(issue.contract_line_id),
    serviceId: String(issue.service_id),
    configId: issue.config_id ? String(issue.config_id) : null,
    subjectMappingId: issue.subject_mapping_id
      ? String(issue.subject_mapping_id)
      : null,
    supplierOfferId: issue.supplier_offer_id
      ? String(issue.supplier_offer_id)
      : null,
    connectionId: issue.connection_id ? String(issue.connection_id) : null,
    sourceId: issue.source_id ? String(issue.source_id) : null,
  });

  return { issue, history, recordReference };
}
