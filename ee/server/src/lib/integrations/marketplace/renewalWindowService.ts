/**
 * Durable marketplace subscription renewal-window rule management, scheduled
 * evaluation, pending-occurrence invalidation, post-commit delivery, and
 * tenant-authorized record reference resolution
 * (plan pl-1c2265e9, slice S15, features F030, F031).
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 *
 * Hard invariants:
 * - Every tenant DB query flows through `tenantDb(conn, tenant)`.
 * - Cross-tenant maintenance fan-out tenant discovery (`listMarketplaceRenewalScanTenants`)
 *   uses explicit `db.unscoped(table, reason)`.
 * - Concurrent evaluation and invalidation per `(tenant, externalIdentityId)` are
 *   serialized with `pg_advisory_xact_lock(hashtextextended(...))`.
 * - Already-delivered occurrences (`delivery_status = 'delivered'`) are NEVER
 *   mutated or invalidated; only `pending`/`failed` occurrences transition to
 *   `invalidated`.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction, type TenantDb } from '@alga-psa/db';
import type { MarketplaceRenewalRecordReference } from '@alga-psa/event-schemas';
import { stripCitusShardSuffix } from './catalogMappingContracts';
import {
  computeMarketplaceOccurrenceEventId,
  computeMarketplaceOccurrenceId,
} from './workflowOccurrenceContracts';
import {
  deliverPendingMarketplaceWorkflowOccurrences,
  marketplaceWorkflowOccurrenceTables,
  type MarketplaceWorkflowOccurrenceRow,
} from './workflowOccurrenceService';
import {
  DEFAULT_RENEWAL_BUSINESS_TIMEZONE,
  DEFAULT_RENEWAL_LOCAL_TRIGGER_TIME,
  MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
  MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
  MarketplaceRenewalWindowError,
  assertAuthorizedMarketplaceRenewalReference,
  assertOptionalRenewalUuid,
  assertRenewalLeadDays,
  assertRenewalLocalTriggerTime,
  assertRenewalRuleScopeKind,
  assertRenewalRuleStatus,
  assertRenewalUuid,
  assertValidIanaTimeZone,
  buildMarketplaceRenewalRecordReference,
  buildMarketplaceRenewalWindowDuePayload,
  computeRenewalWindowOccurrenceKey,
  computeSubscriptionTermFingerprint,
  evaluateRenewalWindowSchedule,
  hasExplicitCancellationFlag,
  parseRenewalTimestamp,
  resolveBusinessTimeZone,
  resolveSubscriptionTermDeadline,
  type MarketplaceRenewalAttributionScope,
  type MarketplaceRenewalDeadlineBasis,
  type MarketplaceRenewalInvalidationReason,
  type MarketplaceRenewalRuleScopeKind,
  type MarketplaceRenewalRuleStatus,
} from './renewalWindowContracts';

// ── Table Names, Row Types & Accessors ───────────────────────────────────────

export const MARKETPLACE_RENEWAL_WINDOW_TABLES = {
  rules: 'marketplace_renewal_window_rules',
} as const;

export interface MarketplaceRenewalWindowRuleRow {
  tenant: string;
  rule_id: string;
  scope_kind: MarketplaceRenewalRuleScopeKind;
  connection_id: string | null;
  supplier_offer_id: string | null;
  service_id: string | null;
  subject_mapping_id: string | null;
  external_identity_id: string | null;
  lead_days: number;
  business_timezone: string | null;
  local_trigger_time: string;
  status: MarketplaceRenewalRuleStatus;
  name: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceRenewalWindowTableAccessors {
  rules: () => Knex.QueryBuilder<
    MarketplaceRenewalWindowRuleRow,
    MarketplaceRenewalWindowRuleRow[]
  >;
}

export function marketplaceRenewalWindowTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplaceRenewalWindowTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    rules: () =>
      scoped.table<MarketplaceRenewalWindowRuleRow>(
        MARKETPLACE_RENEWAL_WINDOW_TABLES.rules
      ),
  };
}

function mapPgError(error: unknown): never {
  const pgErr = error as { code?: string; constraint?: string; message?: string };
  if (pgErr?.code === '23505') {
    const base = stripCitusShardSuffix(pgErr.constraint);
    throw new MarketplaceRenewalWindowError(
      'duplicate_conflict',
      `Duplicate marketplace renewal window rule conflict (${pgErr.message ?? base}).`
    );
  }
  throw error;
}

function safeParseJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

async function acquireSubscriptionRenewalLock(
  trx: Knex.Transaction,
  tenant: string,
  externalIdentityId: string
): Promise<void> {
  const lockKey = `marketplace_renewal_window:v1:${tenant}:${externalIdentityId}`;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [lockKey]);
}

// ── Tenant Business Timezone Resolution ──────────────────────────────────────

/**
 * Load the tenant's configured IANA timezone from `tenant_settings.settings.timezone`
 * (matching `packages/tickets/src/lib/recurring/tenantTimeZone.ts`), defaulting
 * to `'UTC'` when unset.
 */
export async function loadTenantBusinessTimeZone(
  conn: Knex | Knex.Transaction,
  tenant: string
): Promise<string> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const row = (await tenantDb(conn, normalizedTenant)
    .table('tenant_settings')
    .select('settings')
    .first()) as { settings?: unknown } | undefined;
  const settings = safeParseJsonObject(row?.settings);
  const rawTz = settings.timezone;
  if (typeof rawTz === 'string' && rawTz.trim().length > 0) {
    return assertValidIanaTimeZone(rawTz, 'tenant_settings.settings.timezone');
  }
  return DEFAULT_RENEWAL_BUSINESS_TIMEZONE;
}

// ── Renewal-Window Rule CRUD ─────────────────────────────────────────────────

export interface CreateMarketplaceRenewalWindowRuleInput {
  readonly scopeKind: MarketplaceRenewalRuleScopeKind;
  readonly connectionId?: string | null;
  readonly supplierOfferId?: string | null;
  readonly serviceId?: string | null;
  readonly subjectMappingId?: string | null;
  readonly externalIdentityId?: string | null;
  readonly leadDays: number;
  readonly businessTimezone?: string | null;
  readonly localTriggerTime?: string;
  readonly status?: MarketplaceRenewalRuleStatus;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export async function createMarketplaceRenewalWindowRule(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateMarketplaceRenewalWindowRuleInput
): Promise<MarketplaceRenewalWindowRuleRow> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const scopeKind = assertRenewalRuleScopeKind(input.scopeKind);
  const connectionId = assertOptionalRenewalUuid(input.connectionId, 'connectionId');
  const supplierOfferId = assertOptionalRenewalUuid(
    input.supplierOfferId,
    'supplierOfferId'
  );
  const serviceId = assertOptionalRenewalUuid(input.serviceId, 'serviceId');
  const subjectMappingId = assertOptionalRenewalUuid(
    input.subjectMappingId,
    'subjectMappingId'
  );
  const externalIdentityId = assertOptionalRenewalUuid(
    input.externalIdentityId,
    'externalIdentityId'
  );
  const leadDays = assertRenewalLeadDays(input.leadDays, 'leadDays');
  const businessTimezone =
    input.businessTimezone !== null &&
    input.businessTimezone !== undefined &&
    input.businessTimezone.trim().length > 0
      ? assertValidIanaTimeZone(input.businessTimezone, 'businessTimezone')
      : null;
  const localTriggerTime = assertRenewalLocalTriggerTime(
    input.localTriggerTime ?? DEFAULT_RENEWAL_LOCAL_TRIGGER_TIME,
    'localTriggerTime'
  );
  const status = assertRenewalRuleStatus(input.status ?? 'active');

