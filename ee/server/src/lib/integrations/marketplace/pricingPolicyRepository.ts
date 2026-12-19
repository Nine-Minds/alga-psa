/**
 * Tenant-scoped persistence repository and end-to-end evaluation services for
 * marketplace pricing policies, immutable versions, scoped assignments, and
 * idempotent pricing decisions
 * (plan pl-1c2265e9, slice S6, features F015, F016, F018).
 *
 * Dark slice: every query flows through `tenantDb(conn, tenant)`. Existing
 * `service_catalog`, `service_prices`, `catalog_price_books`, `client_contracts`,
 * `contract_lines`, and `contract_line_unit_pricing_revisions` rows are NEVER mutated.
 *
 * Placement: EE (`ee/server/src`) — paid Pro/Enterprise capability.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  assertHalfOpenInterval,
  MarketplaceMappingError,
  parseIsoTimestampMs,
  stripCitusShardSuffix,
  type MarketplaceCostEntryKind,
  type MarketplaceCostFinality,
  type MarketplaceCostSourceKind,
} from './catalogMappingContracts';
import {
  getSupplierOffer,
  listSupplierOffersForProduct,
  resolveEffectiveOfferCost,
  type MarketplaceOfferCostRow,
  type MarketplaceSupplierOfferRow,
} from './catalogMappingRepository';
import {
  assertPricingAssignmentStatus,
  assertPricingCostAuthority,
  assertPricingCurrencyCode,
  assertPricingMode,
  assertPricingNonEmptyString,
  assertPricingOverrideMode,
  assertPricingPolicyStatus,
  assertRepricingTiming,
  computePricingDecisionFingerprint,
  computeSellPricePure,
  MarketplacePricingError,
  normalizeCalendarDate,
  resolveEffectivePolicyVersionPure,
  resolvePricingPrecedencePure,
  resolveRepricingEffectiveDatePure,
  validateFixedUnitPrice,
  validateRateDecimalForMode,
  type ComputedSellPrice,
  type MarketplacePricingAssignmentScopeKind,
  type MarketplacePricingAssignmentStatus,
  type MarketplacePricingMode,
  type MarketplacePricingOverrideMode,
  type MarketplacePricingPolicyStatus,
  type MarketplacePricingPrecedenceSource,
  type MarketplaceRepricingTiming,
  type PricingAssignmentCandidate,
  type PricingPolicyVersionCandidate,
  type QuantityPolicyContext,
  type RepricingScheduleContext,
  type ResolvedRepricingTiming,
} from './pricingPolicyContracts';

export const MARKETPLACE_PRICING_TABLES = {
  policies: 'marketplace_pricing_policies',
  policyVersions: 'marketplace_pricing_policy_versions',
  assignments: 'marketplace_pricing_policy_assignments',
  decisions: 'marketplace_pricing_decisions',
} as const;

export interface MarketplacePricingPolicyRow {
  tenant: string;
  policy_id: string;
  policy_key: string;
  policy_name: string;
  description: string | null;
  status: MarketplacePricingPolicyStatus;
  created_by: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingPolicyVersionRow extends PricingPolicyVersionCandidate {
  tenant: string;
  created_by: string | null;
  created_at: Date | string;
  metadata: Record<string, unknown>;
}

export interface MarketplacePricingPolicyAssignmentRow extends PricingAssignmentCandidate {
  tenant: string;
  assigned_by: string | null;
  assignment_note: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface MarketplacePricingDecisionRow {
  tenant: string;
  decision_id: string;
  decision_fingerprint: string;
  scope_kind: MarketplacePricingAssignmentScopeKind;
  service_id: string;
  client_contract_id: string | null;
  contract_line_id: string | null;
  config_id: string | null;
  assignment_id: string | null;
  policy_id: string | null;
  policy_version_id: string | null;
  policy_version_number: number | null;
  precedence_source: MarketplacePricingPrecedenceSource;
  pricing_mode: MarketplacePricingMode;
  rate_decimal: string | null;
  repricing_timing: MarketplaceRepricingTiming;
  resolved_effective_date: Date | string;
  evaluation_as_of: Date | string;
  supplier_offer_id: string | null;
  cost_entry_id: string | null;
  cost_source_kind: MarketplaceCostSourceKind | null;
  cost_finality: MarketplaceCostFinality | null;
  cost_evidence_ref: string | null;
  cost_content_fingerprint: string | null;
  cost_effective_start: Date | string | null;
  cost_observed_at: Date | string | null;
  unit_cost: string | null;
  unit_of_measure: string | null;
  currency_code: string;
  computed_unit_price: string;
  sell_unit_rate_minor_units: string | number;
  currency_fraction_digits: number;
  decision_payload: Record<string, unknown>;
  created_at: Date | string;
}

export interface MarketplacePricingTableAccessors {
  policies: () => Knex.QueryBuilder<
    MarketplacePricingPolicyRow,
    MarketplacePricingPolicyRow[]
  >;
  policyVersions: () => Knex.QueryBuilder<
    MarketplacePricingPolicyVersionRow,
    MarketplacePricingPolicyVersionRow[]
  >;
  assignments: () => Knex.QueryBuilder<
    MarketplacePricingPolicyAssignmentRow,
    MarketplacePricingPolicyAssignmentRow[]
  >;
  decisions: () => Knex.QueryBuilder<
    MarketplacePricingDecisionRow,
    MarketplacePricingDecisionRow[]
  >;
}

export function marketplacePricingTables(
  conn: Knex | Knex.Transaction,
  tenant: string
): MarketplacePricingTableAccessors {
  const scoped = tenantDb(conn, tenant);
  return {
    policies: () =>
      scoped.table<MarketplacePricingPolicyRow>(MARKETPLACE_PRICING_TABLES.policies),
    policyVersions: () =>
      scoped.table<MarketplacePricingPolicyVersionRow>(
        MARKETPLACE_PRICING_TABLES.policyVersions
      ),
    assignments: () =>
      scoped.table<MarketplacePricingPolicyAssignmentRow>(
        MARKETPLACE_PRICING_TABLES.assignments
      ),
    decisions: () =>
      scoped.table<MarketplacePricingDecisionRow>(MARKETPLACE_PRICING_TABLES.decisions),
  };
}

// ── Internal Validation Helpers ──────────────────────────────────────────────

function assertPricingInterval(
  start: Date | string,
  end: Date | string | null | undefined,
  startField = 'effectiveStart',
  endField = 'effectiveEnd'
): { startIso: string; endIso: string | null; startMs: number; endMs: number | null } {
  try {
    return assertHalfOpenInterval(start, end, startField, endField);
  } catch (error) {
    if (error instanceof MarketplaceMappingError) {
      throw new MarketplacePricingError('invalid_interval', error.message);
    }
    throw error;
  }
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
    throw new MarketplacePricingError(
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
    configId?: string | null;
  }
): Promise<{
  clientContract: {
    client_contract_id: string;
    contract_id: string;
    client_id: string;
    end_date: Date | string | null;
    renewal_cycle_end: Date | string | null;
  };
  contractLine: {
    contract_line_id: string;
    contract_id: string | null;
    billing_frequency: string;
  };
}> {
  const scoped = tenantDb(conn, tenant);
  const clientContract = await scoped
    .table('client_contracts')
    .where({ client_contract_id: input.clientContractId })
    .select('client_contract_id', 'contract_id', 'client_id', 'end_date', 'renewal_cycle_end')
    .first();
  if (!clientContract) {
    throw new MarketplacePricingError(
      'invalid_contract_item',
      `Client contract "${input.clientContractId}" was not found in tenant.`
    );
  }

  const contractLine = await scoped
    .table('contract_lines')
    .where({ contract_line_id: input.contractLineId })
    .select('contract_line_id', 'contract_id', 'billing_frequency')
    .first();
  if (!contractLine) {
    throw new MarketplacePricingError(
      'invalid_contract_item',
      `Contract line "${input.contractLineId}" was not found in tenant.`
    );
  }
  if (
    contractLine.contract_id !== null &&
    contractLine.contract_id !== clientContract.contract_id
  ) {
    throw new MarketplacePricingError(
      'invalid_contract_item',
      `Contract line "${input.contractLineId}" belongs to contract "${contractLine.contract_id}", not client contract "${input.clientContractId}" (contract "${clientContract.contract_id}").`
    );
  }

  if (input.configId) {
    const config = await scoped
      .table('contract_line_service_configuration')
      .where({ config_id: input.configId })
      .select('config_id', 'contract_line_id', 'service_id')
      .first();
    if (!config) {
      throw new MarketplacePricingError(
        'invalid_contract_item',
        `Contract line service configuration "${input.configId}" was not found in tenant.`
      );
    }
    if (
      config.contract_line_id !== input.contractLineId ||
      config.service_id !== input.serviceId
    ) {
      throw new MarketplacePricingError(
        'invalid_contract_item',
        `Contract line service configuration "${input.configId}" does not match contractLineId "${input.contractLineId}" and serviceId "${input.serviceId}".`
      );
    }
  }

  return { clientContract, contractLine };
}

async function assertOfferMatchesProduct(
  conn: Knex | Knex.Transaction,
  tenant: string,
  supplierOfferId: string,
  serviceId: string
): Promise<MarketplaceSupplierOfferRow> {
  const offer = await getSupplierOffer(conn, tenant, supplierOfferId);
  if (!offer) {
    throw new MarketplacePricingError(
      'invalid_offer',
      `Supplier offer "${supplierOfferId}" was not found in tenant.`
    );
  }
  if (offer.mapping_status !== 'mapped' || offer.service_id !== serviceId) {
    throw new MarketplacePricingError(
      'invalid_offer',
      `Supplier offer "${supplierOfferId}" must be mapped to product "${serviceId}" (got mapping_status="${offer.mapping_status}", service_id="${offer.service_id ?? 'null'}").`
    );
  }
  return offer;
}

async function runInTransaction<T>(
  conn: Knex | Knex.Transaction,
  work: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  if ((conn as { isTransaction?: boolean }).isTransaction) {
    return work(conn as Knex.Transaction);
  }
  return conn.transaction(work);
}

/**
 * Acquire a deterministic transaction-scoped advisory lock keyed on tenant +
 * assignment scope so concurrent active assignment writes with distinct
 * `effective_start` values serialize before overlap evaluation and close+insert.
 */
async function acquirePricingAssignmentScopeLock(
  trx: Knex.Transaction,
  tenant: string,
  scope:
    | { scopeKind: 'product'; serviceId: string }
    | {
        scopeKind: 'contract_item';
        clientContractId: string;
        contractLineId: string;
        serviceId: string;
        configId: string | null;
      }
): Promise<void> {
  const scopeKey =
    scope.scopeKind === 'product'
      ? `marketplace_pricing_assignment:product:${tenant}:${scope.serviceId}`
      : `marketplace_pricing_assignment:contract_item:${tenant}:${scope.clientContractId}:${scope.contractLineId}:${scope.serviceId}:${scope.configId ?? '__no_config__'}`;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [scopeKey]);
}

