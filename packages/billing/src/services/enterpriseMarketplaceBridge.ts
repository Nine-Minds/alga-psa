/**
 * The single CE-safe door from packages/billing into the EE marketplace
 * contract-binding hold gate.
 *
 * Every billing call site that checks `@enterprise/lib/integrations/marketplace`
 * for dependent-only billing holds goes through here, so the edition check and
 * the single guarded dynamic import live in exactly one place. Nothing else in
 * packages/billing/src may import `@enterprise/lib/integrations/marketplace`
 * (enforced by packages/billing/tests/enterpriseMarketplaceBridge.ceContract.test.ts).
 */
import type { Knex } from 'knex';
import type { IMarketplaceBillingHold } from '@alga-psa/types';

export interface EvaluateClientMarketplaceBillingHoldsInput {
  readonly clientId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly clientContractId?: string;
  readonly contractLineId?: string;
  readonly serviceId?: string;
  readonly asOf?: string;
  readonly asOfNow?: string;
  readonly targetCurrencyCode?: string;
}

export interface ClientMarketplaceBillingHoldsResult {
  readonly bindingCount: number;
  readonly heldCount: number;
  readonly holds: readonly IMarketplaceBillingHold[];
  readonly heldBindings: readonly IMarketplaceBillingHold[];
}

export type MarketplaceProfitabilityScopeBridge =
  | { readonly kind: 'client'; readonly clientId: string }
  | {
      readonly kind: 'contract';
      readonly clientContractId: string;
      readonly contractLineId?: string;
      readonly serviceId?: string;
      readonly configId?: string | null;
    }
  | { readonly kind: 'pool'; readonly poolSubjectMappingId: string };

export interface ReadMarketplaceProfitabilityCostsBridgeInput {
  readonly scope: MarketplaceProfitabilityScopeBridge;
  readonly asOf?: Date | string;
  readonly periodStart?: Date | string;
  readonly periodEnd?: Date | string;
  readonly observedAsOf?: Date | string;
  readonly currencyCode?: string;
  readonly supplierOfferId?: string;
  readonly fundingMeasures?: readonly string[];
}

export interface MarketplaceProfitabilityCurrencyTotalsBridge {
  readonly currencyCode: string;
  readonly attributedTotal: string;
  readonly unattributedResidualTotal: string;
  readonly unmatchedStatementTotal: string;
  readonly effectiveTotal: string;
  readonly finalTotal: string;
  readonly estimatedTotal: string;
  readonly replacedEstimatedTotal: string;
}

export interface MarketplaceProfitabilityReadBridgeResult {
  readonly tenant: string;
  readonly scope: MarketplaceProfitabilityScopeBridge;
  readonly queryMode: 'as_of' | 'period';
  readonly asOf: string | null;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly observedAsOf: string | null;
  readonly lines: readonly Record<string, unknown>[];
  readonly attributedLines: readonly Record<string, unknown>[];
  readonly unattributedResidualLines: readonly Record<string, unknown>[];
  readonly unmatchedStatementLines: readonly Record<string, unknown>[];
  readonly replacedEstimates: readonly Record<string, unknown>[];
  readonly poolResiduals: readonly Record<string, unknown>[];
  readonly currencies: readonly string[];
  readonly totalsByCurrency: Readonly<
    Record<string, MarketplaceProfitabilityCurrencyTotalsBridge>
  >;
  readonly reviewFlags: readonly Record<string, unknown>[];
  readonly hasFinalStatements: boolean;
  readonly hasEstimatedCosts: boolean;
  readonly hasUnattributedResidual: boolean;
  readonly hasReviewFlags: boolean;
}

function emptyProfitabilityBridgeResult(
  tenant: string | null | undefined,
  input: ReadMarketplaceProfitabilityCostsBridgeInput
): MarketplaceProfitabilityReadBridgeResult {
  const isAsOf = input.asOf !== undefined;
  const toIso = (val: Date | string | undefined): string | null => {
    if (val === undefined) return null;
    return val instanceof Date ? val.toISOString() : String(val);
  };
  return Object.freeze({
    tenant: tenant ?? '',
    scope: input.scope,
    queryMode: isAsOf ? 'as_of' : 'period',
    asOf: isAsOf ? toIso(input.asOf) : null,
    periodStart: isAsOf ? null : toIso(input.periodStart),
    periodEnd: isAsOf ? null : toIso(input.periodEnd),
    observedAsOf: toIso(input.observedAsOf),
    lines: Object.freeze([]),
    attributedLines: Object.freeze([]),
    unattributedResidualLines: Object.freeze([]),
    unmatchedStatementLines: Object.freeze([]),
    replacedEstimates: Object.freeze([]),
    poolResiduals: Object.freeze([]),
    currencies: Object.freeze([]),
    totalsByCurrency: Object.freeze({}),
    reviewFlags: Object.freeze([]),
    hasFinalStatements: false,
    hasEstimatedCosts: false,
    hasUnattributedResidual: false,
    hasReviewFlags: false,
  });
}