  // Validate scope coherence fail-fast before hitting the DB CHECK constraint.
  const targetMatches =
    (scopeKind === 'tenant' &&
      !connectionId &&
      !supplierOfferId &&
      !serviceId &&
      !subjectMappingId &&
      !externalIdentityId) ||
    (scopeKind === 'connection' &&
      !!connectionId &&
      !supplierOfferId &&
      !serviceId &&
      !subjectMappingId &&
      !externalIdentityId) ||
    (scopeKind === 'supplier_offer' &&
      !connectionId &&
      !!supplierOfferId &&
      !serviceId &&
      !subjectMappingId &&
      !externalIdentityId) ||
    (scopeKind === 'service' &&
      !connectionId &&
      !supplierOfferId &&
      !!serviceId &&
      !subjectMappingId &&
      !externalIdentityId) ||
    (scopeKind === 'subject_mapping' &&
      !connectionId &&
      !supplierOfferId &&
      !serviceId &&
      !!subjectMappingId &&
      !externalIdentityId) ||
    (scopeKind === 'subscription' &&
      !!connectionId &&
      !supplierOfferId &&
      !serviceId &&
      !subjectMappingId &&
      !!externalIdentityId);

  if (!targetMatches) {
    throw new MarketplaceRenewalWindowError(
      'invalid_input',
      `Target IDs do not match renewal window rule scopeKind "${scopeKind}".`
    );
  }

  const nowIso = new Date().toISOString();
  try {
    const [inserted] = await marketplaceRenewalWindowTables(conn, normalizedTenant)
      .rules()
      .insert({
        tenant: normalizedTenant,
        scope_kind: scopeKind,
        connection_id: connectionId,
        supplier_offer_id: supplierOfferId,
        service_id: serviceId,
        subject_mapping_id: subjectMappingId,
        external_identity_id: externalIdentityId,
        lead_days: leadDays,
        business_timezone: businessTimezone,
        local_trigger_time: localTriggerTime,
        status,
        name: input.name?.trim() || null,
        description: input.description?.trim() || null,
        metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<
          string,
          unknown
        >,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .returning('*');
    if (!inserted) {
      throw new MarketplaceRenewalWindowError(
        'invalid_input',
        'Failed to insert marketplace renewal window rule.'
      );
    }
    return inserted;
  } catch (error) {
    mapPgError(error);
  }
}

export async function updateMarketplaceRenewalWindowRuleStatus(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ruleId: string,
  status: MarketplaceRenewalRuleStatus
): Promise<MarketplaceRenewalWindowRuleRow> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const normalizedRuleId = assertRenewalUuid(ruleId, 'ruleId');
  const validatedStatus = assertRenewalRuleStatus(status);
  const nowIso = new Date().toISOString();

  try {
    const [updated] = await marketplaceRenewalWindowTables(conn, normalizedTenant)
      .rules()
      .where({ rule_id: normalizedRuleId })
      .update({
        status: validatedStatus,
        updated_at: nowIso,
      })
      .returning('*');
    if (!updated) {
      throw new MarketplaceRenewalWindowError(
        'rule_not_found',
        `Marketplace renewal window rule "${normalizedRuleId}" was not found in tenant.`
      );
    }
    return updated;
  } catch (error) {
    mapPgError(error);
  }
}

export async function getMarketplaceRenewalWindowRule(
  conn: Knex | Knex.Transaction,
  tenant: string,
  ruleId: string
): Promise<MarketplaceRenewalWindowRuleRow | null> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const normalizedRuleId = assertRenewalUuid(ruleId, 'ruleId');
  const row = await marketplaceRenewalWindowTables(conn, normalizedTenant)
    .rules()
    .where({ rule_id: normalizedRuleId })
    .first();
  return row ?? null;
}

export interface ListMarketplaceRenewalWindowRulesFilter {
  readonly status?: MarketplaceRenewalRuleStatus;
  readonly scopeKind?: MarketplaceRenewalRuleScopeKind;
  readonly connectionId?: string;
  readonly externalIdentityId?: string;
}

export async function listMarketplaceRenewalWindowRules(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListMarketplaceRenewalWindowRulesFilter = {}
): Promise<MarketplaceRenewalWindowRuleRow[]> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const query = marketplaceRenewalWindowTables(conn, normalizedTenant).rules();
  if (filter.status) {
    query.andWhere('status', assertRenewalRuleStatus(filter.status));
  }
  if (filter.scopeKind) {
    query.andWhere('scope_kind', assertRenewalRuleScopeKind(filter.scopeKind));
  }
  if (filter.connectionId) {
    query.andWhere(
      'connection_id',
      assertRenewalUuid(filter.connectionId, 'connectionId')
    );
  }
  if (filter.externalIdentityId) {
    query.andWhere(
      'external_identity_id',
      assertRenewalUuid(filter.externalIdentityId, 'externalIdentityId')
    );
  }
  return query.orderBy('lead_days', 'desc').orderBy('rule_id', 'asc');
}

// ── Subscription Evidence & Attribution Loading ──────────────────────────────

interface SubscriptionTermSnapshot {
  readonly tenant: string;
  readonly connectionId: string;
  readonly providerKey: string;
  readonly connectionStatus: string;
  readonly externalIdentityId: string;
  readonly externalSubscriptionId: string;
  readonly displayName: string | null;
  readonly accountScope: string;
  readonly providerNamespace: string;
  readonly identityStatus: string;
  readonly termMetadata: Record<string, unknown>;
  readonly latestObservation: {
    readonly observationId: string;
    readonly sourceId: string;
    readonly sourceStatus: string;
    readonly measure: string;
    readonly valueStatus: string;
    readonly billingTerm: string | null;
    readonly commitmentTerm: string | null;
    readonly renewalAt: string | null;
    readonly cancellationDeadlineAt: string | null;
    readonly sourceEvidenceRef: string;
    readonly payloadMetadata: Record<string, unknown>;
  } | null;
  readonly attribution: {
    readonly attributionScope: MarketplaceRenewalAttributionScope;
    readonly clientId: string | null;
    readonly subjectMappingId: string | null;
    readonly supplierOfferId: string | null;
    readonly serviceId: string | null;
    readonly bindingId: string | null;
    readonly clientContractId: string | null;
    readonly contractLineId: string | null;
  };
}

