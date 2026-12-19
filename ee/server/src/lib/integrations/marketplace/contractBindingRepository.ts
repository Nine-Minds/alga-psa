/**
 * Tenant-scoped persistence repository for effective-dated client contract-item
 * quantity-authority bindings (plan pl-1c2265e9, slice S8, features F020, F024).
 *
 * Dark slice: every query flows through `tenantDb(conn, tenant)` and
 * `withTransaction(conn, ...)`. Existing `client_contracts`, `contract_lines`,
 * `contract_line_service_configuration`, `contract_line_unit_pricing_revisions`,
 * and `service_catalog` rows are NEVER mutated.
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import {
  stripCitusShardSuffix,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import {
  getSupplierOffer,
  marketplaceCatalogTables,
  type MarketplaceSubjectMappingRow,
  type MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';
import {
  MarketplaceContractBindingError,
  assertBindingAuthoritySubjectCompatibility,
  assertContractBindingCostAuthority,
  assertContractBindingInterval,
  assertContractBindingNonEmptyString,
  assertContractBindingStatus,
  assertQuantityAuthority,
  assertStaleAfterMs,
  bindingIntervalsOverlap,
  formatContractBindingItemScopeKey,
  parseContractBindingTimestampMs,
  resolveEffectiveContractItemBindingsPure,
  type ContractItemBindingCandidate,
  type MarketplaceContractBindingStatus,
  type MarketplaceQuantityAuthority,
  type ResolvedEffectiveBindingsResult,
} from './contractBindingContracts';

export const MARKETPLACE_CONTRACT_BINDING_TABLES = {
  bindings: 'marketplace_contract_item_bindings',
} as const;

export interface MarketplaceContractItemBindingRow
  extends ContractItemBindingCandidate {
  tenant: string;
  bound_by: string | null;
  binding_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplaceContractItemBindingWithClientRow
  extends MarketplaceContractItemBindingRow {
  client_id: string;
  contract_id: string;
}

export interface MarketplaceContractBindingTableAccessors {
  bindings: () => Knex.QueryBuilder<
    MarketplaceContractItemBindingRow,
    MarketplaceContractItemBindingRow[]
  >;
}

export function marketplaceContractBindingTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplaceContractBindingTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    bindings: () =>
      scoped.table<MarketplaceContractItemBindingRow>(
        MARKETPLACE_CONTRACT_BINDING_TABLES.bindings
      ),
  };
}

// ── Internal Validation & Concurrency Helpers ────────────────────────────────

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  return withTransaction(conn as Knex, work);
}

/**
 * Deterministic transaction-scoped advisory lock keyed on tenant +
 * `(clientContractId, contractLineId, serviceId, measure)` (omitting `configId`)
 * so concurrent writes mixing line+service-wide (`config_id IS NULL`) and
 * config-specific (`config_id = <uuid>`) bindings serialize cleanly before
 * overlap checking and insertion.
 *
 * Lock-order invariant: every mutating entry point must acquire this scope
 * advisory lock BEFORE taking any row-level `FOR UPDATE` lock on a binding row,
 * preventing create-vs-close/status lock-order inversion deadlocks.
 */
async function acquireContractBindingScopeLock(
  trx: Knex.Transaction,
  tenant: string,
  scope: {
    clientContractId: string;
    contractLineId: string;
    serviceId: string;
    configId?: string | null;
    measure: string;
  }
): Promise<void> {
  const lockKey = `marketplace_contract_binding:${tenant}:${formatContractBindingItemScopeKey(scope)}`;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [lockKey]);
}

function mapPgConstraintError(error: unknown): never {
  const pgErr = error as { code?: string; constraint?: string; message?: string };
  if (pgErr?.code === '23505') {
    const base = stripCitusShardSuffix(pgErr.constraint);
    if (
      base === 'marketplace_contract_bindings_active_no_cfg_ux' ||
      base === 'marketplace_contract_bindings_active_cfg_ux'
    ) {
      throw new MarketplaceContractBindingError(
        'overlapping_authority',
        `An active marketplace contract-item binding already exists at the same effective_start (${pgErr.message ?? base}).`
      );
    }
    throw new MarketplaceContractBindingError(
      'duplicate_conflict',
      `Duplicate marketplace contract-item binding conflict (${pgErr.message ?? base}).`
    );
  }
  throw error;
}