function intervalsOverlap(
  aStartMs: number,
  aEndMs: number | null,
  bStartMs: number,
  bEndMs: number | null
): boolean {
  const aEnd = aEndMs ?? Number.POSITIVE_INFINITY;
  const bEnd = bEndMs ?? Number.POSITIVE_INFINITY;
  return aStartMs < bEnd && bStartMs < aEnd;
}

// ── F015: Reusable Pricing Policies & Immutable Versions ─────────────────────

export interface CreatePricingPolicyVersionParams {
  policyVersionId?: string;
  pricingMode: MarketplacePricingMode;
  rateDecimal?: string | null;
  fixedUnitPrice?: string | null;
  currencyCode?: string | null;
  unitOfMeasure?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTiming?: MarketplaceRepricingTiming;
  autoApply?: boolean;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  createdBy?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CreatePricingPolicyInput {
  policyId?: string;
  policyKey: string;
  policyName: string;
  description?: string | null;
  status?: MarketplacePricingPolicyStatus;
  createdBy?: string | null;
  metadata?: Record<string, unknown>;
  initialVersion?: CreatePricingPolicyVersionParams;
}

export interface CreatePricingPolicyResult {
  readonly policy: MarketplacePricingPolicyRow;
  readonly initialVersion: MarketplacePricingPolicyVersionRow | null;
}

function validatePolicyVersionParams(params: CreatePricingPolicyVersionParams): {
  pricingMode: MarketplacePricingMode;
  rateDecimal: string | null;
  fixedUnitPrice: string | null;
  fixedUnitRateMinorUnits: number | null;
  currencyCode: string | null;
  unitOfMeasure: string | null;
  costAuthorityPolicy: MarketplaceCostSourceKind | null;
  repricingTiming: MarketplaceRepricingTiming;
  autoApply: boolean;
  effectiveStartIso: string;
  effectiveEndIso: string | null;
} {
  const pricingMode = assertPricingMode(params.pricingMode);
  const repricingTiming = assertRepricingTiming(
    params.repricingTiming ?? 'next_service_period_boundary'
  );
  const interval = assertPricingInterval(
    params.effectiveStart,
    params.effectiveEnd,
    'effectiveStart',
    'effectiveEnd'
  );
  const costAuthorityPolicy =
    params.costAuthorityPolicy != null
      ? assertPricingCostAuthority(params.costAuthorityPolicy)
      : null;
  const unitOfMeasure =
    params.unitOfMeasure != null
      ? assertPricingNonEmptyString(params.unitOfMeasure, 'unitOfMeasure')
      : null;

  const rateDecimal = validateRateDecimalForMode(pricingMode, params.rateDecimal);

  let fixedUnitPrice: string | null = null;
  let fixedUnitRateMinorUnits: number | null = null;
  let currencyCode: string | null =
    params.currencyCode != null
      ? assertPricingCurrencyCode(params.currencyCode, 'currencyCode')
      : null;

  if (pricingMode === 'fixed_rate') {
    if (params.fixedUnitPrice == null) {
      throw new MarketplacePricingError(
        'invalid_fixed_price',
        'fixedUnitPrice is required when pricingMode is "fixed_rate".'
      );
    }
    if (currencyCode == null) {
      throw new MarketplacePricingError(
        'invalid_currency',
        'currencyCode is required when pricingMode is "fixed_rate".'
      );
    }
    const validated = validateFixedUnitPrice(params.fixedUnitPrice, currencyCode);
    fixedUnitPrice = validated.fixedUnitPrice;
    fixedUnitRateMinorUnits = validated.fixedUnitRateMinorUnits;
    currencyCode = validated.currencyCode;
  } else if (params.fixedUnitPrice != null) {
    throw new MarketplacePricingError(
      'invalid_fixed_price',
      `fixedUnitPrice must be null when pricingMode is "${pricingMode}".`
    );
  }

  return {
    pricingMode,
    rateDecimal,
    fixedUnitPrice,
    fixedUnitRateMinorUnits,
    currencyCode,
    unitOfMeasure,
    costAuthorityPolicy,
    repricingTiming,
    autoApply: params.autoApply ?? false,
    effectiveStartIso: interval.startIso,
    effectiveEndIso: interval.endIso,
  };
}

export async function createPricingPolicy(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreatePricingPolicyInput
): Promise<CreatePricingPolicyResult> {
  const policyKey = assertPricingNonEmptyString(input.policyKey, 'policyKey');
  const policyName = assertPricingNonEmptyString(input.policyName, 'policyName');
  const status = assertPricingPolicyStatus(input.status ?? 'active');
  const validatedInitial = input.initialVersion
    ? validatePolicyVersionParams(input.initialVersion)
    : null;

  return runInTransaction(conn, async (trx) => {
    const tables = marketplacePricingTables(trx, tenant);
    const nowIso = new Date().toISOString();

    let policy: MarketplacePricingPolicyRow;
    try {
      const [inserted] = await tables
        .policies()
        .insert({
          tenant,
          ...(input.policyId ? { policy_id: input.policyId } : {}),
          policy_key: policyKey,
          policy_name: policyName,
          description: input.description?.trim() || null,
          status,
          created_by: input.createdBy?.trim() || null,
          metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .returning('*');
      policy = inserted;
    } catch (error) {
      const dbErr = error as { code?: string; constraint?: string };
      if (
        dbErr?.code === '23505' &&
        stripCitusShardSuffix(dbErr.constraint) === 'marketplace_pricing_policies_key_ux'
      ) {
        throw new MarketplacePricingError(
          'duplicate_conflict',
          `A pricing policy with policyKey "${policyKey}" already exists in tenant.`
        );
      }
      throw error;
    }

    let initialVersion: MarketplacePricingPolicyVersionRow | null = null;
    if (validatedInitial && input.initialVersion) {
      const [insertedVersion] = await tables
        .policyVersions()
        .insert({
          tenant,
          ...(input.initialVersion.policyVersionId
            ? { policy_version_id: input.initialVersion.policyVersionId }
            : {}),
          policy_id: policy.policy_id,
          version_number: 1,
          pricing_mode: validatedInitial.pricingMode,
          rate_decimal: validatedInitial.rateDecimal,
          fixed_unit_price: validatedInitial.fixedUnitPrice,
          fixed_unit_rate_minor_units: validatedInitial.fixedUnitRateMinorUnits,
          currency_code: validatedInitial.currencyCode,
          unit_of_measure: validatedInitial.unitOfMeasure,
          cost_authority_policy: validatedInitial.costAuthorityPolicy,
          repricing_timing: validatedInitial.repricingTiming,
          auto_apply: validatedInitial.autoApply,
          effective_start: validatedInitial.effectiveStartIso,
          effective_end: validatedInitial.effectiveEndIso,
          created_by: input.initialVersion.createdBy?.trim() || input.createdBy?.trim() || null,
          created_at: nowIso,
          metadata: JSON.stringify(input.initialVersion.metadata ?? {}) as unknown as Record<
            string,
            unknown
          >,
        })
        .returning('*');
      initialVersion = insertedVersion;
    }

    return { policy, initialVersion };
  });
}

export interface CreatePricingPolicyVersionInput extends CreatePricingPolicyVersionParams {
  policyId: string;
}

/**
 * Append a new immutable policy version (`version_number = max + 1`).
 * Prior versions referenced by historical decisions are never mutated.
 * Locks the parent policy row `FOR UPDATE` inside a transaction to serialize
 * concurrent version appends and maps unique violations to `duplicate_conflict`.
 */
export async function createPricingPolicyVersion(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: CreatePricingPolicyVersionInput
): Promise<MarketplacePricingPolicyVersionRow> {
  const validated = validatePolicyVersionParams(input);

  return runInTransaction(conn, async (trx) => {
    const tables = marketplacePricingTables(trx, tenant);

    const policy = await tables
      .policies()
      .where({ policy_id: input.policyId })
      .forUpdate()
      .first();
    if (!policy) {
      throw new MarketplacePricingError(
        'policy_not_found',
        `Pricing policy "${input.policyId}" was not found in tenant.`
      );
    }
    if (policy.status === 'archived') {
      throw new MarketplacePricingError(
        'policy_archived',
        `Pricing policy "${input.policyId}" is archived; cannot add new versions.`
      );
    }

    const latest = await tables
      .policyVersions()
      .where({ policy_id: input.policyId })
      .orderBy('version_number', 'desc')
      .first();
    const nextVersionNumber = (latest?.version_number ?? 0) + 1;

    const nowIso = new Date().toISOString();
    try {
      const [created] = await tables
        .policyVersions()
        .insert({
          tenant,
          ...(input.policyVersionId ? { policy_version_id: input.policyVersionId } : {}),
          policy_id: input.policyId,
          version_number: nextVersionNumber,
          pricing_mode: validated.pricingMode,
          rate_decimal: validated.rateDecimal,
          fixed_unit_price: validated.fixedUnitPrice,
          fixed_unit_rate_minor_units: validated.fixedUnitRateMinorUnits,
          currency_code: validated.currencyCode,
          unit_of_measure: validated.unitOfMeasure,
          cost_authority_policy: validated.costAuthorityPolicy,
          repricing_timing: validated.repricingTiming,
          auto_apply: validated.autoApply,
          effective_start: validated.effectiveStartIso,
          effective_end: validated.effectiveEndIso,
          created_by: input.createdBy?.trim() || null,
          created_at: nowIso,
          metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
        })
        .returning('*');

      return created;
    } catch (error) {
      const dbErr = error as { code?: string; constraint?: string };
      const constraint = stripCitusShardSuffix(dbErr?.constraint);
      if (
        dbErr?.code === '23505' &&
        (constraint === 'marketplace_pricing_policy_versions_policy_num_ux' ||
          constraint === 'marketplace_pricing_policy_versions_pkey')
      ) {
        throw new MarketplacePricingError(
          'duplicate_conflict',
          constraint === 'marketplace_pricing_policy_versions_pkey'
            ? `A pricing policy version with policyVersionId "${input.policyVersionId}" already exists in tenant.`
            : `Concurrent pricing policy version conflict for policy "${input.policyId}" at version_number ${nextVersionNumber}.`
        );
      }
      throw error;
    }
  });
}

export async function archivePricingPolicy(
  conn: Knex | Knex.Transaction,
  tenant: string,
  policyId: string
): Promise<MarketplacePricingPolicyRow> {
  const [updated] = await marketplacePricingTables(conn, tenant)
    .policies()
    .where({ policy_id: policyId })
    .update({
      status: 'archived',
      updated_at: new Date().toISOString(),
    })
    .returning('*');
  if (!updated) {
    throw new MarketplacePricingError(
      'policy_not_found',
      `Pricing policy "${policyId}" was not found in tenant.`
    );
  }
  return updated;
}

export async function getPricingPolicy(
  conn: Knex | Knex.Transaction,
  tenant: string,
  policyId: string
): Promise<MarketplacePricingPolicyRow | null> {
  const row = await marketplacePricingTables(conn, tenant)
    .policies()
    .where({ policy_id: policyId })
    .first();
  return row ?? null;
}

export async function findPricingPolicyByKey(
  conn: Knex | Knex.Transaction,
  tenant: string,
  policyKey: string
): Promise<MarketplacePricingPolicyRow | null> {
  const row = await marketplacePricingTables(conn, tenant)
    .policies()
    .where({ policy_key: policyKey })
    .first();
  return row ?? null;
}

export async function listPricingPolicies(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: { status?: MarketplacePricingPolicyStatus } = {}
): Promise<MarketplacePricingPolicyRow[]> {
  const query = marketplacePricingTables(conn, tenant).policies();
  if (filter.status) {
    query.andWhere({ status: assertPricingPolicyStatus(filter.status) });
  }
  return query.orderBy('policy_key', 'asc');
}

export async function listPricingPolicyVersions(
  conn: Knex | Knex.Transaction,
  tenant: string,
  policyId: string
): Promise<MarketplacePricingPolicyVersionRow[]> {
  return marketplacePricingTables(conn, tenant)
    .policyVersions()
    .where({ policy_id: policyId })
    .orderBy('version_number', 'asc');
}

export async function getEffectivePolicyVersion(
  conn: Knex | Knex.Transaction,
  tenant: string,
  policyId: string,
  asOf: Date | string = new Date().toISOString()
): Promise<MarketplacePricingPolicyVersionRow | null> {
  const versions = await listPricingPolicyVersions(conn, tenant, policyId);
  return resolveEffectivePolicyVersionPure(versions, asOf);
}

// ── F016: Scoped Product & Client Contract-Item Assignments ──────────────────

export interface AssignProductPricingPolicyInput {
  assignmentId?: string;
  serviceId: string;
  policyId: string;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  status?: MarketplacePricingAssignmentStatus;
  assignedBy?: string | null;
  assignmentNote?: string | null;
  closePriorOpenEnded?: boolean;
  metadata?: Record<string, unknown>;
}

export async function assignProductPricingPolicy(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: AssignProductPricingPolicyInput
): Promise<MarketplacePricingPolicyAssignmentRow> {
  const costAuthorityPolicy =
    input.costAuthorityPolicy != null
      ? assertPricingCostAuthority(input.costAuthorityPolicy)
      : null;
  const repricingTimingOverride =
    input.repricingTimingOverride != null
      ? assertRepricingTiming(input.repricingTimingOverride)
      : null;
  const status = assertPricingAssignmentStatus(input.status ?? 'active');
  const interval = assertPricingInterval(
    input.effectiveStart,
    input.effectiveEnd,
    'effectiveStart',
    'effectiveEnd'
  );

  return runInTransaction(conn, async (trx) => {
    await assertCanonicalProduct(trx, tenant, input.serviceId);
    const policy = await getPricingPolicy(trx, tenant, input.policyId);
    if (!policy) {
      throw new MarketplacePricingError(
        'policy_not_found',
        `Pricing policy "${input.policyId}" was not found in tenant.`
      );
    }
    if (policy.status !== 'active') {
      throw new MarketplacePricingError(
        'policy_archived',
        `Pricing policy "${input.policyId}" is archived and cannot be assigned.`
      );
    }
    if (input.supplierOfferId) {
      await assertOfferMatchesProduct(trx, tenant, input.supplierOfferId, input.serviceId);
    }

    const tables = marketplacePricingTables(trx, tenant);
    const nowIso = new Date().toISOString();
    const toClose: MarketplacePricingPolicyAssignmentRow[] = [];

    if (status === 'active') {
      await acquirePricingAssignmentScopeLock(trx, tenant, {
        scopeKind: 'product',
        serviceId: input.serviceId,
      });

      const existingActive = await tables
        .assignments()
        .where({
          scope_kind: 'product',
          service_id: input.serviceId,
          status: 'active',
        })
        .orderBy('assignment_id', 'asc')
        .forUpdate();
      for (const row of existingActive) {
        const existingStartMs = new Date(row.effective_start).getTime();
        const existingEndMs =
          row.effective_end != null ? new Date(row.effective_end).getTime() : null;
        if (
          (input.closePriorOpenEnded ?? true) &&
          existingStartMs < interval.startMs &&
          existingEndMs === null
        ) {
          toClose.push(row);
          continue;
        }
        if (intervalsOverlap(existingStartMs, existingEndMs, interval.startMs, interval.endMs)) {
          throw new MarketplacePricingError(
            'overlapping_assignment',
            `Product "${input.serviceId}" already has an overlapping active pricing policy assignment (${row.assignment_id}).`
          );
        }
      }
    }

    for (const row of toClose) {
      await tables
        .assignments()
        .where({ assignment_id: row.assignment_id })
        .update({
          effective_end: interval.startIso,
          updated_at: nowIso,
        });
    }

    try {
      const [created] = await tables
        .assignments()
        .insert({
          tenant,
          ...(input.assignmentId ? { assignment_id: input.assignmentId } : {}),
          scope_kind: 'product',
          service_id: input.serviceId,
          client_contract_id: null,
          contract_line_id: null,
          config_id: null,
          pricing_override_mode: 'policy',
          policy_id: input.policyId,
          fixed_unit_price: null,
          fixed_unit_rate_minor_units: null,
          fixed_currency_code: null,
          fixed_unit_of_measure: null,
          supplier_offer_id: input.supplierOfferId ?? null,
          cost_authority_policy: costAuthorityPolicy,
          repricing_timing_override: repricingTimingOverride,
          effective_start: interval.startIso,
          effective_end: interval.endIso,
          status,
          assigned_by: input.assignedBy?.trim() || null,
          assignment_note: input.assignmentNote?.trim() || null,
          metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .returning('*');
      return created;
    } catch (error) {
      const dbErr = error as { code?: string; constraint?: string };
      if (
        dbErr?.code === '23505' &&
        stripCitusShardSuffix(dbErr.constraint) ===
          'marketplace_pricing_assignments_product_active_ux'
      ) {
        throw new MarketplacePricingError(
          'overlapping_assignment',
          `Product "${input.serviceId}" already has an active pricing policy assignment starting at ${interval.startIso}.`
        );
      }
      throw error;
    }
  });
}

export interface AssignContractItemPricingPolicyInput {
  assignmentId?: string;
  clientContractId: string;
  contractLineId: string;
  serviceId: string;
  configId?: string | null;
  pricingOverrideMode?: MarketplacePricingOverrideMode;
  policyId?: string | null;
  fixedUnitPrice?: string | null;
  fixedCurrencyCode?: string | null;
  fixedUnitOfMeasure?: string | null;
  supplierOfferId?: string | null;
  costAuthorityPolicy?: MarketplaceCostSourceKind | null;
  repricingTimingOverride?: MarketplaceRepricingTiming | null;
  effectiveStart: Date | string;
  effectiveEnd?: Date | string | null;
  status?: MarketplacePricingAssignmentStatus;
  assignedBy?: string | null;
  assignmentNote?: string | null;
  closePriorOpenEnded?: boolean;
  metadata?: Record<string, unknown>;
}

export async function assignContractItemPricingPolicy(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: AssignContractItemPricingPolicyInput
): Promise<MarketplacePricingPolicyAssignmentRow> {
  const overrideMode = assertPricingOverrideMode(
    input.pricingOverrideMode ?? (input.fixedUnitPrice != null ? 'fixed_rate' : 'policy')
  );

  let policyId: string | null = null;
  let fixedUnitPrice: string | null = null;
  let fixedUnitRateMinorUnits: number | null = null;
  let fixedCurrencyCode: string | null = null;
  const fixedUnitOfMeasure =
    input.fixedUnitOfMeasure != null
      ? assertPricingNonEmptyString(input.fixedUnitOfMeasure, 'fixedUnitOfMeasure')
      : null;

  if (overrideMode === 'policy') {
    if (!input.policyId) {
      throw new MarketplacePricingError(
        'invalid_input',
        'policyId is required when pricingOverrideMode is "policy".'
      );
    }
    if (input.fixedUnitPrice != null || input.fixedCurrencyCode != null) {
      throw new MarketplacePricingError(
        'invalid_fixed_price',
        'fixedUnitPrice and fixedCurrencyCode must be omitted when pricingOverrideMode is "policy".'
      );
    }
    policyId = input.policyId;
  } else {
    if (input.policyId != null) {
      throw new MarketplacePricingError(
        'invalid_input',
        'policyId must be omitted when pricingOverrideMode is "fixed_rate".'
      );
    }
    if (input.fixedUnitPrice == null) {
      throw new MarketplacePricingError(
        'invalid_fixed_price',
        'fixedUnitPrice is required when pricingOverrideMode is "fixed_rate".'
      );
    }
    if (input.fixedCurrencyCode == null) {
      throw new MarketplacePricingError(
        'invalid_currency',
        'fixedCurrencyCode is required when pricingOverrideMode is "fixed_rate".'
      );
    }
    const validatedFixed = validateFixedUnitPrice(
      input.fixedUnitPrice,
      input.fixedCurrencyCode
    );
    fixedUnitPrice = validatedFixed.fixedUnitPrice;
    fixedUnitRateMinorUnits = validatedFixed.fixedUnitRateMinorUnits;
    fixedCurrencyCode = validatedFixed.currencyCode;
  }

  const costAuthorityPolicy =
    input.costAuthorityPolicy != null
      ? assertPricingCostAuthority(input.costAuthorityPolicy)
      : null;
  const repricingTimingOverride =
    input.repricingTimingOverride != null
      ? assertRepricingTiming(input.repricingTimingOverride)
      : null;
  const status = assertPricingAssignmentStatus(input.status ?? 'active');
  const interval = assertPricingInterval(
    input.effectiveStart,
    input.effectiveEnd,
    'effectiveStart',
    'effectiveEnd'
  );

  return runInTransaction(conn, async (trx) => {
    await assertCanonicalProduct(trx, tenant, input.serviceId);
    await assertContractItemScope(trx, tenant, {
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: input.configId ?? null,
    });

    if (policyId !== null) {
      const policy = await getPricingPolicy(trx, tenant, policyId);
      if (!policy) {
        throw new MarketplacePricingError(
          'policy_not_found',
          `Pricing policy "${policyId}" was not found in tenant.`
        );
      }
      if (policy.status !== 'active') {
        throw new MarketplacePricingError(
          'policy_archived',
          `Pricing policy "${policyId}" is archived and cannot be assigned.`
        );
      }
    }

    if (input.supplierOfferId) {
      await assertOfferMatchesProduct(trx, tenant, input.supplierOfferId, input.serviceId);
    }

    const tables = marketplacePricingTables(trx, tenant);
    const nowIso = new Date().toISOString();
    const toClose: MarketplacePricingPolicyAssignmentRow[] = [];

    if (status === 'active') {
      await acquirePricingAssignmentScopeLock(trx, tenant, {
        scopeKind: 'contract_item',
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: input.configId ?? null,
      });

      const query = tables
        .assignments()
        .where({
          scope_kind: 'contract_item',
          client_contract_id: input.clientContractId,
          contract_line_id: input.contractLineId,
          service_id: input.serviceId,
          status: 'active',
        })
        .orderBy('assignment_id', 'asc')
        .forUpdate();
      if (input.configId) {
        query.andWhere({ config_id: input.configId });
      } else {
        query.whereNull('config_id');
      }
      const existingActive = await query;
      for (const row of existingActive) {
        const existingStartMs = new Date(row.effective_start).getTime();
        const existingEndMs =
          row.effective_end != null ? new Date(row.effective_end).getTime() : null;
        if (
          (input.closePriorOpenEnded ?? true) &&
          existingStartMs < interval.startMs &&
          existingEndMs === null
        ) {
          toClose.push(row);
          continue;
        }
        if (intervalsOverlap(existingStartMs, existingEndMs, interval.startMs, interval.endMs)) {
          throw new MarketplacePricingError(
            'overlapping_assignment',
            `Contract item (clientContract=${input.clientContractId}, line=${input.contractLineId}, service=${input.serviceId}) already has an overlapping active pricing assignment (${row.assignment_id}).`
          );
        }
      }
    }

    for (const row of toClose) {
      await tables
        .assignments()
        .where({ assignment_id: row.assignment_id })
        .update({
          effective_end: interval.startIso,
          updated_at: nowIso,
        });
    }

    try {
      const [created] = await tables
        .assignments()
        .insert({
          tenant,
          ...(input.assignmentId ? { assignment_id: input.assignmentId } : {}),
          scope_kind: 'contract_item',
          service_id: input.serviceId,
          client_contract_id: input.clientContractId,
          contract_line_id: input.contractLineId,
          config_id: input.configId ?? null,
          pricing_override_mode: overrideMode,
          policy_id: policyId,
          fixed_unit_price: fixedUnitPrice,
          fixed_unit_rate_minor_units: fixedUnitRateMinorUnits,
          fixed_currency_code: fixedCurrencyCode,
          fixed_unit_of_measure: fixedUnitOfMeasure,
          supplier_offer_id: input.supplierOfferId ?? null,
          cost_authority_policy: costAuthorityPolicy,
          repricing_timing_override: repricingTimingOverride,
          effective_start: interval.startIso,
          effective_end: interval.endIso,
          status,
          assigned_by: input.assignedBy?.trim() || null,
          assignment_note: input.assignmentNote?.trim() || null,
          metadata: JSON.stringify(input.metadata ?? {}) as unknown as Record<string, unknown>,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .returning('*');
      return created;
    } catch (error) {
      const dbErr = error as { code?: string; constraint?: string };
      const constraint = stripCitusShardSuffix(dbErr?.constraint);
      if (
        dbErr?.code === '23505' &&
        (constraint === 'marketplace_pricing_assignments_contract_item_no_cfg_ux' ||
          constraint === 'marketplace_pricing_assignments_contract_item_cfg_ux')
      ) {
        throw new MarketplacePricingError(
          'overlapping_assignment',
          `Contract item already has an active pricing assignment starting at ${interval.startIso}.`
        );
      }
      throw error;
    }
  });
}

export async function listPricingPolicyAssignments(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    configId?: string;
    policyId?: string;
    status?: MarketplacePricingAssignmentStatus;
  } = {}
): Promise<MarketplacePricingPolicyAssignmentRow[]> {
  const query = marketplacePricingTables(conn, tenant).assignments();
  if (filter.scopeKind) query.andWhere({ scope_kind: filter.scopeKind });
  if (filter.serviceId) query.andWhere({ service_id: filter.serviceId });
  if (filter.clientContractId) query.andWhere({ client_contract_id: filter.clientContractId });
  if (filter.contractLineId) query.andWhere({ contract_line_id: filter.contractLineId });
  if (filter.configId) query.andWhere({ config_id: filter.configId });
  if (filter.policyId) query.andWhere({ policy_id: filter.policyId });
  if (filter.status) query.andWhere({ status: assertPricingAssignmentStatus(filter.status) });
  return query.orderBy([
    { column: 'scope_kind', order: 'asc' },
    { column: 'effective_start', order: 'asc' },
  ]);
}

export async function deactivatePricingPolicyAssignment(
  conn: Knex | Knex.Transaction,
  tenant: string,
  assignmentId: string,
  nextStatus: 'inactive' | 'archived' = 'inactive'
): Promise<MarketplacePricingPolicyAssignmentRow> {
  const [updated] = await marketplacePricingTables(conn, tenant)
    .assignments()
    .where({ assignment_id: assignmentId })
    .update({
      status: nextStatus,
      updated_at: new Date().toISOString(),
    })
    .returning('*');
  if (!updated) {
    throw new MarketplacePricingError(
      'assignment_not_found',
      `Pricing policy assignment "${assignmentId}" was not found in tenant.`
    );
  }
  return updated;
}

export interface ResolveEffectivePricingAssignmentInput {
  scopeKind: MarketplacePricingAssignmentScopeKind;
  serviceId: string;
  clientContractId?: string | null;
  contractLineId?: string | null;
  configId?: string | null;
  asOf?: Date | string;
  /** Accepted to document independence; never alters price precedence. */
  quantityPolicyContext?: QuantityPolicyContext | null;
  /**
   * When true (must run inside an active transaction), acquire assignment scope
   * advisory locks and `FOR SHARE` row locks on candidate active assignments and
   * the governing policy row so concurrent policy-version/archive/assignment
   * mutations serialize cleanly with pricing publication apply.
   */
  lockForApply?: boolean;
}

export interface EffectivePricingAssignmentResult {
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly assignment: MarketplacePricingPolicyAssignmentRow | null;
  readonly inheritedProductAssignment: MarketplacePricingPolicyAssignmentRow | null;
  readonly policy: MarketplacePricingPolicyRow | null;
  readonly policyVersion: MarketplacePricingPolicyVersionRow | null;
}

export async function resolveEffectivePricingAssignment(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: ResolveEffectivePricingAssignmentInput
): Promise<EffectivePricingAssignmentResult> {
  const asOf = input.asOf ?? new Date().toISOString();
  const lockForApply = Boolean(input.lockForApply);
  if (lockForApply) {
    if (!(conn as { isTransaction?: boolean }).isTransaction) {
      throw new MarketplacePricingError(
        'invalid_input',
        'resolveEffectivePricingAssignment with lockForApply=true requires an active database transaction.'
      );
    }
    const trx = conn as Knex.Transaction;
    // Acquire assignment scope locks in a deterministic order (product ->
    // contract_item without config -> contract_item with explicit config) so
    // concurrent `assignProductPricingPolicy` / `assignContractItemPricingPolicy`
    // writes serialize cleanly without deadlocking.
    await acquirePricingAssignmentScopeLock(trx, tenant, {
      scopeKind: 'product',
      serviceId: input.serviceId,
    });
    if (input.scopeKind === 'contract_item' && input.clientContractId && input.contractLineId) {
      await acquirePricingAssignmentScopeLock(trx, tenant, {
        scopeKind: 'contract_item',
        clientContractId: input.clientContractId,
        contractLineId: input.contractLineId,
        serviceId: input.serviceId,
        configId: null,
      });
      if (input.configId) {
        await acquirePricingAssignmentScopeLock(trx, tenant, {
          scopeKind: 'contract_item',
          clientContractId: input.clientContractId,
          contractLineId: input.contractLineId,
          serviceId: input.serviceId,
          configId: input.configId,
        });
      }
    }
  }

  const tables = marketplacePricingTables(conn, tenant);

  const candidatesQuery = tables
    .assignments()
    .where({ service_id: input.serviceId, status: 'active' })
    .andWhere((qb) => {
      qb.where({ scope_kind: 'product' });
      if (input.scopeKind === 'contract_item' && input.clientContractId && input.contractLineId) {
        qb.orWhere((ciQb) => {
          ciQb.where({
            scope_kind: 'contract_item',
            client_contract_id: input.clientContractId,
            contract_line_id: input.contractLineId,
          });
          if (input.configId) {
            ciQb.andWhere((cfgQb) => {
              cfgQb.where({ config_id: input.configId }).orWhereNull('config_id');
            });
          } else {
            ciQb.whereNull('config_id');
          }
        });
      }
    });
  if (lockForApply) {
    // `FOR SHARE` in deterministic `assignment_id` order serializes with
    // `deactivatePricingPolicyAssignment` and `assign*PricingPolicy` updates.
    candidatesQuery.orderBy('assignment_id', 'asc').forShare();
  }
  const candidates = await candidatesQuery;

  const resolution = resolvePricingPrecedencePure({
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: input.configId,
    asOf,
    assignments: candidates,
    quantityPolicyContext: input.quantityPolicyContext,
  });

  if (!resolution.winningAssignment) {
    return {
      precedenceSource: resolution.precedenceSource,
      assignment: null,
      inheritedProductAssignment: resolution.inheritedProductAssignment,
      policy: null,
      policyVersion: null,
    };
  }

  if (resolution.winningAssignment.pricing_override_mode === 'fixed_rate') {
    return {
      precedenceSource: resolution.precedenceSource,
      assignment: resolution.winningAssignment,
      inheritedProductAssignment: resolution.inheritedProductAssignment,
      policy: null,
      policyVersion: null,
    };
  }

  const policyId = resolution.winningAssignment.policy_id!;
  const policy = lockForApply
    ? ((await tables.policies().where({ policy_id: policyId }).forShare().first()) ?? null)
    : await getPricingPolicy(conn, tenant, policyId);
  if (!policy) {
    throw new MarketplacePricingError(
      'policy_not_found',
      `Assigned pricing policy "${policyId}" was not found.`
    );
  }
  if (policy.status === 'archived') {
    throw new MarketplacePricingError(
      'policy_archived',
      `Assigned pricing policy "${policyId}" is archived.`
    );
  }
  const policyVersion = await getEffectivePolicyVersion(conn, tenant, policyId, asOf);
  if (!policyVersion) {
    throw new MarketplacePricingError(
      'policy_version_not_found',
      `Pricing policy "${policyId}" has no effective version covering ${String(asOf)}.`
    );
  }

  return {
    precedenceSource: resolution.precedenceSource,
    assignment: resolution.winningAssignment,
    inheritedProductAssignment: resolution.inheritedProductAssignment,
    policy,
    policyVersion,
  };
}

// ── End-to-End DB Evaluation & Idempotent Decision Persistence (F015/F016/F018)

export interface CatalogFallbackPriceInput {
  readonly unitRateMinorUnits: number;
  readonly currencyCode: string;
  readonly unitOfMeasure?: string | null;
}

export interface EvaluateMarketplacePricingInput {
  scopeKind: MarketplacePricingAssignmentScopeKind;
  serviceId: string;
  clientContractId?: string | null;
  contractLineId?: string | null;
  configId?: string | null;
  asOf?: Date | string;
  /** Explicit cost basis offer ID (required if multiple mapped offers exist and assignment does not select one). */
  supplierOfferId?: string | null;
  /** Optional override for cost source-of-authority policy (`null`/`undefined` inherits assignment/policy/offer). */
  costAuthorityOverride?: MarketplaceCostSourceKind | null;
  /** Defaults to `'unit_cost'`. Pass `'any'` to allow finalized statements with unit_cost. */
  costEntryKind?: MarketplaceCostEntryKind | 'any';
  preferFinalOverEstimated?: boolean;
  /** Optional explicit target currency check (never defaults; mismatch fails fast). */
  targetCurrencyCode?: string | null;
  /** Optional explicit unit compatibility check. */
  expectedUnitOfMeasure?: string | null;
  /** Schedule context for resolving `next_service_period_boundary` or `renewal_only`. */
  schedule: RepricingScheduleContext;
  /** Optional explicit catalog rate when evaluating `catalog_default` / `catalog_price`. */
  catalogFallbackPrice?: CatalogFallbackPriceInput | null;
  /** Accepted to verify independence from pricing; never alters precedence or sell rate. */
  quantityPolicyContext?: QuantityPolicyContext | null;
  /** Persist decision idempotently into `marketplace_pricing_decisions` (default: `true`). */
  persist?: boolean;
  /**
   * When true (requires an active transaction), lock assignment scopes, active
   * candidate assignments, and the governing policy row `FOR SHARE` to serialize
   * with concurrent policy version / archive / assignment edits.
   */
  lockForApply?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ResolvedPricingCostBasis {
  readonly offer: MarketplaceSupplierOfferRow;
  readonly costEntry: MarketplaceOfferCostRow;
  readonly governingSource: MarketplaceCostSourceKind;
  readonly costAuthorityPolicy: MarketplaceCostSourceKind | null;
}

export interface EvaluateMarketplacePricingResult {
  readonly precedenceSource: MarketplacePricingPrecedenceSource;
  readonly pricingMode: MarketplacePricingMode;
  readonly assignment: MarketplacePricingPolicyAssignmentRow | null;
  readonly policy: MarketplacePricingPolicyRow | null;
  readonly policyVersion: MarketplacePricingPolicyVersionRow | null;
  readonly costBasis: ResolvedPricingCostBasis | null;
  readonly computation: ComputedSellPrice | null;
  readonly timing: ResolvedRepricingTiming | null;
  readonly decisionFingerprint: string | null;
  readonly decision: MarketplacePricingDecisionRow | null;
  readonly reusedExisting: boolean;
}

async function resolveSelectedOfferForEvaluation(
  conn: Knex | Knex.Transaction,
  tenant: string,
  params: {
    serviceId: string;
    requestOfferId: string | null;
    assignmentOfferId: string | null;
    inheritedProductOfferId: string | null;
  }
): Promise<MarketplaceSupplierOfferRow> {
  if (
    params.requestOfferId &&
    params.assignmentOfferId &&
    params.requestOfferId !== params.assignmentOfferId
  ) {
    throw new MarketplacePricingError(
      'cost_basis_conflict',
      `Requested supplierOfferId "${params.requestOfferId}" conflicts with assignment's pinned supplierOfferId "${params.assignmentOfferId}".`
    );
  }

  const explicitOfferId =
    params.requestOfferId ?? params.assignmentOfferId ?? params.inheritedProductOfferId;
  if (explicitOfferId) {
    return assertOfferMatchesProduct(conn, tenant, explicitOfferId, params.serviceId);
  }

  const mappedOffers = (
    await listSupplierOffersForProduct(conn, tenant, params.serviceId)
  ).filter((offer) => offer.mapping_status === 'mapped');

  if (mappedOffers.length === 0) {
    throw new MarketplacePricingError(
      'missing_cost',
      `Product "${params.serviceId}" has no mapped supplier offers and no explicit supplierOfferId cost basis.`
    );
  }
  if (mappedOffers.length > 1) {
    throw new MarketplacePricingError(
      'ambiguous_cost_basis',
      `Product "${params.serviceId}" has ${mappedOffers.length} mapped supplier offers (${mappedOffers
        .map((o) => o.supplier_offer_id)
        .join(', ')}); select an explicit supplierOfferId cost basis (costs are never guessed or blended).`
    );
  }
  return mappedOffers[0];
}

async function resolveScheduleWithContractRenewal(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: {
    scopeKind: MarketplacePricingAssignmentScopeKind;
    clientContractId?: string | null;
    repricingTiming: MarketplaceRepricingTiming;
    schedule: RepricingScheduleContext;
  }
): Promise<{
  schedule: RepricingScheduleContext;
  usedContractRenewalFallback: boolean;
}> {
  if (
    input.repricingTiming !== 'renewal_only' ||
    input.schedule.renewalDate != null ||
    (input.schedule.renewalDates && input.schedule.renewalDates.length > 0) ||
    input.scopeKind !== 'contract_item' ||
    !input.clientContractId
  ) {
    return { schedule: input.schedule, usedContractRenewalFallback: false };
  }

  const contractRow = await tenantDb(conn, tenant)
    .table('client_contracts')
    .where({ client_contract_id: input.clientContractId })
    .select('renewal_cycle_end', 'end_date')
    .first();

  const contractRenewal = contractRow?.renewal_cycle_end ?? contractRow?.end_date ?? null;
  if (!contractRenewal) {
    return { schedule: input.schedule, usedContractRenewalFallback: false };
  }

  return {
    schedule: {
      ...input.schedule,
      renewalDate: normalizeCalendarDate(contractRenewal, 'client_contracts.renewalDate'),
    },
    usedContractRenewalFallback: true,
  };
}

async function persistDecisionIdempotently(
  conn: Knex | Knex.Transaction,
  tenant: string,
  rowInput: {
    decisionFingerprint: string;
    scopeKind: MarketplacePricingAssignmentScopeKind;
    serviceId: string;
    clientContractId: string | null;
    contractLineId: string | null;
    configId: string | null;
    assignmentId: string | null;
    policyId: string | null;
    policyVersionId: string | null;
    policyVersionNumber: number | null;
    precedenceSource: MarketplacePricingPrecedenceSource;
    pricingMode: MarketplacePricingMode;
    rateDecimal: string | null;
    repricingTiming: MarketplaceRepricingTiming;
    resolvedEffectiveDate: string;
    evaluationAsOfIso: string;
    costBasis: ResolvedPricingCostBasis | null;
    computation: ComputedSellPrice;
    decisionPayload: Record<string, unknown>;
  }
): Promise<{ decision: MarketplacePricingDecisionRow; reusedExisting: boolean }> {
  const tables = marketplacePricingTables(conn, tenant);
  const existing = await tables
    .decisions()
    .where({ decision_fingerprint: rowInput.decisionFingerprint })
    .first();
  if (existing) {
    return { decision: existing, reusedExisting: true };
  }

  const costEntry = rowInput.costBasis?.costEntry ?? null;
  const nowIso = new Date().toISOString();
  const [inserted] = await tables
    .decisions()
    .insert({
      tenant,
      decision_fingerprint: rowInput.decisionFingerprint,
      scope_kind: rowInput.scopeKind,
      service_id: rowInput.serviceId,
      client_contract_id: rowInput.clientContractId,
      contract_line_id: rowInput.contractLineId,
      config_id: rowInput.configId,
      assignment_id: rowInput.assignmentId,
      policy_id: rowInput.policyId,
      policy_version_id: rowInput.policyVersionId,
      policy_version_number: rowInput.policyVersionNumber,
      precedence_source: rowInput.precedenceSource,
      pricing_mode: rowInput.pricingMode,
      rate_decimal: rowInput.rateDecimal,
      repricing_timing: rowInput.repricingTiming,
      resolved_effective_date: rowInput.resolvedEffectiveDate,
      evaluation_as_of: rowInput.evaluationAsOfIso,
      supplier_offer_id: rowInput.costBasis?.offer.supplier_offer_id ?? null,
      cost_entry_id: costEntry?.cost_entry_id ?? null,
      cost_source_kind: costEntry?.source_kind ?? null,
      cost_finality: costEntry?.finality ?? null,
      cost_evidence_ref: costEntry?.source_evidence_ref ?? null,
      cost_content_fingerprint: costEntry?.content_fingerprint ?? null,
      cost_effective_start: costEntry
        ? parseIsoTimestampMs(costEntry.effective_start, 'cost_effective_start').iso
        : null,
      cost_observed_at: costEntry
        ? parseIsoTimestampMs(costEntry.observed_at, 'cost_observed_at').iso
        : null,
      unit_cost: rowInput.computation.unitCost,
      unit_of_measure: rowInput.computation.unitOfMeasure,
      currency_code: rowInput.computation.currencyCode,
      computed_unit_price: rowInput.computation.computedUnitPrice,
      sell_unit_rate_minor_units: rowInput.computation.sellUnitRateMinorUnits,
      currency_fraction_digits: rowInput.computation.currencyFractionDigits,
      decision_payload: JSON.stringify(rowInput.decisionPayload) as unknown as Record<
        string,
        unknown
      >,
      created_at: nowIso,
    })
    .onConflict(['tenant', 'decision_fingerprint'])
    .ignore()
    .returning('*');

  if (inserted) {
    return { decision: inserted, reusedExisting: false };
  }

  const concurrent = await tables
    .decisions()
    .where({ decision_fingerprint: rowInput.decisionFingerprint })
    .first();
  if (concurrent) {
    return { decision: concurrent, reusedExisting: true };
  }

  throw new MarketplacePricingError(
    'duplicate_conflict',
    `Concurrent pricing decision conflict for fingerprint "${rowInput.decisionFingerprint}".`
  );
}

export interface PersistEvaluatedMarketplacePricingDecisionInput {
  scopeKind: MarketplacePricingAssignmentScopeKind;
  serviceId: string;
  clientContractId?: string | null;
  contractLineId?: string | null;
  configId?: string | null;
  asOf: Date | string;
  evaluation: EvaluateMarketplacePricingResult;
  metadata?: Record<string, unknown>;
}

export interface PersistEvaluatedMarketplacePricingDecisionResult {
  readonly decision: MarketplacePricingDecisionRow;
  readonly reusedExisting: boolean;
}

function buildDecisionPayloadForEvaluation(
  evaluation: EvaluateMarketplacePricingResult,
  metadata?: Record<string, unknown>
): Record<string, unknown> {
  const timing = evaluation.timing!;
  const meta = metadata ?? {};
  if (evaluation.precedenceSource === 'catalog_default') {
    return {
      timingBasis: timing.basis,
      metadata: meta,
    };
  }
  if (evaluation.pricingMode === 'fixed_rate' || evaluation.pricingMode === 'catalog_price') {
    return {
      timingBasis: timing.basis,
      autoApply: evaluation.policyVersion?.auto_apply ?? false,
      metadata: meta,
    };
  }
  return {
    timingBasis: timing.basis,
    floorDate: timing.floorDate,
    costEffectiveDate: timing.costEffectiveDate,
    earliestEligibleDate: timing.earliestEligibleDate,
    autoApply: evaluation.policyVersion?.auto_apply ?? false,
    costAuthorityPolicy: evaluation.costBasis?.costAuthorityPolicy ?? null,
    governingSource: evaluation.costBasis?.governingSource ?? null,
    metadata: meta,
  };
}

/**
 * Persist an already-computed `EvaluateMarketplacePricingResult` idempotently
 * into `marketplace_pricing_decisions` without re-reading or re-evaluating
 * policy, assignment, or cost rows. Guarantees the persisted decision row
 * matches the exact in-memory evaluation snapshot.
 */
export async function persistEvaluatedMarketplacePricingDecision(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: PersistEvaluatedMarketplacePricingDecisionInput
): Promise<PersistEvaluatedMarketplacePricingDecisionResult> {
  const { evaluation } = input;
  if (!evaluation.computation || !evaluation.timing || !evaluation.decisionFingerprint) {
    throw new MarketplacePricingError(
      'invalid_input',
      'Cannot persist a pricing decision without computation, timing, and decisionFingerprint.'
    );
  }
  const asOfIso = parseIsoTimestampMs(input.asOf, 'asOf').iso;
  const targetClientContractId =
    input.scopeKind === 'contract_item' ? (input.clientContractId ?? null) : null;
  const targetContractLineId =
    input.scopeKind === 'contract_item' ? (input.contractLineId ?? null) : null;
  const targetConfigId =
    input.scopeKind === 'contract_item' ? (input.configId ?? null) : null;

  return persistDecisionIdempotently(conn, tenant, {
    decisionFingerprint: evaluation.decisionFingerprint,
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: targetClientContractId,
    contractLineId: targetContractLineId,
    configId: targetConfigId,
    assignmentId: evaluation.assignment?.assignment_id ?? null,
    policyId: evaluation.policy?.policy_id ?? null,
    policyVersionId: evaluation.policyVersion?.policy_version_id ?? null,
    policyVersionNumber: evaluation.policyVersion?.version_number ?? null,
    precedenceSource: evaluation.precedenceSource,
    pricingMode: evaluation.pricingMode,
    rateDecimal: evaluation.computation.rateDecimal,
    repricingTiming: evaluation.timing.repricingTiming,
    resolvedEffectiveDate: evaluation.timing.resolvedEffectiveDate,
    evaluationAsOfIso: asOfIso,
    costBasis: evaluation.costBasis,
    computation: evaluation.computation,
    decisionPayload: buildDecisionPayloadForEvaluation(evaluation, input.metadata),
  });
}

export async function evaluateMarketplacePricing(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: EvaluateMarketplacePricingInput
): Promise<EvaluateMarketplacePricingResult> {
  const asOfIso = parseIsoTimestampMs(input.asOf ?? new Date().toISOString(), 'asOf').iso;
  const shouldPersist = input.persist ?? true;

  await assertCanonicalProduct(conn, tenant, input.serviceId);
  if (input.scopeKind === 'contract_item') {
    if (!input.clientContractId || !input.contractLineId) {
      throw new MarketplacePricingError(
        'invalid_contract_item',
        'clientContractId and contractLineId are required when scopeKind is "contract_item".'
      );
    }
    await assertContractItemScope(conn, tenant, {
      clientContractId: input.clientContractId,
      contractLineId: input.contractLineId,
      serviceId: input.serviceId,
      configId: input.configId ?? null,
    });
  }

  const effective = await resolveEffectivePricingAssignment(conn, tenant, {
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: input.clientContractId,
    contractLineId: input.contractLineId,
    configId: input.configId,
    asOf: asOfIso,
    quantityPolicyContext: input.quantityPolicyContext,
    lockForApply: input.lockForApply,
  });

  const targetClientContractId =
    input.scopeKind === 'contract_item' ? (input.clientContractId ?? null) : null;
  const targetContractLineId =
    input.scopeKind === 'contract_item' ? (input.contractLineId ?? null) : null;
  const targetConfigId =
    input.scopeKind === 'contract_item' ? (input.configId ?? null) : null;

  // 1. Catalogue default (no marketplace policy explicitly bound — dark behavior)
  if (effective.precedenceSource === 'catalog_default') {
    if (!input.catalogFallbackPrice) {
      return {
        precedenceSource: 'catalog_default',
        pricingMode: 'catalog_price',
        assignment: null,
        policy: null,
        policyVersion: null,
        costBasis: null,
        computation: null,
        timing: null,
        decisionFingerprint: null,
        decision: null,
        reusedExisting: false,
      };
    }

    const computation = computeSellPricePure({
      pricingMode: 'catalog_price',
      catalogUnitRateMinorUnits: input.catalogFallbackPrice.unitRateMinorUnits,
      catalogCurrencyCode: input.catalogFallbackPrice.currencyCode,
      targetCurrencyCode: input.targetCurrencyCode,
      expectedUnitOfMeasure:
        input.expectedUnitOfMeasure ?? input.catalogFallbackPrice.unitOfMeasure ?? null,
    });
    const timing = resolveRepricingEffectiveDatePure({
      repricingTiming: 'next_service_period_boundary',
      costEffectiveAt: asOfIso,
      asOf: asOfIso,
      schedule: input.schedule,
    });
    const decisionFingerprint = computePricingDecisionFingerprint({
      tenant,
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: targetClientContractId,
      contractLineId: targetContractLineId,
      configId: targetConfigId,
      assignmentId: null,
      policyId: null,
      policyVersionId: null,
      policyVersionNumber: null,
      precedenceSource: 'catalog_default',
      pricingMode: 'catalog_price',
      rateDecimal: null,
      repricingTiming: timing.repricingTiming,
      resolvedEffectiveDate: timing.resolvedEffectiveDate,
      supplierOfferId: null,
      costEntryId: null,
      costSourceKind: null,
      costFinality: null,
      costContentFingerprint: null,
      unitCost: null,
      unitOfMeasure: computation.unitOfMeasure,
      currencyCode: computation.currencyCode,
      computedUnitPrice: computation.computedUnitPrice,
      sellUnitRateMinorUnits: computation.sellUnitRateMinorUnits,
      currencyFractionDigits: computation.currencyFractionDigits,
    });

    if (!shouldPersist) {
      return {
        precedenceSource: 'catalog_default',
        pricingMode: 'catalog_price',
        assignment: null,
        policy: null,
        policyVersion: null,
        costBasis: null,
        computation,
        timing,
        decisionFingerprint,
        decision: null,
        reusedExisting: false,
      };
    }

    const persisted = await persistDecisionIdempotently(conn, tenant, {
      decisionFingerprint,
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: targetClientContractId,
      contractLineId: targetContractLineId,
      configId: targetConfigId,
      assignmentId: null,
      policyId: null,
      policyVersionId: null,
      policyVersionNumber: null,
      precedenceSource: 'catalog_default',
      pricingMode: 'catalog_price',
      rateDecimal: null,
      repricingTiming: timing.repricingTiming,
      resolvedEffectiveDate: timing.resolvedEffectiveDate,
      evaluationAsOfIso: asOfIso,
      costBasis: null,
      computation,
      decisionPayload: {
        timingBasis: timing.basis,
        metadata: input.metadata ?? {},
      },
    });
    return {
      precedenceSource: 'catalog_default',
      pricingMode: 'catalog_price',
      assignment: null,
      policy: null,
      policyVersion: null,
      costBasis: null,
      computation,
      timing,
      decisionFingerprint,
      decision: persisted.decision,
      reusedExisting: persisted.reusedExisting,
    };
  }

  const assignment = effective.assignment!;
  const policy = effective.policy;
  const policyVersion = effective.policyVersion;

  const effectivePricingMode: MarketplacePricingMode =
    assignment.pricing_override_mode === 'fixed_rate'
      ? 'fixed_rate'
      : policyVersion!.pricing_mode;

  const effectiveTimingChoice: MarketplaceRepricingTiming =
    assignment.repricing_timing_override ??
    policyVersion?.repricing_timing ??
    'next_service_period_boundary';

  const { schedule: resolvedSchedule, usedContractRenewalFallback } =
    await resolveScheduleWithContractRenewal(conn, tenant, {
      scopeKind: input.scopeKind,
      clientContractId: targetClientContractId,
      repricingTiming: effectiveTimingChoice,
      schedule: input.schedule,
    });

  // 2. Fixed-rate override or fixed-rate policy (immune to wholesale cost changes)
  if (effectivePricingMode === 'fixed_rate') {
    const fixedUnitPrice =
      assignment.pricing_override_mode === 'fixed_rate'
        ? assignment.fixed_unit_price
        : policyVersion!.fixed_unit_price;
    const fixedCurrencyCode =
      assignment.pricing_override_mode === 'fixed_rate'
        ? assignment.fixed_currency_code
        : policyVersion!.currency_code;
    const fixedUnitOfMeasure =
      assignment.pricing_override_mode === 'fixed_rate'
        ? assignment.fixed_unit_of_measure
        : policyVersion!.unit_of_measure;

    const computation = computeSellPricePure({
      pricingMode: 'fixed_rate',
      fixedUnitPrice,
      fixedCurrencyCode,
      fixedUnitOfMeasure,
      policyCurrencyCode: policyVersion?.currency_code ?? null,
      policyUnitOfMeasure: policyVersion?.unit_of_measure ?? null,
      targetCurrencyCode: input.targetCurrencyCode,
      expectedUnitOfMeasure: input.expectedUnitOfMeasure,
    });

    const rawTiming = resolveRepricingEffectiveDatePure({
      repricingTiming: effectiveTimingChoice,
      costEffectiveAt:
        assignment.pricing_override_mode === 'fixed_rate'
          ? assignment.effective_start
          : policyVersion!.effective_start,
      asOf: asOfIso,
      schedule: resolvedSchedule,
    });
    const timing: ResolvedRepricingTiming = usedContractRenewalFallback
      ? { ...rawTiming, basis: 'client_contract_renewal_date' }
      : rawTiming;

    const decisionFingerprint = computePricingDecisionFingerprint({
      tenant,
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: targetClientContractId,
      contractLineId: targetContractLineId,
      configId: targetConfigId,
      assignmentId: assignment.assignment_id,
      policyId: policy?.policy_id ?? null,
      policyVersionId: policyVersion?.policy_version_id ?? null,
      policyVersionNumber: policyVersion?.version_number ?? null,
      precedenceSource: effective.precedenceSource,
      pricingMode: 'fixed_rate',
      rateDecimal: null,
      repricingTiming: timing.repricingTiming,
      resolvedEffectiveDate: timing.resolvedEffectiveDate,
      supplierOfferId: null,
      costEntryId: null,
      costSourceKind: null,
      costFinality: null,
      costContentFingerprint: null,
      unitCost: null,
      unitOfMeasure: computation.unitOfMeasure,
      currencyCode: computation.currencyCode,
      computedUnitPrice: computation.computedUnitPrice,
      sellUnitRateMinorUnits: computation.sellUnitRateMinorUnits,
      currencyFractionDigits: computation.currencyFractionDigits,
    });

    if (!shouldPersist) {
      return {
        precedenceSource: effective.precedenceSource,
        pricingMode: 'fixed_rate',
        assignment,
        policy,
        policyVersion,
        costBasis: null,
        computation,
        timing,
        decisionFingerprint,
        decision: null,
        reusedExisting: false,
      };
    }

    const persisted = await persistDecisionIdempotently(conn, tenant, {
      decisionFingerprint,
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: targetClientContractId,
      contractLineId: targetContractLineId,
      configId: targetConfigId,
      assignmentId: assignment.assignment_id,
      policyId: policy?.policy_id ?? null,
      policyVersionId: policyVersion?.policy_version_id ?? null,
      policyVersionNumber: policyVersion?.version_number ?? null,
      precedenceSource: effective.precedenceSource,
      pricingMode: 'fixed_rate',
      rateDecimal: null,
      repricingTiming: timing.repricingTiming,
      resolvedEffectiveDate: timing.resolvedEffectiveDate,
      evaluationAsOfIso: asOfIso,
      costBasis: null,
      computation,
      decisionPayload: {
        timingBasis: timing.basis,
        autoApply: policyVersion?.auto_apply ?? false,
        metadata: input.metadata ?? {},
      },
    });
    return {
      precedenceSource: effective.precedenceSource,
      pricingMode: 'fixed_rate',
      assignment,
      policy,
      policyVersion,
      costBasis: null,
      computation,
      timing,
      decisionFingerprint,
      decision: persisted.decision,
      reusedExisting: persisted.reusedExisting,
    };
  }

  // 3. Policy with `catalog_price` mode
  if (effectivePricingMode === 'catalog_price') {
    if (!input.catalogFallbackPrice) {
      return {
        precedenceSource: effective.precedenceSource,
        pricingMode: 'catalog_price',
        assignment,
        policy,
        policyVersion,
        costBasis: null,
        computation: null,
        timing: null,
        decisionFingerprint: null,
        decision: null,
        reusedExisting: false,
      };
    }
    const computation = computeSellPricePure({
      pricingMode: 'catalog_price',
      catalogUnitRateMinorUnits: input.catalogFallbackPrice.unitRateMinorUnits,
      catalogCurrencyCode: input.catalogFallbackPrice.currencyCode,
      policyCurrencyCode: policyVersion?.currency_code ?? null,
      policyUnitOfMeasure: policyVersion?.unit_of_measure ?? null,
      targetCurrencyCode: input.targetCurrencyCode,
      expectedUnitOfMeasure:
        input.expectedUnitOfMeasure ?? input.catalogFallbackPrice.unitOfMeasure ?? null,
    });
    const rawTiming = resolveRepricingEffectiveDatePure({
      repricingTiming: effectiveTimingChoice,
      costEffectiveAt: policyVersion!.effective_start,
      asOf: asOfIso,
      schedule: resolvedSchedule,
    });
    const timing: ResolvedRepricingTiming = usedContractRenewalFallback
      ? { ...rawTiming, basis: 'client_contract_renewal_date' }
      : rawTiming;

    const decisionFingerprint = computePricingDecisionFingerprint({
      tenant,
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: targetClientContractId,
      contractLineId: targetContractLineId,
      configId: targetConfigId,
      assignmentId: assignment.assignment_id,
      policyId: policy!.policy_id,
      policyVersionId: policyVersion!.policy_version_id,
      policyVersionNumber: policyVersion!.version_number,
      precedenceSource: effective.precedenceSource,
      pricingMode: 'catalog_price',
      rateDecimal: null,
      repricingTiming: timing.repricingTiming,
      resolvedEffectiveDate: timing.resolvedEffectiveDate,
      supplierOfferId: null,
      costEntryId: null,
      costSourceKind: null,
      costFinality: null,
      costContentFingerprint: null,
      unitCost: null,
      unitOfMeasure: computation.unitOfMeasure,
      currencyCode: computation.currencyCode,
      computedUnitPrice: computation.computedUnitPrice,
      sellUnitRateMinorUnits: computation.sellUnitRateMinorUnits,
      currencyFractionDigits: computation.currencyFractionDigits,
    });

    if (!shouldPersist) {
      return {
        precedenceSource: effective.precedenceSource,
        pricingMode: 'catalog_price',
        assignment,
        policy,
        policyVersion,
        costBasis: null,
        computation,
        timing,
        decisionFingerprint,
        decision: null,
        reusedExisting: false,
      };
    }

    const persisted = await persistDecisionIdempotently(conn, tenant, {
      decisionFingerprint,
      scopeKind: input.scopeKind,
      serviceId: input.serviceId,
      clientContractId: targetClientContractId,
      contractLineId: targetContractLineId,
      configId: targetConfigId,
      assignmentId: assignment.assignment_id,
      policyId: policy!.policy_id,
      policyVersionId: policyVersion!.policy_version_id,
      policyVersionNumber: policyVersion!.version_number,
      precedenceSource: effective.precedenceSource,
      pricingMode: 'catalog_price',
      rateDecimal: null,
      repricingTiming: timing.repricingTiming,
      resolvedEffectiveDate: timing.resolvedEffectiveDate,
      evaluationAsOfIso: asOfIso,
      costBasis: null,
      computation,
      decisionPayload: {
        timingBasis: timing.basis,
        autoApply: policyVersion!.auto_apply,
        metadata: input.metadata ?? {},
      },
    });
    return {
      precedenceSource: effective.precedenceSource,
      pricingMode: 'catalog_price',
      assignment,
      policy,
      policyVersion,
      costBasis: null,
      computation,
      timing,
      decisionFingerprint,
      decision: persisted.decision,
      reusedExisting: persisted.reusedExisting,
    };
  }

  // 4. Cost-derived pricing (`markup` | `target_margin`) over S4 cost evidence
  const selectedOffer = await resolveSelectedOfferForEvaluation(conn, tenant, {
    serviceId: input.serviceId,
    requestOfferId: input.supplierOfferId ?? null,
    assignmentOfferId: assignment.supplier_offer_id,
    inheritedProductOfferId: effective.inheritedProductAssignment?.supplier_offer_id ?? null,
  });

  if (input.targetCurrencyCode != null && policyVersion!.currency_code != null) {
    const reqCurrency = assertPricingCurrencyCode(
      input.targetCurrencyCode,
      'targetCurrencyCode'
    );
    if (reqCurrency !== policyVersion!.currency_code) {
      throw new MarketplacePricingError(
        'currency_mismatch',
        `Requested targetCurrencyCode "${reqCurrency}" conflicts with policy currency "${policyVersion!.currency_code}".`
      );
    }
  }

  const constrainedCurrency =
    input.targetCurrencyCode != null
      ? assertPricingCurrencyCode(input.targetCurrencyCode, 'targetCurrencyCode')
      : policyVersion!.currency_code ?? undefined;

  const expectedUnit =
    input.expectedUnitOfMeasure != null
      ? assertPricingNonEmptyString(input.expectedUnitOfMeasure, 'expectedUnitOfMeasure')
      : null;
  if (
    expectedUnit !== null &&
    policyVersion!.unit_of_measure !== null &&
    expectedUnit !== policyVersion!.unit_of_measure
  ) {
    throw new MarketplacePricingError(
      'unit_mismatch',
      `Requested expectedUnitOfMeasure "${expectedUnit}" conflicts with policy unit "${policyVersion!.unit_of_measure}".`
    );
  }
  const constrainedUnit = expectedUnit ?? policyVersion!.unit_of_measure ?? undefined;

  const effectiveCostAuthority =
    input.costAuthorityOverride != null
      ? assertPricingCostAuthority(input.costAuthorityOverride)
      : assignment.cost_authority_policy !== null
        ? assignment.cost_authority_policy
        : policyVersion!.cost_authority_policy !== null
          ? policyVersion!.cost_authority_policy
          : undefined;

  const costEntryKind = input.costEntryKind ?? 'unit_cost';
  const preferFinalOverEstimated = input.preferFinalOverEstimated ?? true;

  const costResolution = await resolveEffectiveOfferCost(conn, tenant, {
    supplierOfferId: selectedOffer.supplier_offer_id,
    asOf: asOfIso,
    currencyCode: constrainedCurrency,
    unit: constrainedUnit,
    entryKind: costEntryKind,
    sourceAuthorityOverride: effectiveCostAuthority,
    preferFinalOverEstimated,
  });

  if (costResolution.status === 'currency_conflict') {
    throw new MarketplacePricingError(
      'currency_mismatch',
      costResolution.reason ??
        `Multiple currencies (${costResolution.competingCurrencies.join(', ')}) cover ${asOfIso} for offer "${selectedOffer.supplier_offer_id}".`
    );
  }
  if (costResolution.status === 'authority_conflict') {
    throw new MarketplacePricingError(
      'ambiguous_cost_authority',
      costResolution.reason ??
        `Multiple cost sources (${costResolution.competingSources.join(', ')}) compete on offer "${selectedOffer.supplier_offer_id}" without an explicit cost authority policy.`
    );
  }
  if (costResolution.status === 'missing') {
    if (constrainedUnit !== undefined) {
      // Distinguish unit mismatch (an active cost in the required currency exists in another unit)
      // from truly missing cost.
      const unitProbe = await resolveEffectiveOfferCost(conn, tenant, {
        supplierOfferId: selectedOffer.supplier_offer_id,
        asOf: asOfIso,
        currencyCode: constrainedCurrency,
        entryKind: costEntryKind,
        sourceAuthorityOverride: effectiveCostAuthority,
        preferFinalOverEstimated,
      });
      if (
        unitProbe.status === 'resolved' &&
        unitProbe.effectiveCost &&
        unitProbe.effectiveCost.unit !== constrainedUnit
      ) {
        throw new MarketplacePricingError(
          'unit_mismatch',
          `Required unit "${constrainedUnit}" does not match effective offer cost unit "${unitProbe.effectiveCost.unit}".`
        );
      }
      if (
        unitProbe.candidates.length > 0 &&
        unitProbe.candidates.every((c) => c.unit !== constrainedUnit)
      ) {
        const availableUnits = Array.from(
          new Set(unitProbe.candidates.map((c) => c.unit))
        ).sort();
        throw new MarketplacePricingError(
          'unit_mismatch',
          `Required unit "${constrainedUnit}" was not found; available active units are ${availableUnits.join(', ')}.`
        );
      }
    }

    if (constrainedCurrency !== undefined) {
      // Distinguish currency mismatch (cost exists in another currency) from truly missing cost.
      const currencyProbe = await resolveEffectiveOfferCost(conn, tenant, {
        supplierOfferId: selectedOffer.supplier_offer_id,
        asOf: asOfIso,
        unit: constrainedUnit,
        entryKind: costEntryKind,
        sourceAuthorityOverride: effectiveCostAuthority,
        preferFinalOverEstimated,
      });
      if (
        currencyProbe.status === 'resolved' &&
        currencyProbe.effectiveCost &&
        currencyProbe.effectiveCost.currency_code !== constrainedCurrency
      ) {
        throw new MarketplacePricingError(
          'currency_mismatch',
          `Required currency "${constrainedCurrency}" does not match effective offer cost currency "${currencyProbe.effectiveCost.currency_code}" (FX is never inferred).`
        );
      }
      if (currencyProbe.status === 'currency_conflict') {
        throw new MarketplacePricingError(
          'currency_mismatch',
          `Required currency "${constrainedCurrency}" was not found; available currencies are ${currencyProbe.competingCurrencies.join(', ')}.`
        );
      }
      if (constrainedUnit !== undefined && currencyProbe.status === 'missing') {
        const fullProbe = await resolveEffectiveOfferCost(conn, tenant, {
          supplierOfferId: selectedOffer.supplier_offer_id,
          asOf: asOfIso,
          entryKind: costEntryKind,
          sourceAuthorityOverride: effectiveCostAuthority,
          preferFinalOverEstimated,
        });
        if (
          fullProbe.status === 'resolved' &&
          fullProbe.effectiveCost &&
          fullProbe.effectiveCost.currency_code !== constrainedCurrency
        ) {
          throw new MarketplacePricingError(
            'currency_mismatch',
            `Required currency "${constrainedCurrency}" does not match effective offer cost currency "${fullProbe.effectiveCost.currency_code}" (FX is never inferred).`
          );
        }
        if (fullProbe.status === 'currency_conflict') {
          throw new MarketplacePricingError(
            'currency_mismatch',
            `Required currency "${constrainedCurrency}" was not found; available currencies are ${fullProbe.competingCurrencies.join(', ')}.`
          );
        }
      }
    }
  }

  if (
    costResolution.status !== 'resolved' ||
    !costResolution.effectiveCost ||
    costResolution.effectiveCost.unit_cost === null
  ) {
    throw new MarketplacePricingError(
      'missing_cost',
      costResolution.reason ??
        `No active unit cost covers ${asOfIso} for supplier offer "${selectedOffer.supplier_offer_id}".`
    );
  }

  const costEntry = costResolution.effectiveCost;
  const costBasis: ResolvedPricingCostBasis = {
    offer: selectedOffer,
    costEntry,
    governingSource: costResolution.governingSource!,
    costAuthorityPolicy: costResolution.authorityPolicy,
  };

  const computation = computeSellPricePure({
    pricingMode: effectivePricingMode,
    rateDecimal: policyVersion!.rate_decimal,
    unitCost: costEntry.unit_cost,
    costCurrencyCode: costEntry.currency_code,
    costUnitOfMeasure: costEntry.unit,
    policyCurrencyCode: policyVersion!.currency_code,
    policyUnitOfMeasure: policyVersion!.unit_of_measure,
    targetCurrencyCode: input.targetCurrencyCode,
    expectedUnitOfMeasure: input.expectedUnitOfMeasure,
  });

  const rawTiming = resolveRepricingEffectiveDatePure({
    repricingTiming: effectiveTimingChoice,
    costEffectiveAt: costEntry.effective_start,
    asOf: asOfIso,
    schedule: resolvedSchedule,
  });
  const timing: ResolvedRepricingTiming = usedContractRenewalFallback
    ? { ...rawTiming, basis: 'client_contract_renewal_date' }
    : rawTiming;

  const decisionFingerprint = computePricingDecisionFingerprint({
    tenant,
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: targetClientContractId,
    contractLineId: targetContractLineId,
    configId: targetConfigId,
    assignmentId: assignment.assignment_id,
    policyId: policy!.policy_id,
    policyVersionId: policyVersion!.policy_version_id,
    policyVersionNumber: policyVersion!.version_number,
    precedenceSource: effective.precedenceSource,
    pricingMode: effectivePricingMode,
    rateDecimal: computation.rateDecimal,
    repricingTiming: timing.repricingTiming,
    resolvedEffectiveDate: timing.resolvedEffectiveDate,
    supplierOfferId: selectedOffer.supplier_offer_id,
    costEntryId: costEntry.cost_entry_id,
    costSourceKind: costEntry.source_kind,
    costFinality: costEntry.finality,
    costContentFingerprint: costEntry.content_fingerprint,
    unitCost: computation.unitCost,
    unitOfMeasure: computation.unitOfMeasure,
    currencyCode: computation.currencyCode,
    computedUnitPrice: computation.computedUnitPrice,
    sellUnitRateMinorUnits: computation.sellUnitRateMinorUnits,
    currencyFractionDigits: computation.currencyFractionDigits,
  });

  if (!shouldPersist) {
    return {
      precedenceSource: effective.precedenceSource,
      pricingMode: effectivePricingMode,
      assignment,
      policy,
      policyVersion,
      costBasis,
      computation,
      timing,
      decisionFingerprint,
      decision: null,
      reusedExisting: false,
    };
  }

  const persisted = await persistDecisionIdempotently(conn, tenant, {
    decisionFingerprint,
    scopeKind: input.scopeKind,
    serviceId: input.serviceId,
    clientContractId: targetClientContractId,
    contractLineId: targetContractLineId,
    configId: targetConfigId,
    assignmentId: assignment.assignment_id,
    policyId: policy!.policy_id,
    policyVersionId: policyVersion!.policy_version_id,
    policyVersionNumber: policyVersion!.version_number,
    precedenceSource: effective.precedenceSource,
    pricingMode: effectivePricingMode,
    rateDecimal: computation.rateDecimal,
    repricingTiming: timing.repricingTiming,
    resolvedEffectiveDate: timing.resolvedEffectiveDate,
    evaluationAsOfIso: asOfIso,
    costBasis,
    computation,
    decisionPayload: {
      timingBasis: timing.basis,
      floorDate: timing.floorDate,
      costEffectiveDate: timing.costEffectiveDate,
      earliestEligibleDate: timing.earliestEligibleDate,
      autoApply: policyVersion!.auto_apply,
      costAuthorityPolicy: costBasis.costAuthorityPolicy,
      governingSource: costBasis.governingSource,
      metadata: input.metadata ?? {},
    },
  });

  return {
    precedenceSource: effective.precedenceSource,
    pricingMode: effectivePricingMode,
    assignment,
    policy,
    policyVersion,
    costBasis,
    computation,
    timing,
    decisionFingerprint,
    decision: persisted.decision,
    reusedExisting: persisted.reusedExisting,
  };
}

/**
 * Convenience alias that always persists the evaluated pricing decision idempotently.
 */
export async function recordMarketplacePricingDecision(
  conn: Knex | Knex.Transaction,
  tenant: string,
  input: Omit<EvaluateMarketplacePricingInput, 'persist'>
): Promise<EvaluateMarketplacePricingResult> {
  return evaluateMarketplacePricing(conn, tenant, { ...input, persist: true });
}

export async function getPricingDecision(
  conn: Knex | Knex.Transaction,
  tenant: string,
  decisionId: string
): Promise<MarketplacePricingDecisionRow | null> {
  const row = await marketplacePricingTables(conn, tenant)
    .decisions()
    .where({ decision_id: decisionId })
    .first();
  return row ?? null;
}

export async function findPricingDecisionByFingerprint(
  conn: Knex | Knex.Transaction,
  tenant: string,
  decisionFingerprint: string
): Promise<MarketplacePricingDecisionRow | null> {
  const row = await marketplacePricingTables(conn, tenant)
    .decisions()
    .where({ decision_fingerprint: decisionFingerprint })
    .first();
  return row ?? null;
}

export async function listPricingDecisions(
  conn: Knex | Knex.Transaction,
  tenant: string,
  filter: {
    scopeKind?: MarketplacePricingAssignmentScopeKind;
    serviceId?: string;
    clientContractId?: string;
    contractLineId?: string;
    policyId?: string;
    policyVersionId?: string;
    supplierOfferId?: string;
    resolvedEffectiveDate?: Date | string;
  } = {}
): Promise<MarketplacePricingDecisionRow[]> {
  const query = marketplacePricingTables(conn, tenant).decisions();
  if (filter.scopeKind) query.andWhere({ scope_kind: filter.scopeKind });
  if (filter.serviceId) query.andWhere({ service_id: filter.serviceId });
  if (filter.clientContractId) query.andWhere({ client_contract_id: filter.clientContractId });
  if (filter.contractLineId) query.andWhere({ contract_line_id: filter.contractLineId });
  if (filter.policyId) query.andWhere({ policy_id: filter.policyId });
  if (filter.policyVersionId) query.andWhere({ policy_version_id: filter.policyVersionId });
  if (filter.supplierOfferId) query.andWhere({ supplier_offer_id: filter.supplierOfferId });
  if (filter.resolvedEffectiveDate != null) {
    query.andWhere({
      resolved_effective_date: normalizeCalendarDate(
        filter.resolvedEffectiveDate,
        'resolvedEffectiveDate'
      ),
    });
  }
  return query.orderBy([
    { column: 'resolved_effective_date', order: 'asc' },
    { column: 'created_at', order: 'asc' },
  ]);
}