interface RawObservationCandidate {
  observation_id: string;
  source_id: string;
  measure: string;
  value_status: string;
  billing_term: string | null;
  commitment_term: string | null;
  renewal_at: Date | string | null;
  cancellation_deadline_at: Date | string | null;
  source_evidence_ref: string;
  payload_metadata: unknown;
  effective_at: Date | string | null;
  effective_start: Date | string | null;
  observed_at: Date | string;
  created_at: Date | string;
}

function effectiveRankMs(obs: RawObservationCandidate): number {
  const ref = obs.effective_at ?? obs.effective_start ?? obs.observed_at;
  return new Date(ref).getTime();
}

function compareObservationsDesc(
  a: RawObservationCandidate,
  b: RawObservationCandidate
): number {
  const effDiff = effectiveRankMs(b) - effectiveRankMs(a);
  if (effDiff !== 0) return effDiff;
  const obsDiff = new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime();
  if (obsDiff !== 0) return obsDiff;
  const createdDiff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  if (createdDiff !== 0) return createdDiff;
  return a.observation_id < b.observation_id ? 1 : -1;
}

async function loadSubscriptionTermSnapshot(
  conn: Knex | Knex.Transaction,
  tenant: string,
  externalIdentityId: string
): Promise<SubscriptionTermSnapshot | null> {
  const scoped = tenantDb(conn, tenant);

  const identity = (await scoped
    .table('marketplace_external_identities')
    .where({
      identity_id: externalIdentityId,
      entity_family: 'subscription_term',
    })
    .first()) as Record<string, unknown> | undefined;

  if (!identity) {
    return null;
  }

  const connectionId = String(identity.connection_id);
  const connection = (await scoped
    .table('marketplace_connections')
    .where({ connection_id: connectionId })
    .first('connection_id', 'provider_key', 'status')) as
    | { connection_id: string; provider_key: string; status: string }
    | undefined;

  if (!connection) {
    return null;
  }

  // Load all observations for this subscription_term identity and pick the latest per measure.
  const observations = (await scoped
    .table('marketplace_observations')
    .where({
      connection_id: connectionId,
      identity_id: externalIdentityId,
      entity_family: 'subscription_term',
    })
    .select(
      'observation_id',
      'source_id',
      'measure',
      'value_status',
      'billing_term',
      'commitment_term',
      'renewal_at',
      'cancellation_deadline_at',
      'source_evidence_ref',
      'payload_metadata',
      'effective_at',
      'effective_start',
      'observed_at',
      'created_at'
    )) as RawObservationCandidate[];

  const latestByMeasure = new Map<string, RawObservationCandidate>();
  for (const obs of observations) {
    const existing = latestByMeasure.get(obs.measure);
    if (!existing || compareObservationsDesc(obs, existing) < 0) {
      latestByMeasure.set(obs.measure, obs);
    }
  }

  const latestCandidates = [...latestByMeasure.values()].sort(compareObservationsDesc);

  let chosenObs: RawObservationCandidate | null = null;
  if (latestCandidates.length > 0) {
    // If all latest per-measure observations are removed, pick the newest removed one.
    const allRemoved = latestCandidates.every((o) => o.value_status === 'removed');
    if (allRemoved) {
      chosenObs = latestCandidates[0]!;
    } else {
      // Check if any active measure explicitly flags cancellation in payload_metadata.
      const cancelledCandidate = latestCandidates.find((o) =>
        hasExplicitCancellationFlag(safeParseJsonObject(o.payload_metadata))
      );
      if (cancelledCandidate) {
        chosenObs = cancelledCandidate;
      } else {
        // Prefer the newest observation carrying term dates (cancellation_deadline_at or renewal_at).
        const datedCandidate = latestCandidates.find(
          (o) =>
            o.value_status !== 'removed' &&
            (o.cancellation_deadline_at !== null || o.renewal_at !== null)
        );
        chosenObs = datedCandidate ?? latestCandidates[0]!;
      }
    }
  }

  let latestObservation: SubscriptionTermSnapshot['latestObservation'] = null;
  if (chosenObs) {
    const source = (await scoped
      .table('marketplace_sources')
      .where({
        connection_id: connectionId,
        source_id: chosenObs.source_id,
      })
      .first('source_id', 'status')) as
      | { source_id: string; status: string }
      | undefined;

    latestObservation = {
      observationId: String(chosenObs.observation_id),
      sourceId: String(chosenObs.source_id),
      sourceStatus: source ? String(source.status) : 'disabled',
      measure: String(chosenObs.measure),
      valueStatus: String(chosenObs.value_status),
      billingTerm: chosenObs.billing_term ? String(chosenObs.billing_term) : null,
      commitmentTerm: chosenObs.commitment_term
        ? String(chosenObs.commitment_term)
        : null,
      renewalAt: chosenObs.renewal_at
        ? new Date(chosenObs.renewal_at).toISOString()
        : null,
      cancellationDeadlineAt: chosenObs.cancellation_deadline_at
        ? new Date(chosenObs.cancellation_deadline_at).toISOString()
        : null,
      sourceEvidenceRef: String(chosenObs.source_evidence_ref),
      payloadMetadata: safeParseJsonObject(chosenObs.payload_metadata),
    };
  }

  // Resolve client & catalog attribution.
  const accountScope = String(identity.account_scope);
  const providerNamespace = String(identity.provider_namespace);

  const accountMapping = (await scoped
    .table('marketplace_account_mappings')
    .where({
      connection_id: connectionId,
      account_scope: accountScope,
      provider_namespace: providerNamespace,
      mapping_status: 'mapped',
    })
    .first('scope_kind', 'client_id')) as
    | { scope_kind: string; client_id: string | null }
    | undefined;

  const subjectMapping = (await scoped
    .table('marketplace_subject_mappings')
    .where({
      connection_id: connectionId,
      external_identity_id: externalIdentityId,
    })
    .whereNot({ mapping_status: 'archived' })
    .first('subject_mapping_id', 'service_id', 'supplier_offer_id', 'mapping_status')) as
    | {
        subject_mapping_id: string;
        service_id: string | null;
        supplier_offer_id: string | null;
        mapping_status: string;
      }
    | undefined;

  const subjectMappingId = subjectMapping?.subject_mapping_id
    ? String(subjectMapping.subject_mapping_id)
    : null;
  let supplierOfferId = subjectMapping?.supplier_offer_id
    ? String(subjectMapping.supplier_offer_id)
    : null;
  let serviceId = subjectMapping?.service_id ? String(subjectMapping.service_id) : null;

  // If offer is mapped but service_id wasn't stored on subject mapping, read from supplier offer.
  if (supplierOfferId && !serviceId) {
    const offer = (await scoped
      .table('marketplace_supplier_offers')
      .where({ supplier_offer_id: supplierOfferId })
      .first('service_id')) as { service_id: string | null } | undefined;
    if (offer?.service_id) {
      serviceId = String(offer.service_id);
    }
  }

  // Check shared pool funding links for this subscription subject mapping.
  let isSharedPoolFunded = false;
  if (subjectMappingId) {
    const fundingLink = (await scoped
      .table('marketplace_pool_funding_links')
      .where({
        subscription_subject_mapping_id: subjectMappingId,
        status: 'active',
      })
      .first('funding_link_id')) as { funding_link_id: string } | undefined;
    if (fundingLink) {
      isSharedPoolFunded = true;
    }
  }

  // Look up active contract item bindings linked directly to this subscription's subject mapping.
  let bindingId: string | null = null;
  let clientContractId: string | null = null;
  let contractLineId: string | null = null;
  let boundClientId: string | null = null;

  if (subjectMappingId) {
    const bindings = (await scoped
      .table('marketplace_contract_item_bindings')
      .where({
        subject_mapping_id: subjectMappingId,
        status: 'active',
      })
      .select(
        'binding_id',
        'client_contract_id',
        'contract_line_id',
        'service_id',
        'supplier_offer_id'
      )) as Array<{
      binding_id: string;
      client_contract_id: string;
      contract_line_id: string;
      service_id: string;
      supplier_offer_id: string | null;
    }>;

    if (bindings.length === 1) {
      const b = bindings[0]!;
      bindingId = String(b.binding_id);
      clientContractId = String(b.client_contract_id);
      contractLineId = String(b.contract_line_id);
      if (!serviceId && b.service_id) serviceId = String(b.service_id);
      if (!supplierOfferId && b.supplier_offer_id) {
        supplierOfferId = String(b.supplier_offer_id);
      }

      const cc = (await scoped
        .table('client_contracts')
        .where({ client_contract_id: clientContractId })
        .first('client_id')) as { client_id: string | null } | undefined;
      if (cc?.client_id) {
        boundClientId = String(cc.client_id);
      }
    }
  }

  let attributionScope: MarketplaceRenewalAttributionScope = 'unattributed';
  let clientId: string | null = null;

  if (accountMapping?.scope_kind === 'client' && accountMapping.client_id) {
    attributionScope = 'client';
    clientId = String(accountMapping.client_id);
  } else if (boundClientId && !isSharedPoolFunded && accountMapping?.scope_kind !== 'shared_pool') {
    attributionScope = 'client';
    clientId = boundClientId;
  } else if (accountMapping?.scope_kind === 'shared_pool' || isSharedPoolFunded) {
    attributionScope = 'shared_pool';
    clientId = null;
  }

  return {
    tenant,
    connectionId,
    providerKey: String(connection.provider_key),
    connectionStatus: String(connection.status),
    externalIdentityId,
    externalSubscriptionId: String(identity.external_id),
    displayName: identity.display_name ? String(identity.display_name) : null,
    accountScope,
    providerNamespace,
    identityStatus: String(identity.status),
    termMetadata: safeParseJsonObject(identity.term_metadata),
    latestObservation,
    attribution: {
      attributionScope,
      clientId,
      subjectMappingId,
      supplierOfferId,
      serviceId,
      bindingId,
      clientContractId,
      contractLineId,
    },
  };
}