async function assertCanonicalProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  serviceId: string
): Promise<{ service_id: string; service_name: string; item_kind: string }> {
  const row = await tenantDb(conn, tenant)
    .table('service_catalog')
    .where({ service_id: serviceId })
    .select('service_id', 'service_name', 'item_kind')
    .first();
  if (!row || row.item_kind !== 'product') {
    throw new MarketplaceContractBindingError(
      'invalid_product',
      `Service "${serviceId}" is not an existing canonical product (item_kind = 'product') in tenant.`
    );
  }
  return row;
}

async function assertContractItemScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientContractId: string;
    contractLineId: string;
    serviceId: string;
    configId: string | null;
  }
): Promise<{
  clientContract: {
    client_contract_id: string;
    contract_id: string;
    client_id: string;
  };
  contractLine: {
    contract_line_id: string;
    contract_id: string | null;
  };
}> {
  const scoped = tenantDb(conn, tenant);
  const clientContract = await scoped
    .table('client_contracts')
    .where({ client_contract_id: input.clientContractId })
    .select('client_contract_id', 'contract_id', 'client_id')
    .first();
  if (!clientContract) {
    throw new MarketplaceContractBindingError(
      'invalid_contract_item',
      `Client contract "${input.clientContractId}" was not found in tenant.`
    );
  }

  const contractLine = await scoped
    .table('contract_lines')
    .where({ contract_line_id: input.contractLineId })
    .select('contract_line_id', 'contract_id')
    .first();
  if (!contractLine) {
    throw new MarketplaceContractBindingError(
      'invalid_contract_item',
      `Contract line "${input.contractLineId}" was not found in tenant.`
    );
  }
  if (
    contractLine.contract_id !== null &&
    contractLine.contract_id !== clientContract.contract_id
  ) {
    throw new MarketplaceContractBindingError(
      'invalid_contract_item',
      `Contract line "${input.contractLineId}" belongs to contract "${contractLine.contract_id}", not client contract "${input.clientContractId}" (contract "${clientContract.contract_id}").`
    );
  }

  if (input.configId !== null) {
    const config = await scoped
      .table('contract_line_service_configuration')
      .where({ config_id: input.configId })
      .select('config_id', 'contract_line_id', 'service_id')
      .first();
    if (!config) {
      throw new MarketplaceContractBindingError(
        'invalid_contract_item',
        `Contract line service configuration "${input.configId}" was not found in tenant.`
      );
    }
    if (
      config.contract_line_id !== input.contractLineId ||
      config.service_id !== input.serviceId
    ) {
      throw new MarketplaceContractBindingError(
        'invalid_contract_item',
        `Contract line service configuration "${input.configId}" does not match contractLineId "${input.contractLineId}" and serviceId "${input.serviceId}".`
      );
    }
  }

  return { clientContract, contractLine };
}

async function assertMappedSubjectMatchesBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    subjectMappingId: string;
    serviceId: string;
    quantityAuthority: MarketplaceQuantityAuthority;
    unitOfMeasure: string;
  }
): Promise<MarketplaceSubjectMappingRow> {
  const subject =
    (await marketplaceCatalogTables(conn, tenant)
      .subjectMappings()
      .where({ subject_mapping_id: input.subjectMappingId })
      .first()) ?? null;
  if (!subject) {
    throw new MarketplaceContractBindingError(
      'invalid_subject_mapping',
      `Subject mapping "${input.subjectMappingId}" was not found in tenant.`
    );
  }
  if (subject.mapping_status !== 'mapped') {
    throw new MarketplaceContractBindingError(
      'invalid_subject_mapping',
      `Subject mapping "${input.subjectMappingId}" must have mapping_status = "mapped" (got "${subject.mapping_status}").`
    );
  }
  if (subject.service_id !== input.serviceId) {
    throw new MarketplaceContractBindingError(
      'invalid_subject_mapping',
      `Subject mapping "${input.subjectMappingId}" is mapped to service "${subject.service_id ?? 'null'}", not "${input.serviceId}".`
    );
  }
  assertBindingAuthoritySubjectCompatibility(
    input.quantityAuthority,
    subject.subject_family
  );
  if (
    subject.unit_of_measure !== null &&
    subject.unit_of_measure.trim().length > 0 &&
    subject.unit_of_measure !== input.unitOfMeasure
  ) {
    throw new MarketplaceContractBindingError(
      'unit_mismatch',
      `Subject mapping "${input.subjectMappingId}" unit "${subject.unit_of_measure}" does not match binding unitOfMeasure "${input.unitOfMeasure}".`
    );
  }
  return subject;
}

async function assertMappedOfferMatchesProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  supplierOfferId: string,
  serviceId: string
): Promise<MarketplaceSupplierOfferRow> {
  const offer = await getSupplierOffer(conn, tenant, supplierOfferId);
  if (!offer) {
    throw new MarketplaceContractBindingError(
      'invalid_offer',
      `Supplier offer "${supplierOfferId}" was not found in tenant.`
    );
  }
  if (offer.mapping_status !== 'mapped' || offer.service_id !== serviceId) {
    throw new MarketplaceContractBindingError(
      'invalid_offer',
      `Supplier offer "${supplierOfferId}" must be mapped to product "${serviceId}" (got mapping_status="${offer.mapping_status}", service_id="${offer.service_id ?? 'null'}").`
    );
  }
  return offer;
}

async function lockActiveBindingsInScope(
  trx: Knex.Transaction,
  tenant: string,
  scope: {
    clientContractId: string;
    contractLineId: string;
    serviceId: string;
    configId: string | null;
    measure: string;
  },
  excludeBindingId?: string
): Promise<MarketplaceContractItemBindingRow[]> {
  const query = marketplaceContractBindingTables(trx, tenant)
    .bindings()
    .where({
      client_contract_id: scope.clientContractId,
      contract_line_id: scope.contractLineId,
      service_id: scope.serviceId,
      measure: scope.measure,
      status: 'active',
    });

  // Line+service-wide (`config_id IS NULL`) conflicts with every active binding
  // for this item+measure; a config-specific binding conflicts with both the same
  // `config_id` and any line+service-wide `config_id IS NULL` binding, while
  // distinct non-null `config_id`s remain independent.
  if (scope.configId !== null) {
    query.andWhere((qb) => {
      qb.whereNull('config_id').orWhere({ config_id: scope.configId });
    });
  }
  if (excludeBindingId) {
    query.whereNot({ binding_id: excludeBindingId });
  }

  return query.orderBy('effective_start', 'asc').forUpdate();
}

function assertNoActiveOverlap(
  existingActive: readonly MarketplaceContractItemBindingRow[],
  candidateStartMs: number,
  candidateEndMs: number | null,
  scopeDescription: string
): void {
  for (const row of existingActive) {
    const existingInterval = assertContractBindingInterval(
      row.effective_start,
      row.effective_end,
      'existing.effective_start',
      'existing.effective_end'
    );
    if (
      bindingIntervalsOverlap(
        candidateStartMs,
        candidateEndMs,
        existingInterval.startMs,
        existingInterval.endMs
      )
    ) {
      throw new MarketplaceContractBindingError(
        'overlapping_authority',
        `Active binding "${row.binding_id}" [${existingInterval.startIso}, ${existingInterval.endIso ?? 'open'}) overlaps requested interval on ${scopeDescription}. Only one authoritative active binding per item and measure is allowed at a time.`
      );
    }
  }
}

// ── F020: Effective-Dated Binding CRUD ───────────────────────────────────────