const EMPTY_HOLDS_RESULT: ClientMarketplaceBillingHoldsResult = Object.freeze({
  bindingCount: 0,
  heldCount: 0,
  holds: Object.freeze([]),
  heldBindings: Object.freeze([]),
});

export function isEnterpriseMarketplaceBuild(): boolean {
  return (
    process.env.EDITION === 'ee' ||
    process.env.EDITION === 'enterprise' ||
    process.env.NEXT_PUBLIC_EDITION === 'enterprise'
  );
}

/**
 * The single guarded dynamic import of `@enterprise/lib/integrations/marketplace`
 * in packages/billing.
 */
function importEnterpriseMarketplace(): Promise<Record<string, unknown>> {
  return import('@enterprise/lib/integrations/marketplace') as Promise<
    Record<string, unknown>
  >;
}

export async function loadEnterpriseMarketplaceModule(): Promise<Record<
  string,
  unknown
> | null> {
  if (!isEnterpriseMarketplaceBuild()) return null;
  try {
    return await importEnterpriseMarketplace();
  } catch {
    return null;
  }
}

/**
 * Evaluate dependent-only marketplace billing holds for a client's active
 * contract-item bindings in `[periodStart, periodEnd)`.
 *
 * Returns an empty result in CE builds, when the EE module is unavailable,
 * when the EE migration table has not been applied (`42P01`/`42703`), or when
 * the client has zero active marketplace bindings. Unexpected errors (including
 * `TypeError`) propagate so the hold gate never silently fails open.
 */
export async function evaluateClientMarketplaceBillingHolds(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: EvaluateClientMarketplaceBillingHoldsInput
): Promise<ClientMarketplaceBillingHoldsResult> {
  if (!isEnterpriseMarketplaceBuild()) return EMPTY_HOLDS_RESULT;
  if (!tenant || !conn || typeof conn !== 'function') return EMPTY_HOLDS_RESULT;

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.evaluateClientBillingHoldsForPeriod !== 'function') {
    return EMPTY_HOLDS_RESULT;
  }

  try {
    const fn = mod.evaluateClientBillingHoldsForPeriod as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: EvaluateClientMarketplaceBillingHoldsInput
    ) => Promise<Partial<ClientMarketplaceBillingHoldsResult> | null | undefined>;
    const raw = await fn(conn, tenant, input);
    if (!raw || !Array.isArray(raw.holds)) {
      return EMPTY_HOLDS_RESULT;
    }
    const holds = raw.holds;
    const heldBindings = Array.isArray(raw.heldBindings)
      ? raw.heldBindings
      : holds.filter((hold) => hold.isHeld);
    return {
      bindingCount: typeof raw.bindingCount === 'number' ? raw.bindingCount : holds.length,
      heldCount: typeof raw.heldCount === 'number' ? raw.heldCount : heldBindings.length,
      holds,
      heldBindings,
    };
  } catch (error) {
    // Additive EE migration: a CE or pre-S8 schema bills identically to before.
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === '42P01' || pgCode === '42703') {
      return EMPTY_HOLDS_RESULT;
    }
    throw error;
  }
}

/**
 * Dark CE-safe read bridge for marketplace profitability dated cost &
 * allocation queries (`F028`, slice S13) by client, contract, or pool.
 *
 * Returns an inert empty result in CE builds, when the EE module is
 * unavailable, or when EE marketplace tables have not been migrated
 * (`42P01`/`42703`). Unexpected errors (including `TypeError`) propagate
 * cleanly rather than failing silently.
 */
export async function readMarketplaceProfitabilityCostsBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: ReadMarketplaceProfitabilityCostsBridgeInput
): Promise<MarketplaceProfitabilityReadBridgeResult> {
  if (!isEnterpriseMarketplaceBuild()) {
    return emptyProfitabilityBridgeResult(tenant, input);
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return emptyProfitabilityBridgeResult(tenant, input);
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.readMarketplaceProfitabilityCosts !== 'function') {
    return emptyProfitabilityBridgeResult(tenant, input);
  }

  try {
    const fn = mod.readMarketplaceProfitabilityCosts as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: ReadMarketplaceProfitabilityCostsBridgeInput
    ) => Promise<MarketplaceProfitabilityReadBridgeResult | null | undefined>;
    const raw = await fn(conn, tenant, input);
    if (!raw || !Array.isArray(raw.lines)) {
      return emptyProfitabilityBridgeResult(tenant, input);
    }
    return raw;
  } catch (error) {
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === '42P01' || pgCode === '42703') {
      return emptyProfitabilityBridgeResult(tenant, input);
    }
    throw error;
  }
}

// ── Finalization-Time Version Recheck Bridge (S11 F025) ──────────────────────

export type MarketplaceFinalizationVersionDimensionBridge =
  | 'source'
  | 'policy'
  | 'draft_state'
  | 'contract_revision';

export type MarketplaceFinalizationConflictCodeBridge =
  | 'version_drift'
  | 'stale_draft'
  | 'source_drift'
  | 'active_billing_hold';

export interface MarketplaceBoundInvoiceVersionComponentsBridge {
  readonly sourceVersion: string;
  readonly policyVersion: string;
  readonly draftStateVersion: string;
  readonly contractRevisionVersion: string;
}

export interface MarketplaceBoundInvoiceVersionStampBridge {
  readonly versionToken: string;
  readonly tenant: string;
  readonly invoiceId: string;
  readonly bindingIds: readonly string[];
  readonly components: MarketplaceBoundInvoiceVersionComponentsBridge;
  readonly itemStamps: readonly Record<string, unknown>[];
  readonly computedAt: string;
}

export interface MarketplaceFinalizationVersionExpectationBridge {
  readonly versionToken?: string | null;
  readonly sourceVersion?: string | null;
  readonly policyVersion?: string | null;
  readonly draftStateVersion?: string | null;
  readonly contractRevisionVersion?: string | null;
}

export interface MarketplaceFinalizationDriftBridge {
  readonly dimension: MarketplaceFinalizationVersionDimensionBridge;
  readonly expected: string | null;
  readonly actual: string | null;
  readonly message: string;
  readonly bindingId?: string | null;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface MarketplaceFinalizationCheckBridgeResult {
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly hasBoundItems: boolean;
  readonly conflictCode: MarketplaceFinalizationConflictCodeBridge | null;
  readonly reason: string | null;
  readonly driftedDimensions: readonly MarketplaceFinalizationVersionDimensionBridge[];
  readonly drifts: readonly MarketplaceFinalizationDriftBridge[];
  readonly expectedVersion: MarketplaceFinalizationVersionExpectationBridge | null;
  readonly actualStamp: MarketplaceBoundInvoiceVersionStampBridge | null;
}

export class MarketplaceFinalizationVersionConflictError extends Error {
  public readonly code: MarketplaceFinalizationConflictCodeBridge;
  public readonly invoiceId: string;
  public readonly driftedDimensions: readonly MarketplaceFinalizationVersionDimensionBridge[];
  public readonly drifts: readonly MarketplaceFinalizationDriftBridge[];
  public readonly expectedVersion: MarketplaceFinalizationVersionExpectationBridge | null;
  public readonly actualStamp: MarketplaceBoundInvoiceVersionStampBridge | null;