function ruleMatchesSubscription(
  rule: MarketplaceRenewalWindowRuleRow,
  snapshot: SubscriptionTermSnapshot
): boolean {
  if (rule.status !== 'active') return false;
  switch (rule.scope_kind) {
    case 'tenant':
      return true;
    case 'connection':
      return rule.connection_id === snapshot.connectionId;
    case 'supplier_offer':
      return (
        snapshot.attribution.supplierOfferId !== null &&
        rule.supplier_offer_id === snapshot.attribution.supplierOfferId
      );
    case 'service':
      return (
        snapshot.attribution.serviceId !== null &&
        rule.service_id === snapshot.attribution.serviceId
      );
    case 'subject_mapping':
      return (
        snapshot.attribution.subjectMappingId !== null &&
        rule.subject_mapping_id === snapshot.attribution.subjectMappingId
      );
    case 'subscription':
      return (
        rule.connection_id === snapshot.connectionId &&
        rule.external_identity_id === snapshot.externalIdentityId
      );
    default:
      return false;
  }
}

// ── Transactional Invalidation & Sync Helpers ────────────────────────────────

export interface InvalidatePendingRenewalWindowsResult {
  readonly invalidatedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
}

/**
 * Invalidate all `pending`/`failed` renewal-window occurrences for a specific
 * subscription (optionally excluding occurrences matching `keepTermFingerprint`
 * and `keepRuleIds`). Never mutates `delivered` occurrences.
 */
export async function invalidatePendingRenewalWindowOccurrencesForSubscription(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    readonly externalIdentityId: string;
    readonly reason: MarketplaceRenewalInvalidationReason;
    readonly now?: Date | string;
    readonly keepTermFingerprint?: string;
    readonly keepRuleIds?: readonly string[];
  }
): Promise<InvalidatePendingRenewalWindowsResult> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const externalIdentityId = assertRenewalUuid(
    input.externalIdentityId,
    'externalIdentityId'
  );
  const nowIso = parseRenewalTimestamp(input.now ?? new Date(), 'now').iso;

  const execute = async (trx: Knex.Transaction) => {
    await acquireSubscriptionRenewalLock(trx, normalizedTenant, externalIdentityId);
    const tables = marketplaceWorkflowOccurrenceTables(trx, normalizedTenant);
    const pendingRows = await tables
      .occurrences()
      .where({
        occurrence_kind: 'renewal_window',
        external_identity_id: externalIdentityId,
      })
      .whereIn('delivery_status', ['pending', 'failed']);

    const keepRuleSet = input.keepRuleIds
      ? new Set(input.keepRuleIds.map((id) => id.toLowerCase()))
      : null;

    const toInvalidateIds: string[] = [];
    for (const row of pendingRows) {
      const fingerprintMatches =
        input.keepTermFingerprint !== undefined &&
        row.term_fingerprint === input.keepTermFingerprint;
      const ruleMatches =
        keepRuleSet !== null &&
        typeof row.renewal_window_rule_id === 'string' &&
        keepRuleSet.has(row.renewal_window_rule_id.toLowerCase());
      if (fingerprintMatches && ruleMatches) {
        continue;
      }
      toInvalidateIds.push(row.occurrence_id);
    }

    if (toInvalidateIds.length === 0) {
      return { invalidatedOccurrences: [] };
    }

    const updated = await tables
      .occurrences()
      .whereIn('occurrence_id', toInvalidateIds)
      .whereIn('delivery_status', ['pending', 'failed'])
      .update({
        delivery_status: 'invalidated',
        invalidated_at: nowIso,
        invalidation_reason: input.reason,
        updated_at: nowIso,
      })
      .returning('*');

    return { invalidatedOccurrences: updated };
  };

  if ('isTransaction' in conn && conn.isTransaction) {
    return execute(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, execute);
}