export interface CreateContractItemBindingInput {
  bindingId?: string;
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  subjectMappingId?: string | null;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  quantityAuthority: MarketplaceQuantityAuthority;
  measure: string;
  unitOfMeasure: string;
  staleAfterMs?: number | null;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  status?: MarketplaceContractBindingStatus;
  boundBy?: string | null;
  bindingNote?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Create an effective-dated client contract-item quantity-authority binding.
 * Enforces strict tenant/contract/product/subject/offer validation and serializes
 * concurrent writes per `(clientContractId, contractLineId, serviceId, configId, measure)`
 * via advisory lock + `FOR UPDATE` to prevent overlapping active authorities while
 * permitting contiguous handoffs `[t0, T)` and `[T, t2)`.
 */
export async function createContractItemBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreateContractItemBindingInput
): Promise<MarketplaceContractItemBindingRow> {
  const clientContractId = assertContractBindingNonEmptyString(
    input.clientContractId,
    'clientContractId'
  );
  const contractLineId = assertContractBindingNonEmptyString(
    input.contractLineId,
    'contractLineId'
  );
  const serviceId = assertContractBindingNonEmptyString(input.serviceId, 'serviceId');
  const configId =
    input.configId != null
      ? assertContractBindingNonEmptyString(input.configId, 'configId')
      : null;
  const subjectMappingId =
    input.subjectMappingId != null
      ? assertContractBindingNonEmptyString(input.subjectMappingId, 'subjectMappingId')
      : null;
  const supplierOfferId =
    input.supplierOfferId != null
      ? assertContractBindingNonEmptyString(input.supplierOfferId, 'supplierOfferId')
      : null;
  const costAuthorityPolicy =
    input.costAuthorityPolicy != null
      ? assertContractBindingCostAuthority(input.costAuthorityPolicy)
      : null;
  const quantityAuthority = assertQuantityAuthority(input.quantityAuthority);
  const measure = assertContractBindingNonEmptyString(input.measure, 'measure');
  const unitOfMeasure = assertContractBindingNonEmptyString(
    input.unitOfMeasure,
    'unitOfMeasure'
  );
  const staleAfterMs = assertStaleAfterMs(input.staleAfterMs);
  const interval = assertContractBindingInterval(
    input.effectiveStart,
    input.effectiveEnd ?? null,
    'effectiveStart',
    'effectiveEnd'
  );
  const status = assertContractBindingStatus(input.status ?? 'active');

  if (
    (quantityAuthority === 'procured' || quantityAuthority === 'assigned') &&
    subjectMappingId === null
  ) {
    throw new MarketplaceContractBindingError(
      'invalid_subject_mapping',
      `subjectMappingId is required when quantityAuthority is "${quantityAuthority}".`
    );
  }

  return runInTransaction(conn, async (trx) => {
    await assertCanonicalProduct(trx, tenant, serviceId);
    await assertContractItemScope(trx, tenant, {
      clientContractId,
      contractLineId,
      serviceId,
      configId,
    });

    if (subjectMappingId !== null) {
      await assertMappedSubjectMatchesBinding(trx, tenant, {
        subjectMappingId,
        serviceId,
        quantityAuthority,
        unitOfMeasure,
      });
    }
    if (supplierOfferId !== null) {
      await assertMappedOfferMatchesProduct(trx, tenant, supplierOfferId, serviceId);
    }

    const scope = {
      clientContractId,
      contractLineId,
      serviceId,
      configId,
      measure,
    };

    await acquireContractBindingScopeLock(trx, tenant, scope);

    if (status === 'active') {
      const existingActive = await lockActiveBindingsInScope(trx, tenant, scope);
      assertNoActiveOverlap(
        existingActive,
        interval.startMs,
        interval.endMs,
        `clientContract="${clientContractId}", line="${contractLineId}", service="${serviceId}", measure="${measure}"`
      );
    }

    const nowIso = new Date().toISOString();
    try {
      const [inserted] = await marketplaceContractBindingTables(trx, tenant)
        .bindings()
        .insert({
          tenant,
          ...(input.bindingId ? { binding_id: input.bindingId } : {}),
          client_contract_id: clientContractId,
          contract_line_id: contractLineId,
          service_id: serviceId,
          config_id: configId,
          subject_mapping_id: subjectMappingId,
          supplier_offer_id: supplierOfferId,
          cost_authority_policy: costAuthorityPolicy,
          quantity_authority: quantityAuthority,
          measure,
          unit_of_measure: unitOfMeasure,
          stale_after_ms: staleAfterMs,
          effective_start: interval.startIso,
          effective_end: interval.endIso,
          status,
          bound_by: input.boundBy?.trim() || null,
          binding_note: input.bindingNote?.trim() || null,
          metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<
            string,
            unknown
          >,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .returning('*');
      return inserted;
    } catch (error) {
      mapPgConstraintError(error);
    }
  });
}

export interface CloseContractItemBindingInput {
  bindingId: string;
  effectiveEnd: Date | string;
}

/**
 * Set or tighten `effective_end` on an existing binding (e.g. closing an active
 * binding at a handoff boundary `T` so a replacement binding can start at `[T, null)`).
 */
export async function closeContractItemBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CloseContractItemBindingInput
): Promise<MarketplaceContractItemBindingRow> {
  const bindingId = assertContractBindingNonEmptyString(input.bindingId, 'bindingId');
  const endParsed = parseContractBindingTimestampMs(input.effectiveEnd, 'effectiveEnd');

  return runInTransaction(conn, async (trx) => {
    const located = await marketplaceContractBindingTables(trx, tenant)
      .bindings()
      .where({ binding_id: bindingId })
      .first();

    if (!located) {
      throw new MarketplaceContractBindingError(
        'binding_not_found',
        `Contract-item binding "${bindingId}" was not found in tenant.`
      );
    }

    const scope = {
      clientContractId: located.client_contract_id,
      contractLineId: located.contract_line_id,
      serviceId: located.service_id,
      configId: located.config_id,
      measure: located.measure,
    };
    await acquireContractBindingScopeLock(trx, tenant, scope);

    const existing = await marketplaceContractBindingTables(trx, tenant)
      .bindings()
      .where({ binding_id: bindingId })
      .forUpdate()
      .first();

    if (!existing) {
      throw new MarketplaceContractBindingError(
        'binding_not_found',
        `Contract-item binding "${bindingId}" was not found in tenant.`
      );
    }

    const validated = assertContractBindingInterval(
      existing.effective_start,
      endParsed.iso,
      'effective_start',
      'effectiveEnd'
    );

    if (existing.status === 'active') {
      const others = await lockActiveBindingsInScope(trx, tenant, scope, bindingId);
      assertNoActiveOverlap(
        others,
        validated.startMs,
        validated.endMs,
        `clientContract="${existing.client_contract_id}", line="${existing.contract_line_id}", service="${existing.service_id}", measure="${existing.measure}"`
      );
    }

    const [updated] = await marketplaceContractBindingTables(trx, tenant)
      .bindings()
      .where({ binding_id: bindingId })
      .update({
        effective_end: validated.endIso,
        updated_at: new Date().toISOString(),
      })
      .returning('*');
    return updated;
  });
}

export interface UpdateContractItemBindingStatusInput {
  bindingId: string;
  status: MarketplaceContractBindingStatus;
}

/**
 * Transition a contract-item binding's status (`active` | `inactive` | `archived`).
 * Reactivating to `active` re-validates non-overlap under the scope lock.
 */
export async function updateContractItemBindingStatus(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: UpdateContractItemBindingStatusInput
): Promise<MarketplaceContractItemBindingRow> {
  const bindingId = assertContractBindingNonEmptyString(input.bindingId, 'bindingId');
  const nextStatus = assertContractBindingStatus(input.status);

  return runInTransaction(conn, async (trx) => {
    const located = await marketplaceContractBindingTables(trx, tenant)
      .bindings()
      .where({ binding_id: bindingId })
      .first();

    if (!located) {
      throw new MarketplaceContractBindingError(
        'binding_not_found',
        `Contract-item binding "${bindingId}" was not found in tenant.`
      );
    }

    const scope = {
      clientContractId: located.client_contract_id,
      contractLineId: located.contract_line_id,
      serviceId: located.service_id,
      configId: located.config_id,
      measure: located.measure,
    };
    await acquireContractBindingScopeLock(trx, tenant, scope);

    const existing = await marketplaceContractBindingTables(trx, tenant)
      .bindings()
      .where({ binding_id: bindingId })
      .forUpdate()
      .first();

    if (!existing) {
      throw new MarketplaceContractBindingError(
        'binding_not_found',
        `Contract-item binding "${bindingId}" was not found in tenant.`
      );
    }

    if (nextStatus === 'active' && existing.status !== 'active') {
      const others = await lockActiveBindingsInScope(trx, tenant, scope, bindingId);
      const existingInterval = assertContractBindingInterval(
        existing.effective_start,
        existing.effective_end,
        'effective_start',
        'effective_end'
      );
      assertNoActiveOverlap(
        others,
        existingInterval.startMs,
        existingInterval.endMs,
        `clientContract="${existing.client_contract_id}", line="${existing.contract_line_id}", service="${existing.service_id}", measure="${existing.measure}"`
      );
    }

    try {
      const [updated] = await marketplaceContractBindingTables(trx, tenant)
        .bindings()
        .where({ binding_id: bindingId })
        .update({
          status: nextStatus,
          updated_at: new Date().toISOString(),
        })
        .returning('*');
      return updated;
    } catch (error) {
      mapPgConstraintError(error);
    }
  });
}

// ── Read & Resolution Helpers ────────────────────────────────────────────────

export async function getContractItemBinding(
  conn: Knex | Knex.Transaction,
  tenant: string,
  bindingId: string
): Promise<MarketplaceContractItemBindingRow | null> {
  const row = await marketplaceContractBindingTables(conn, tenant)
    .bindings()
    .where({ binding_id: bindingId })
    .first();
  return row ?? null;
}

export interface ListContractItemBindingsFilter {
  clientId?: string;
  clientContractId?: string;
  contractLineId?: string;
  serviceId?: string;
  configId?: string | null;
  subjectMappingId?: string;
  supplierOfferId?: string;
  quantityAuthority?: MarketplaceQuantityAuthority;
  measure?: string;
  status?: MarketplaceContractBindingStatus;
  activeAsOf?: Date | string;
  periodStart?: Date | string;
  periodEnd?: Date | string;
}

export async function listContractItemBindings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: ListContractItemBindingsFilter = {}
): Promise<MarketplaceContractItemBindingWithClientRow[]> {
  const scoped = tenantDb(conn, tenant);
  const query = scoped.table<MarketplaceContractItemBindingRow>(
    `${MARKETPLACE_CONTRACT_BINDING_TABLES.bindings} as b`
  );
  scoped.tenantJoin(
    query,
    'client_contracts as cc',
    'b.client_contract_id',
    'cc.client_contract_id'
  );

  if (filter.clientId) query.andWhere('cc.client_id', filter.clientId);
  if (filter.clientContractId) {
    query.andWhere('b.client_contract_id', filter.clientContractId);
  }
  if (filter.contractLineId) query.andWhere('b.contract_line_id', filter.contractLineId);
  if (filter.serviceId) query.andWhere('b.service_id', filter.serviceId);
  if (filter.configId !== undefined) {
    if (filter.configId === null) {
      query.whereNull('b.config_id');
    } else {
      query.andWhere('b.config_id', filter.configId);
    }
  }
  if (filter.subjectMappingId) {
    query.andWhere('b.subject_mapping_id', filter.subjectMappingId);
  }
  if (filter.supplierOfferId) {
    query.andWhere('b.supplier_offer_id', filter.supplierOfferId);
  }
  if (filter.quantityAuthority) {
    query.andWhere('b.quantity_authority', assertQuantityAuthority(filter.quantityAuthority));
  }
  if (filter.measure) {
    query.andWhere('b.measure', assertContractBindingNonEmptyString(filter.measure, 'measure'));
  }
  if (filter.status) {
    query.andWhere('b.status', assertContractBindingStatus(filter.status));
  }

  if (filter.activeAsOf != null) {
    const asOf = parseContractBindingTimestampMs(filter.activeAsOf, 'activeAsOf');
    query
      .andWhere('b.status', 'active')
      .andWhere('b.effective_start', '<=', asOf.iso)
      .andWhere((qb) =>
        qb.whereNull('b.effective_end').orWhere('b.effective_end', '>', asOf.iso)
      );
  } else if (filter.periodStart != null || filter.periodEnd != null) {
    if (filter.periodStart == null || filter.periodEnd == null) {
      throw new MarketplaceContractBindingError(
        'invalid_interval',
        'Both periodStart and periodEnd must be provided when filtering bindings by period.'
      );
    }
    const period = assertContractBindingInterval(
      filter.periodStart,
      filter.periodEnd,
      'periodStart',
      'periodEnd'
    );
    query
      .andWhere('b.effective_start', '<', period.endIso!)
      .andWhere((qb) =>
        qb.whereNull('b.effective_end').orWhere('b.effective_end', '>', period.startIso)
      );
  }

  const rows = await query
    .select('b.*', 'cc.client_id', 'cc.contract_id')
    .orderBy([
      { column: 'b.effective_start', order: 'asc' },
      { column: 'b.binding_id', order: 'asc' },
    ]);
  return (Array.isArray(rows) ? rows : []) as MarketplaceContractItemBindingWithClientRow[];
}