  constructor(invoiceId: string, result: MarketplaceFinalizationCheckBridgeResult) {
    super(
      result.reason ??
        `Invoice ${invoiceId} cannot be finalized because marketplace billing inputs changed.`
    );
    this.name = 'MarketplaceFinalizationVersionConflictError';
    this.code = result.conflictCode ?? 'version_drift';
    this.invoiceId = invoiceId;
    this.driftedDimensions = result.driftedDimensions;
    this.drifts = result.drifts;
    this.expectedVersion = result.expectedVersion;
    this.actualStamp = result.actualStamp;
  }
}

const INERT_FINALIZATION_CHECK_RESULT: MarketplaceFinalizationCheckBridgeResult = Object.freeze({
  ok: true,
  blocked: false,
  hasBoundItems: false,
  conflictCode: null,
  reason: null,
  driftedDimensions: Object.freeze([]),
  drifts: Object.freeze([]),
  expectedVersion: null,
  actualStamp: null,
});

/**
 * Compute the canonical 4-component marketplace version stamp for a draft
 * invoice (returns `{ hasBoundItems: false, stamp: null }` on CE builds,
 * pre-S8 schemas, or unbound invoices).
 */
export async function computeInvoiceMarketplaceVersionStampBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
    readonly invoice?: Record<string, unknown> | null;
    readonly asOfNow?: Date | string;
  }
): Promise<{
  readonly hasBoundItems: boolean;
  readonly stamp: MarketplaceBoundInvoiceVersionStampBridge | null;
}> {
  if (!isEnterpriseMarketplaceBuild()) {
    return { hasBoundItems: false, stamp: null };
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return { hasBoundItems: false, stamp: null };
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.computeMarketplaceBoundInvoiceVersionStamp !== 'function') {
    return { hasBoundItems: false, stamp: null };
  }

  // Avoid poisoning an active PostgreSQL transaction with 42P01 on pre-S8 schemas.
  if (typeof (conn as Knex).schema?.hasTable === 'function') {
    const hasBindingsTable = await (conn as Knex).schema.hasTable(
      'marketplace_contract_item_bindings'
    );
    if (!hasBindingsTable) {
      return { hasBoundItems: false, stamp: null };
    }
  }

  try {
    const fn = mod.computeMarketplaceBoundInvoiceVersionStamp as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: {
        invoiceId: string;
        invoice?: Record<string, unknown> | null;
        asOfNow?: Date | string;
      }
    ) => Promise<{
      hasBoundItems: boolean;
      stamp: MarketplaceBoundInvoiceVersionStampBridge | null;
    } | null | undefined>;
    const raw = await fn(conn, tenant, input);
    if (!raw) {
      return { hasBoundItems: false, stamp: null };
    }
    return {
      hasBoundItems: Boolean(raw.hasBoundItems),
      stamp: raw.stamp ?? null,
    };
  } catch (error) {
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === '42P01' || pgCode === '42703') {
      return { hasBoundItems: false, stamp: null };
    }
    throw error;
  }
}

/**
 * Finalization-time version recheck bridge for `finalizeInvoiceWithKnex`.
 *
 * Returns an inert pass-through (`ok: true, blocked: false, hasBoundItems: false`)
 * on CE builds, pre-S8 schemas (`42P01`/`42703`), or unbound invoices — with
 * zero marketplace DB queries in CE. Unexpected errors (e.g. `TypeError`)
 * propagate cleanly so the finalization guard never fails open.
 */
export async function verifyInvoiceMarketplaceFinalizationBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
    readonly invoice?: Record<string, unknown> | null;
    readonly expectedVersion?: MarketplaceFinalizationVersionExpectationBridge | null;
    readonly asOfNow?: Date | string;
  }
): Promise<MarketplaceFinalizationCheckBridgeResult> {
  if (!isEnterpriseMarketplaceBuild()) {
    return INERT_FINALIZATION_CHECK_RESULT;
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return INERT_FINALIZATION_CHECK_RESULT;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.verifyInvoiceMarketplaceFinalization !== 'function') {
    return INERT_FINALIZATION_CHECK_RESULT;
  }

  // Avoid poisoning an active PostgreSQL transaction with 42P01 on pre-S8 schemas.
  if (typeof (conn as Knex).schema?.hasTable === 'function') {
    const hasBindingsTable = await (conn as Knex).schema.hasTable(
      'marketplace_contract_item_bindings'
    );
    if (!hasBindingsTable) {
      return INERT_FINALIZATION_CHECK_RESULT;
    }
  }

  try {
    const fn = mod.verifyInvoiceMarketplaceFinalization as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: {
        invoiceId: string;
        invoice?: Record<string, unknown> | null;
        expectedVersion?: MarketplaceFinalizationVersionExpectationBridge | null;
        asOfNow?: Date | string;
      }
    ) => Promise<MarketplaceFinalizationCheckBridgeResult | null | undefined>;
    const raw = await fn(conn, tenant, input);
    if (!raw || typeof raw.blocked !== 'boolean') {
      return INERT_FINALIZATION_CHECK_RESULT;
    }
    return raw;
  } catch (error) {
    const pgCode = (error as { code?: string } | null)?.code;
    if (pgCode === '42P01' || pgCode === '42703') {
      return INERT_FINALIZATION_CHECK_RESULT;
    }
    throw error;
  }
}