export interface SyncSubscriptionRenewalWindowsInput {
  readonly now?: Date | string;
  readonly externalIdentityIds?: readonly string[];
  /**
   * When true (default), stages upcoming actionable occurrences (`now < scheduledFor`)
   * as `delivery_status = 'pending'` with `scheduled_for = scheduledFor` so they are
   * durably tracked and cleanly invalidated if the term changes or is cancelled before
   * the window opens. Delivery always waits until `now >= scheduled_for`.
   */
  readonly stageUpcoming?: boolean;
  readonly catchUpGraceMs?: number;
}

export interface SyncSubscriptionRenewalWindowsResult {
  readonly evaluatedSubscriptions: number;
  readonly createdOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly stagedPending: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly dueOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly invalidatedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly skippedExpired: number;
}

/**
 * Transactionally evaluate subscription terms against active renewal-window
 * rules for a tenant:
 *   - Invalidates any `pending`/`failed` occurrences whose term changed, was
 *     cancelled/removed, whose connection/source went inactive, whose rule was
 *     disabled, or whose effective deadline has passed (`window_expired`).
 *   - Never mutates already-delivered occurrences.
 *   - Persists deterministic `renewal_window` occurrences (idempotent on
 *     `(tenant, occurrence_key)`) for due windows and (when `stageUpcoming` is
 *     true) upcoming windows.
 *   - Updates `isCatchUp` / `occurred_at` on still-pending staged occurrences
 *     when they transition into due catch-up delivery.
 */