export type ResolveEffectiveContractItemBindingsInput = {
  clientId?: string;
  clientContractId?: string;
  contractLineId?: string;
  serviceId?: string;
  configId?: string | null;
  measure?: string;
} & (
  | { asOf: Date | string }
  | { periodStart: Date | string; periodEnd: Date | string }
);

/**
 * Resolve active contract-item bindings effective at `asOf` or intersecting
 * `[periodStart, periodEnd)`, with defensive detection of overlapping active
 * bindings sharing the same contract item and measure.
 */
export async function resolveEffectiveContractItemBindings(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ResolveEffectiveContractItemBindingsInput
): Promise<ResolvedEffectiveBindingsResult<MarketplaceContractItemBindingWithClientRow>> {
  const rows = await listContractItemBindings(conn, tenant, {
    clientId: input.clientId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    serviceId: input.serviceId,
    configId: input.configId,
    measure: input.measure,
    status: 'active',
    ...('asOf' in input
      ? { activeAsOf: input.asOf }
      : { periodStart: input.periodStart, periodEnd: input.periodEnd }),
  });

  return resolveEffectiveContractItemBindingsPure(
    rows,
    'asOf' in input
      ? { asOf: input.asOf }
      : { periodStart: input.periodStart, periodEnd: input.periodEnd }
  );
}