export async function syncSubscriptionRenewalWindowsForTenant(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: SyncSubscriptionRenewalWindowsInput = {}
): Promise<SyncSubscriptionRenewalWindowsResult> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const nowParsed = parseRenewalTimestamp(input.now ?? new Date(), 'now');
  const stageUpcoming = input.stageUpcoming ?? true;

  const execute = async (trx: Knex.Transaction): Promise<SyncSubscriptionRenewalWindowsResult> => {
    const scoped = tenantDb(trx, normalizedTenant);
    const tenantTimeZone = await loadTenantBusinessTimeZone(trx, normalizedTenant);
    const activeRules = await listMarketplaceRenewalWindowRules(
      trx,
      normalizedTenant,
      { status: 'active' }
    );

    // Collect candidate subscription identity IDs: all subscription_term identities
    // plus any external_identity_id with pending/failed renewal_window occurrences.
    let identityIds: string[];
    if (input.externalIdentityIds && input.externalIdentityIds.length > 0) {
      identityIds = Array.from(
        new Set(
          input.externalIdentityIds.map((id) =>
            assertRenewalUuid(id, 'externalIdentityId')
          )
        )
      ).sort();
    } else {
      const subRows = (await scoped
        .table('marketplace_external_identities')
        .where({ entity_family: 'subscription_term' })
        .select('identity_id')) as Array<{ identity_id: string }>;
      const pendingRows = (await marketplaceWorkflowOccurrenceTables(
        trx,
        normalizedTenant
      )
        .occurrences()
        .where({ occurrence_kind: 'renewal_window' })
        .whereIn('delivery_status', ['pending', 'failed'])
        .whereNotNull('external_identity_id')
        .distinct('external_identity_id')) as Array<{
        external_identity_id: string;
      }>;

      identityIds = Array.from(
        new Set([
          ...subRows.map((r) => String(r.identity_id).toLowerCase()),
          ...pendingRows.map((r) => String(r.external_identity_id).toLowerCase()),
        ])
      ).sort();
    }

    const createdOccurrences: MarketplaceWorkflowOccurrenceRow[] = [];
    const stagedPending: MarketplaceWorkflowOccurrenceRow[] = [];
    const dueOccurrences: MarketplaceWorkflowOccurrenceRow[] = [];
    const invalidatedOccurrences: MarketplaceWorkflowOccurrenceRow[] = [];
    let skippedExpired = 0;

    const occTables = marketplaceWorkflowOccurrenceTables(trx, normalizedTenant);

    for (const externalIdentityId of identityIds) {
      await acquireSubscriptionRenewalLock(trx, normalizedTenant, externalIdentityId);

      const snapshot = await loadSubscriptionTermSnapshot(
        trx,
        normalizedTenant,
        externalIdentityId
      );

      const existingPending = await occTables
        .occurrences()
        .where({
          occurrence_kind: 'renewal_window',
          external_identity_id: externalIdentityId,
        })
        .whereIn('delivery_status', ['pending', 'failed']);

      if (!snapshot) {
        if (existingPending.length > 0) {
          const updated = await occTables
            .occurrences()
            .whereIn(
              'occurrence_id',
              existingPending.map((r) => r.occurrence_id)
            )
            .whereIn('delivery_status', ['pending', 'failed'])
            .update({
              delivery_status: 'invalidated',
              invalidated_at: nowParsed.iso,
              invalidation_reason: 'subscription_removed',
              updated_at: nowParsed.iso,
            })
            .returning('*');
          invalidatedOccurrences.push(...updated);
        }
        continue;
      }

      const deadlineResult = resolveSubscriptionTermDeadline({
        connectionStatus: snapshot.connectionStatus,
        sourceStatus: snapshot.latestObservation?.sourceStatus ?? null,
        identityStatus: snapshot.identityStatus,
        observationValueStatus: snapshot.latestObservation?.valueStatus ?? null,
        cancellationDeadlineAt: snapshot.latestObservation?.cancellationDeadlineAt,
        renewalAt: snapshot.latestObservation?.renewalAt,
        termMetadata: snapshot.termMetadata,
        payloadMetadata: snapshot.latestObservation?.payloadMetadata,
      });

      if (deadlineResult.actionable === false || !snapshot.latestObservation) {
        if (existingPending.length > 0) {
          const reason: MarketplaceRenewalInvalidationReason =
            deadlineResult.actionable === false
              ? deadlineResult.invalidationReason
              : 'term_cancelled';
          const updated = await occTables
            .occurrences()
            .whereIn(
              'occurrence_id',
              existingPending.map((r) => r.occurrence_id)
            )
            .whereIn('delivery_status', ['pending', 'failed'])
            .update({
              delivery_status: 'invalidated',
              invalidated_at: nowParsed.iso,
              invalidation_reason: reason,
              updated_at: nowParsed.iso,
            })
            .returning('*');
          invalidatedOccurrences.push(...updated);
        }
        continue;
      }

      const currentTermFingerprint = computeSubscriptionTermFingerprint({
        externalIdentityId: snapshot.externalIdentityId,
        deadlineBasis: deadlineResult.deadlineBasis,
        effectiveDeadlineAt: deadlineResult.effectiveDeadlineAt,
        cancellationDeadlineAt: deadlineResult.cancellationDeadlineAt,
        renewalAt: deadlineResult.renewalAt,
        billingTerm: snapshot.latestObservation.billingTerm,
        commitmentTerm: snapshot.latestObservation.commitmentTerm,
      });

      const matchingRules = activeRules.filter((rule) =>
        ruleMatchesSubscription(rule, snapshot)
      );
      const matchingRuleIds = new Set(matchingRules.map((r) => r.rule_id.toLowerCase()));

      // Determine expected occurrence keys for currently active actionable windows.
      const evaluatedRules = matchingRules.map((rule) => {
        const businessTimezone = resolveBusinessTimeZone(
          rule.business_timezone,
          tenantTimeZone
        );
        const schedule = evaluateRenewalWindowSchedule({
          effectiveDeadlineAt: deadlineResult.effectiveDeadlineAt,
          leadDays: rule.lead_days,
          businessTimezone,
          localTriggerTime: rule.local_trigger_time,
          now: nowParsed.date,
          catchUpGraceMs: input.catchUpGraceMs,
        });
        const occurrenceKey = computeRenewalWindowOccurrenceKey({
          externalIdentityId: snapshot.externalIdentityId,
          ruleId: rule.rule_id,
          termFingerprint: currentTermFingerprint,
          leadDays: rule.lead_days,
          deadlineBasis: deadlineResult.deadlineBasis,
          effectiveDeadlineLocalDate: schedule.effectiveDeadlineLocalDate,
        });
        return { rule, businessTimezone, schedule, occurrenceKey };
      });

      const validActionableKeys = new Set(
        evaluatedRules
          .filter((entry) => entry.schedule.isActionable)
          .map((entry) => entry.occurrenceKey)
      );

      // Invalidate any pending/failed occurrence that is no longer valid for this subscription.
      for (const pending of existingPending) {
        if (validActionableKeys.has(pending.occurrence_key)) {
          continue;
        }
        let reason: MarketplaceRenewalInvalidationReason;
        if (pending.term_fingerprint !== currentTermFingerprint) {
          reason = 'term_changed';
        } else if (
          !pending.renewal_window_rule_id ||
          !matchingRuleIds.has(pending.renewal_window_rule_id.toLowerCase())
        ) {
          reason = 'rule_disabled';
        } else {
          // Matching rule + fingerprint, but no longer actionable -> deadline passed.
          const expiredEntry = evaluatedRules.find(
            (e) => e.occurrenceKey === pending.occurrence_key
          );
          reason =
            expiredEntry && expiredEntry.schedule.state === 'expired'
              ? 'window_expired'
              : 'term_changed';
        }

        const [updated] = await occTables
          .occurrences()
          .where({ occurrence_id: pending.occurrence_id })
          .whereIn('delivery_status', ['pending', 'failed'])
          .update({
            delivery_status: 'invalidated',
            invalidated_at: nowParsed.iso,
            invalidation_reason: reason,
            updated_at: nowParsed.iso,
          })
          .returning('*');
        if (updated) {
          invalidatedOccurrences.push(updated);
        }
      }

      // Persist or refresh actionable occurrences for each matching rule.
      for (const { rule, businessTimezone, schedule, occurrenceKey } of evaluatedRules) {
        if (schedule.state === 'expired') {
          skippedExpired += 1;
          continue;
        }
        if (schedule.state === 'upcoming' && !stageUpcoming) {
          continue;
        }

        const occurrenceId = computeMarketplaceOccurrenceId(
          normalizedTenant,
          occurrenceKey
        );
        const eventId = computeMarketplaceOccurrenceEventId(
          normalizedTenant,
          occurrenceKey
        );

        const label =
          snapshot.displayName ?? snapshot.externalSubscriptionId;
        const deadlineLabel =
          deadlineResult.deadlineBasis === 'cancellation_deadline'
            ? 'cancellation deadline'
            : 'renewal date (fallback)';
        const summary = `${label} entered its ${rule.lead_days}-day lead window ahead of ${deadlineLabel} (${schedule.effectiveDeadlineLocalDate} ${businessTimezone}).`;

        const occurredAt =
          schedule.state === 'due' ? nowParsed.iso : schedule.scheduledFor;

        const payload = buildMarketplaceRenewalWindowDuePayload({
          tenantId: normalizedTenant,
          occurredAt,
          occurrenceId,
          ruleId: rule.rule_id,
          leadWindowDays: rule.lead_days,
          businessTimezone,
          scheduledFor: schedule.scheduledFor,
          windowDate: schedule.windowDate,
          isCatchUp: schedule.isCatchUp,
          externalIdentityId: snapshot.externalIdentityId,
          externalSubscriptionId: snapshot.externalSubscriptionId,
          subscriptionDisplayName: snapshot.displayName,
          accountScope: snapshot.accountScope,
          providerNamespace: snapshot.providerNamespace,
          providerKey: snapshot.providerKey,
          connectionId: snapshot.connectionId,
          sourceId: snapshot.latestObservation.sourceId,
          termFingerprint: currentTermFingerprint,
          billingTerm: snapshot.latestObservation.billingTerm,
          commitmentTerm: snapshot.latestObservation.commitmentTerm,
          observationId: snapshot.latestObservation.observationId,
          sourceEvidenceRef: snapshot.latestObservation.sourceEvidenceRef,
          clientId: snapshot.attribution.clientId,
          subjectMappingId: snapshot.attribution.subjectMappingId,
          supplierOfferId: snapshot.attribution.supplierOfferId,
          serviceId: snapshot.attribution.serviceId,
          bindingId: snapshot.attribution.bindingId,
          clientContractId: snapshot.attribution.clientContractId,
          contractLineId: snapshot.attribution.contractLineId,
          attributionScope: snapshot.attribution.attributionScope,
          deadlineBasis: deadlineResult.deadlineBasis,
          effectiveDeadlineAt: deadlineResult.effectiveDeadlineAt,
          effectiveDeadlineLocalDate: schedule.effectiveDeadlineLocalDate,
          cancellationDeadlineAt: deadlineResult.cancellationDeadlineAt,
          renewalAt: deadlineResult.renewalAt,
          summary,
          reason: deadlineResult.reason,
        });

        const inserted = await occTables
          .occurrences()
          .insert({
            tenant: normalizedTenant,
            occurrence_id: occurrenceId,
            occurrence_kind: 'renewal_window',
            event_type: MARKETPLACE_RENEWAL_WINDOW_DUE_EVENT_TYPE,
            occurrence_key: occurrenceKey,
            event_id: eventId,
            issue_id: null,
            history_id: null,
            issue_sequence_number: null,
            transition_kind: null,
            provider_key: snapshot.providerKey,
            connection_id: snapshot.connectionId,
            source_id: snapshot.latestObservation.sourceId,
            client_id: snapshot.attribution.clientId,
            binding_id: snapshot.attribution.bindingId,
            client_contract_id: snapshot.attribution.clientContractId,
            contract_line_id: snapshot.attribution.contractLineId,
            service_id: snapshot.attribution.serviceId,
            subject_mapping_id: snapshot.attribution.subjectMappingId,
            supplier_offer_id: snapshot.attribution.supplierOfferId,
            external_identity_id: snapshot.externalIdentityId,
            renewal_window_rule_id: rule.rule_id,
            term_fingerprint: currentTermFingerprint,
            scheduled_for: schedule.scheduledFor,
            invalidated_at: null,
            invalidation_reason: null,
            occurred_at: occurredAt,
            payload_schema_ref: MARKETPLACE_RENEWAL_WINDOW_DUE_SCHEMA_REF,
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
            created_at: nowParsed.iso,
            updated_at: nowParsed.iso,
          })
          .onConflict(['tenant', 'occurrence_key'])
          .ignore()
          .returning('*');

        let occurrenceRow: MarketplaceWorkflowOccurrenceRow | undefined =
          inserted[0];

        if (occurrenceRow) {
          createdOccurrences.push(occurrenceRow);
        } else {
          occurrenceRow = await occTables
            .occurrences()
            .where({ occurrence_key: occurrenceKey })
            .first();

          // If an existing staged/failed occurrence is still undelivered, keep its
          // schedule (`scheduled_for`, `occurred_at`), attribution columns, payload
          // snapshot (e.g. updated businessTimezone, isCatchUp, attributionScope),
          // and record_reference in sync for both `upcoming` and `due` states.
          if (
            occurrenceRow &&
            (occurrenceRow.delivery_status === 'pending' ||
              occurrenceRow.delivery_status === 'failed')
          ) {
            const existingScheduledForIso =
              occurrenceRow.scheduled_for !== null &&
              occurrenceRow.scheduled_for !== undefined
                ? new Date(occurrenceRow.scheduled_for).toISOString()
                : null;
            const existingOccurredAtIso = new Date(
              occurrenceRow.occurred_at
            ).toISOString();
            const existingSnapshot = safeParseJsonObject(
              occurrenceRow.payload_snapshot
            );

            const needsRefresh =
              existingScheduledForIso !== schedule.scheduledFor ||
              existingOccurredAtIso !== occurredAt ||
              (occurrenceRow.source_id ?? null) !==
                snapshot.latestObservation.sourceId ||
              (occurrenceRow.client_id ?? null) !==
                snapshot.attribution.clientId ||
              (occurrenceRow.binding_id ?? null) !==
                snapshot.attribution.bindingId ||
              (occurrenceRow.client_contract_id ?? null) !==
                snapshot.attribution.clientContractId ||
              (occurrenceRow.contract_line_id ?? null) !==
                snapshot.attribution.contractLineId ||
              (occurrenceRow.service_id ?? null) !==
                snapshot.attribution.serviceId ||
              (occurrenceRow.subject_mapping_id ?? null) !==
                snapshot.attribution.subjectMappingId ||
              (occurrenceRow.supplier_offer_id ?? null) !==
                snapshot.attribution.supplierOfferId ||
              existingSnapshot.businessTimezone !== businessTimezone ||
              existingSnapshot.windowDate !== schedule.windowDate ||
              existingSnapshot.isCatchUp !== schedule.isCatchUp ||
              existingSnapshot.attributionScope !==
                snapshot.attribution.attributionScope ||
              existingSnapshot.observationId !==
                snapshot.latestObservation.observationId ||
              (existingSnapshot.subscriptionDisplayName ?? null) !==
                snapshot.displayName;

            if (needsRefresh) {
              const [refreshed] = await occTables
                .occurrences()
                .where({ occurrence_id: occurrenceRow.occurrence_id })
                .whereIn('delivery_status', ['pending', 'failed'])
                .update({
                  source_id: snapshot.latestObservation.sourceId,
                  client_id: snapshot.attribution.clientId,
                  binding_id: snapshot.attribution.bindingId,
                  client_contract_id: snapshot.attribution.clientContractId,
                  contract_line_id: snapshot.attribution.contractLineId,
                  service_id: snapshot.attribution.serviceId,
                  subject_mapping_id: snapshot.attribution.subjectMappingId,
                  supplier_offer_id: snapshot.attribution.supplierOfferId,
                  scheduled_for: schedule.scheduledFor,
                  occurred_at: occurredAt,
                  payload_snapshot: JSON.stringify(payload) as unknown as Record<
                    string,
                    unknown
                  >,
                  record_reference: JSON.stringify(
                    payload.recordReference
                  ) as unknown as Record<string, unknown>,
                  updated_at: nowParsed.iso,
                })
                .returning('*');
              if (refreshed) {
                occurrenceRow = refreshed;
              }
            }
          }
        }

        if (!occurrenceRow) continue;

        if (schedule.state === 'upcoming') {
          if (occurrenceRow.delivery_status === 'pending') {
            stagedPending.push(occurrenceRow);
          }
        } else if (
          schedule.state === 'due' &&
          (occurrenceRow.delivery_status === 'pending' ||
            occurrenceRow.delivery_status === 'failed')
        ) {
          dueOccurrences.push(occurrenceRow);
        }
      }
    }

    return {
      evaluatedSubscriptions: identityIds.length,
      createdOccurrences,
      stagedPending,
      dueOccurrences,
      invalidatedOccurrences,
      skippedExpired,
    };
  };

  if ('isTransaction' in conn && conn.isTransaction) {
    return execute(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, execute);
}

// ── End-to-End Tenant Evaluation + Post-Commit Delivery Orchestrator ─────────

export interface EvaluateAndDeliverRenewalWindowsInput
  extends SyncSubscriptionRenewalWindowsInput {
  readonly deliver?: boolean;
  readonly deliveryLimit?: number;
}

export interface EvaluateAndDeliverRenewalWindowsResult {
  readonly evaluatedSubscriptions: number;
  readonly createdOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly stagedPending: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly invalidatedOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly dueOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly deliveredOccurrences: readonly MarketplaceWorkflowOccurrenceRow[];
  readonly skippedExpired: number;
  readonly failedDeliveries: readonly {
    readonly occurrenceId: string;
    readonly error: string;
  }[];
}

/**
 * Evaluate renewal windows and invalidate stale/changed/cancelled occurrences
 * transactionally, then deliver due pending/failed `renewal_window` occurrences
 * post-commit through the workflow event pipeline.
 */
export async function evaluateAndDeliverRenewalWindowsForTenant(
  conn: Knex,
  tenant: string,
  input: EvaluateAndDeliverRenewalWindowsInput = {}
): Promise<EvaluateAndDeliverRenewalWindowsResult> {
  const normalizedTenant = assertRenewalUuid(tenant, 'tenant');
  const nowParsed = parseRenewalTimestamp(input.now ?? new Date(), 'now');
  const shouldDeliver = input.deliver ?? true;

  const syncResult = await syncSubscriptionRenewalWindowsForTenant(
    conn,
    normalizedTenant,
    {
      now: nowParsed.date,
      externalIdentityIds: input.externalIdentityIds,
      stageUpcoming: input.stageUpcoming,
      catchUpGraceMs: input.catchUpGraceMs,
    }
  );

  const hasIdentityFilter =
    Boolean(input.externalIdentityIds && input.externalIdentityIds.length > 0);

  if (!shouldDeliver || (hasIdentityFilter && syncResult.dueOccurrences.length === 0)) {
    return {
      evaluatedSubscriptions: syncResult.evaluatedSubscriptions,
      createdOccurrences: syncResult.createdOccurrences,
      stagedPending: syncResult.stagedPending,
      invalidatedOccurrences: syncResult.invalidatedOccurrences,
      dueOccurrences: syncResult.dueOccurrences,
      deliveredOccurrences: [],
      skippedExpired: syncResult.skippedExpired,
      failedDeliveries: [],
    };
  }

  const deliveryResult = await deliverPendingMarketplaceWorkflowOccurrences(
    conn,
    normalizedTenant,
    {
      occurrenceKind: 'renewal_window',
      limit: input.deliveryLimit ?? 200,
      now: nowParsed.date,
      ...(hasIdentityFilter
        ? {
            occurrenceIds: syncResult.dueOccurrences.map((o) => o.occurrence_id),
          }
        : {}),
    }
  );

  return {
    evaluatedSubscriptions: syncResult.evaluatedSubscriptions,
    createdOccurrences: syncResult.createdOccurrences,
    stagedPending: syncResult.stagedPending,
    invalidatedOccurrences: [
      ...syncResult.invalidatedOccurrences,
      ...deliveryResult.invalidated,
    ],
    dueOccurrences: syncResult.dueOccurrences,
    deliveredOccurrences: deliveryResult.delivered,
    skippedExpired: syncResult.skippedExpired,
    failedDeliveries: deliveryResult.failed,
  };
}

// ── Authorized Subscription Record Reference Resolution ──────────────────────

export interface ResolvedAuthorizedMarketplaceRenewalReference {
  readonly externalIdentity: Record<string, unknown>;
  readonly latestObservation: Record<string, unknown> | null;
  readonly deadlineBasis: MarketplaceRenewalDeadlineBasis | null;
  readonly effectiveDeadlineAt: string | null;
  readonly attributionScope: MarketplaceRenewalAttributionScope;
  readonly recordReference: MarketplaceRenewalRecordReference;
}

/**
 * Resolve an authorized marketplace subscription term record reference (or
 * canonical URI) strictly within `authorizedTenantId`.
 *
 * Verifies tenant ownership before touching the database, queries strictly
 * through `tenantDb(conn, authorizedTenantId)`, and rejects cross-tenant
 * lookups fail-fast with `cross_tenant_forbidden`.
 */
export async function resolveAuthorizedMarketplaceRenewalReference(
  conn: Knex | Knex.Transaction,
  authorizedTenantId: string,
  referenceOrUri: MarketplaceRenewalRecordReference | string
): Promise<ResolvedAuthorizedMarketplaceRenewalReference> {
  const { tenantId, externalIdentityId } =
    assertAuthorizedMarketplaceRenewalReference(
      authorizedTenantId,
      referenceOrUri
    );

  const snapshot = await loadSubscriptionTermSnapshot(
    conn,
    tenantId,
    externalIdentityId
  );

  if (!snapshot) {
    throw new MarketplaceRenewalWindowError(
      'subscription_not_found',
      `Marketplace subscription identity "${externalIdentityId}" was not found in authorized tenant "${tenantId}".`
    );
  }

  const scoped = tenantDb(conn, tenantId);
  const externalIdentity = (await scoped
    .table('marketplace_external_identities')
    .where({
      connection_id: snapshot.connectionId,
      identity_id: snapshot.externalIdentityId,
    })
    .first()) as Record<string, unknown>;

  const latestObservationRow = snapshot.latestObservation
    ? ((await scoped
        .table('marketplace_observations')
        .where({
          connection_id: snapshot.connectionId,
          observation_id: snapshot.latestObservation.observationId,
        })
        .first()) as Record<string, unknown> | undefined) ?? null
    : null;

  const deadline = resolveSubscriptionTermDeadline({
    connectionStatus: snapshot.connectionStatus,
    sourceStatus: snapshot.latestObservation?.sourceStatus ?? null,
    identityStatus: snapshot.identityStatus,
    observationValueStatus: snapshot.latestObservation?.valueStatus ?? null,
    cancellationDeadlineAt: snapshot.latestObservation?.cancellationDeadlineAt,
    renewalAt: snapshot.latestObservation?.renewalAt,
    termMetadata: snapshot.termMetadata,
    payloadMetadata: snapshot.latestObservation?.payloadMetadata,
  });

  const recordReference = buildMarketplaceRenewalRecordReference({
    tenantId,
    connectionId: snapshot.connectionId,
    sourceId: snapshot.latestObservation?.sourceId ?? null,
    externalIdentityId: snapshot.externalIdentityId,
    externalSubscriptionId: snapshot.externalSubscriptionId,
    subjectMappingId: snapshot.attribution.subjectMappingId,
    supplierOfferId: snapshot.attribution.supplierOfferId,
    serviceId: snapshot.attribution.serviceId,
    clientId: snapshot.attribution.clientId,
    clientContractId: snapshot.attribution.clientContractId,
    contractLineId: snapshot.attribution.contractLineId,
    bindingId: snapshot.attribution.bindingId,
  });

  return {
    externalIdentity,
    latestObservation: latestObservationRow,
    deadlineBasis: deadline.actionable ? deadline.deadlineBasis : null,
    effectiveDeadlineAt: deadline.actionable ? deadline.effectiveDeadlineAt : null,
    attributionScope: snapshot.attribution.attributionScope,
    recordReference,
  };
}

// ── Maintenance Fan-Out Tenant Selector (EE-Only) ────────────────────────────

/**
 * Narrow tenant selector for the `marketplace-renewal-window-scan` maintenance
 * fan-out: selects distinct tenants that have at least one active renewal
 * window rule OR at least one pending/failed `renewal_window` occurrence (so
 * pending occurrences still get swept/invalidated even if all rules are later
 * disabled).
 */
export async function listMarketplaceRenewalScanTenants(
  db: TenantDb
): Promise<Array<{ tenant: string }>> {
  const [ruleTenants, pendingTenants] = await Promise.all([
    db
      .unscoped<{ tenant: string; status: string }>(
        MARKETPLACE_RENEWAL_WINDOW_TABLES.rules,
        'maintenance fanout narrows marketplace renewal-window scan to tenants with active rules'
      )
      .where({ status: 'active' })
      .distinct('tenant'),
    db
      .unscoped<{ tenant: string; occurrence_kind: string; delivery_status: string }>(
        'marketplace_workflow_occurrences',
        'maintenance fanout narrows marketplace renewal-window scan to tenants with pending renewal-window occurrences'
      )
      .where({ occurrence_kind: 'renewal_window' })
      .whereIn('delivery_status', ['pending', 'failed'])
      .distinct('tenant'),
  ]);

  const uniqueTenants = new Set<string>();
  for (const row of ruleTenants) {
    if (row?.tenant) uniqueTenants.add(String(row.tenant));
  }
  for (const row of pendingTenants) {
    if (row?.tenant) uniqueTenants.add(String(row.tenant));
  }

  return [...uniqueTenants].sort().map((tenant) => ({ tenant }));
}
