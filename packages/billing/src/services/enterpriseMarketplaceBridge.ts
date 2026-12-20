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
import type { IMarketplaceBillingHold, WasmInvoiceLicenseBreakdownSegment } from '@alga-psa/types';
import type { CountryDateFormat } from '@alga-psa/core/i18n/countryDateFormat';
import {
  isFeatureFlagEnabled,
  resolveFlagTargeting,
  type FeatureFlagContext,
} from '@alga-psa/core/features';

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
 * Errors that safely degrade a dark marketplace bridge to its inert fallback:
 * missing additive EE tables/columns (`42P01`/`42703`) or the CE `@enterprise`
 * stub raising `edition_unavailable` when `EDITION` is toggled at runtime in a
 * process wired to CE module aliases (`packages/ee`).
 */
function isInertMarketplaceBridgeError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === '42P01' || code === '42703' || code === 'edition_unavailable';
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
    if (isInertMarketplaceBridgeError(error)) {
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
    if (isInertMarketplaceBridgeError(error)) {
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
    if (isInertMarketplaceBridgeError(error)) {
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
    if (isInertMarketplaceBridgeError(error)) {
      return INERT_FINALIZATION_CHECK_RESULT;
    }
    throw error;
  }
}

// ── Invoice Licence Evidence Snapshots & Read Projections Bridge (S12 F026/F027) ─

export interface MarketplaceInvoiceEvidenceActorBridge {
  readonly user_id: string;
  readonly tenant?: string | null;
  readonly user_type?: string | null;
  readonly contact_id?: string | null;
  readonly clientId?: string | null;
}

export interface MarketplaceClientSafeInvoiceEvidenceSegmentBridge {
  readonly productName: string;
  readonly productSku: string | null;
  readonly unitOfMeasure: string;
  readonly lineDescription: string;
  readonly segmentStart: string;
  readonly segmentEnd: string;
  readonly quantity: string;
  readonly isProrated: boolean;
  readonly coveredDays: number | null;
  readonly periodDays: number | null;
  readonly segmentKind: 'recurring' | 'contract_change';
  readonly sellUnitRateMinorUnits: number;
  readonly sellNetAmountMinorUnits: number;
  readonly currencyCode: string;
}

export interface MarketplaceClientSafeInvoiceEvidenceSnapshotBridge {
  readonly invoiceId: string;
  readonly invoiceNumber: string | null;
  readonly currencyCode: string;
  readonly billingPeriodStart: string | null;
  readonly billingPeriodEnd: string | null;
  readonly finalizedAt: string | null;
  readonly segments: readonly MarketplaceClientSafeInvoiceEvidenceSegmentBridge[];
}

export interface CaptureDraftInvoiceMarketplaceEvidenceSnapshotBridgeResult {
  readonly action: 'captured' | 'refreshed' | 'skipped_unbound' | 'preserved_finalized';
  readonly snapshot: Record<string, unknown> | null;
}

export interface FinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult {
  readonly action: 'finalized' | 'already_finalized' | 'skipped_unbound';
  readonly snapshot: Record<string, unknown> | null;
}

export interface UnfinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult {
  readonly action: 'reopened' | 'already_draft' | 'skipped_unbound';
  readonly snapshot: Record<string, unknown> | null;
}

const INERT_CAPTURE_SNAPSHOT_RESULT: CaptureDraftInvoiceMarketplaceEvidenceSnapshotBridgeResult =
  Object.freeze({
    action: 'skipped_unbound',
    snapshot: null,
  });

const INERT_FINALIZE_SNAPSHOT_RESULT: FinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult =
  Object.freeze({
    action: 'skipped_unbound',
    snapshot: null,
  });

const INERT_UNFINALIZE_SNAPSHOT_RESULT: UnfinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult =
  Object.freeze({
    action: 'skipped_unbound',
    snapshot: null,
  });

async function hasSnapshotTables(
  conn: Knex | Knex.Transaction
): Promise<boolean> {
  if (typeof (conn as Knex).schema?.hasTable !== 'function') {
    return true;
  }
  const hasSnapshots = await (conn as Knex).schema.hasTable(
    'marketplace_invoice_evidence_snapshots'
  );
  if (!hasSnapshots) return false;
  return (conn as Knex).schema.hasTable('marketplace_contract_item_bindings');
}

/**
 * Capture or refresh a draft marketplace invoice licence evidence snapshot
 * inside invoice generation or editable draft recalculation (`F026`, slice S12).
 *
 * Performs 0 SQL statements and 0 locks on CE builds, degrades cleanly on
 * pre-S12/pre-S8 schemas via `hasTable` / `42P01`, and propagates unexpected
 * errors (including `TypeError`).
 */
export async function captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
    readonly invoice?: Record<string, unknown> | null;
    readonly capturedBy?: string | null;
  }
): Promise<CaptureDraftInvoiceMarketplaceEvidenceSnapshotBridgeResult> {
  if (!isEnterpriseMarketplaceBuild()) {
    return INERT_CAPTURE_SNAPSHOT_RESULT;
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return INERT_CAPTURE_SNAPSHOT_RESULT;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.captureDraftInvoiceEvidenceSnapshot !== 'function') {
    return INERT_CAPTURE_SNAPSHOT_RESULT;
  }

  if (!(await hasSnapshotTables(conn))) {
    return INERT_CAPTURE_SNAPSHOT_RESULT;
  }

  try {
    const fn = mod.captureDraftInvoiceEvidenceSnapshot as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: {
        invoiceId: string;
        invoice?: Record<string, unknown> | null;
        capturedBy?: string | null;
      }
    ) => Promise<CaptureDraftInvoiceMarketplaceEvidenceSnapshotBridgeResult | null | undefined>;
    const raw = await fn(conn, tenant, input);
    return raw ?? INERT_CAPTURE_SNAPSHOT_RESULT;
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return INERT_CAPTURE_SNAPSHOT_RESULT;
    }
    throw error;
  }
}

/**
 * Seal a marketplace invoice licence evidence snapshot as immutable during
 * `finalizeInvoiceWithKnex` (`F026`, slice S12).
 *
 * Performs 0 SQL statements and 0 locks on CE builds, degrades cleanly on
 * pre-S12/pre-S8 schemas, and propagates unexpected errors (including
 * `TypeError`).
 */
export async function finalizeInvoiceMarketplaceEvidenceSnapshotBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
    readonly invoice?: Record<string, unknown> | null;
    readonly finalizedAt?: Date | string | null;
    readonly finalizedBy?: string | null;
    readonly verifiedStamp?: MarketplaceBoundInvoiceVersionStampBridge | null;
  }
): Promise<FinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult> {
  if (!isEnterpriseMarketplaceBuild()) {
    return INERT_FINALIZE_SNAPSHOT_RESULT;
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return INERT_FINALIZE_SNAPSHOT_RESULT;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.finalizeInvoiceEvidenceSnapshot !== 'function') {
    return INERT_FINALIZE_SNAPSHOT_RESULT;
  }

  if (!(await hasSnapshotTables(conn))) {
    return INERT_FINALIZE_SNAPSHOT_RESULT;
  }

  try {
    const fn = mod.finalizeInvoiceEvidenceSnapshot as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: {
        invoiceId: string;
        invoice?: Record<string, unknown> | null;
        finalizedAt?: Date | string | null;
        finalizedBy?: string | null;
        verifiedStamp?: MarketplaceBoundInvoiceVersionStampBridge | null;
      }
    ) => Promise<FinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult | null | undefined>;
    const raw = await fn(conn, tenant, input);
    return raw ?? INERT_FINALIZE_SNAPSHOT_RESULT;
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return INERT_FINALIZE_SNAPSHOT_RESULT;
    }
    throw error;
  }
}

/**
 * Unlock (unseal back to `'draft'`) a saved marketplace invoice licence
 * evidence snapshot inside `unfinalizeInvoice`'s transaction (`F026`, slice S12).
 *
 * Performs 0 SQL statements and 0 locks on CE builds, short-circuits via
 * `schema.hasTable` on pre-S12 schemas, degrades cleanly on `42P01`/`42703`,
 * and propagates unexpected errors (`TypeError`, `snapshot_immutable`, etc.)
 * so failures abort the enclosing transaction.
 */
export async function unfinalizeInvoiceMarketplaceEvidenceSnapshotBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
  }
): Promise<UnfinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult> {
  if (!isEnterpriseMarketplaceBuild()) {
    return INERT_UNFINALIZE_SNAPSHOT_RESULT;
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return INERT_UNFINALIZE_SNAPSHOT_RESULT;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.unfinalizeInvoiceEvidenceSnapshot !== 'function') {
    return INERT_UNFINALIZE_SNAPSHOT_RESULT;
  }

  if (typeof (conn as Knex).schema?.hasTable === 'function') {
    const hasSnapshots = await (conn as Knex).schema.hasTable(
      'marketplace_invoice_evidence_snapshots'
    );
    if (!hasSnapshots) {
      return INERT_UNFINALIZE_SNAPSHOT_RESULT;
    }
  }

  try {
    const fn = mod.unfinalizeInvoiceEvidenceSnapshot as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: { invoiceId: string }
    ) => Promise<UnfinalizeInvoiceMarketplaceEvidenceSnapshotBridgeResult | null | undefined>;
    const raw = await fn(conn, tenant, input);
    return raw ?? INERT_UNFINALIZE_SNAPSHOT_RESULT;
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return INERT_UNFINALIZE_SNAPSHOT_RESULT;
    }
    throw error;
  }
}

/**
 * Delete draft snapshot rows before deleting an editable draft invoice
 * (`deleteInvoiceWithKnex`), preserving restrictive composite FKs on
 * `(tenant, invoice_id)`. Inert (0 SQL) on CE builds and pre-S12 schemas.
 */
export async function deleteDraftInvoiceMarketplaceEvidenceSnapshotBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  invoiceId: string
): Promise<{ readonly deleted: boolean }> {
  if (!isEnterpriseMarketplaceBuild()) {
    return { deleted: false };
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return { deleted: false };
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.deleteDraftInvoiceEvidenceSnapshot !== 'function') {
    return { deleted: false };
  }

  if (typeof (conn as Knex).schema?.hasTable === 'function') {
    const hasSnapshots = await (conn as Knex).schema.hasTable(
      'marketplace_invoice_evidence_snapshots'
    );
    if (!hasSnapshots) {
      return { deleted: false };
    }
  }

  try {
    const fn = mod.deleteDraftInvoiceEvidenceSnapshot as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      id: string
    ) => Promise<{ readonly deleted: boolean } | null | undefined>;
    const raw = await fn(conn, tenant, invoiceId);
    return raw ?? { deleted: false };
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return { deleted: false };
    }
    throw error;
  }
}

/**
 * Dark CE-safe authorized read bridge for the internal invoice evidence
 * snapshot projection (`F027`, slice S12). Returns `null` on CE builds,
 * pre-S12 schemas, or unbound invoices. Authorization failures and unexpected
 * errors (including `TypeError`) propagate cleanly.
 */
export async function readInternalInvoiceMarketplaceEvidenceSnapshotBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
    readonly user: MarketplaceInvoiceEvidenceActorBridge;
  }
): Promise<Record<string, unknown> | null> {
  if (!isEnterpriseMarketplaceBuild()) {
    return null;
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return null;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.readInternalInvoiceEvidenceSnapshot !== 'function') {
    return null;
  }

  if (typeof (conn as Knex).schema?.hasTable === 'function') {
    const hasSnapshots = await (conn as Knex).schema.hasTable(
      'marketplace_invoice_evidence_snapshots'
    );
    if (!hasSnapshots) {
      return null;
    }
  }

  try {
    const fn = mod.readInternalInvoiceEvidenceSnapshot as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: {
        invoiceId: string;
        user: MarketplaceInvoiceEvidenceActorBridge;
      }
    ) => Promise<Record<string, unknown> | null | undefined>;
    return (await fn(conn, tenant, input)) ?? null;
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Dark CE-safe authorized read bridge for the strict allowlist client-safe
 * invoice evidence snapshot projection (`F027`, slice S12; ready for S18 PDF
 * and portal rendering). Returns `null` on CE builds, pre-S12 schemas, or
 * unbound invoices. Authorization failures and unexpected errors propagate.
 */
export async function readClientSafeInvoiceMarketplaceEvidenceSnapshotBridge(
  conn: Knex | Knex.Transaction | null | undefined,
  tenant: string | null | undefined,
  input: {
    readonly invoiceId: string;
    readonly user: MarketplaceInvoiceEvidenceActorBridge;
    readonly allowDraftPreviewForInternal?: boolean;
  }
): Promise<MarketplaceClientSafeInvoiceEvidenceSnapshotBridge | null> {
  if (!isEnterpriseMarketplaceBuild()) {
    return null;
  }
  if (!tenant || !conn || typeof conn !== 'function') {
    return null;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.readClientSafeInvoiceEvidenceSnapshot !== 'function') {
    return null;
  }

  if (typeof (conn as Knex).schema?.hasTable === 'function') {
    const hasSnapshots = await (conn as Knex).schema.hasTable(
      'marketplace_invoice_evidence_snapshots'
    );
    if (!hasSnapshots) {
      return null;
    }
  }

  try {
    const fn = mod.readClientSafeInvoiceEvidenceSnapshot as (
      db: Knex | Knex.Transaction,
      tenantId: string,
      params: {
        invoiceId: string;
        user: MarketplaceInvoiceEvidenceActorBridge;
        allowDraftPreviewForInternal?: boolean;
      }
    ) => Promise<MarketplaceClientSafeInvoiceEvidenceSnapshotBridge | null | undefined>;
    return (await fn(conn, tenant, input)) ?? null;
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return null;
    }
    throw error;
  }
}

// ── Feature Flag Gating & Customer-Safe Licence Breakdown Presentation Bridge (S18 F036) ─

export const MARKETPLACE_CORE_FEATURE_FLAG = 'marketplace-core' as const;

const FLAG_TRUE_VALUES = new Set(['true', '1', 'yes', 'on']);
const FLAG_FALSE_VALUES = new Set(['false', '0', 'no', 'off']);

function parseForcedMarketplaceFlagBoolean(
  flagKey: string,
  env: NodeJS.ProcessEnv = process.env
): boolean | null {
  const raw = env.NEXT_PUBLIC_FORCE_FEATURE_FLAGS;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return null;
  }
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    if (key !== flagKey) continue;
    const value = trimmed.slice(idx + 1).trim().toLowerCase();
    if (FLAG_TRUE_VALUES.has(value)) return true;
    if (FLAG_FALSE_VALUES.has(value)) return false;
  }
  return null;
}

function marketplaceFeatureFlagsAreGloballyDisabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const serverRaw = env.DISABLE_FEATURE_FLAGS;
  const publicRaw = env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
  return (
    (typeof serverRaw === 'string' && FLAG_TRUE_VALUES.has(serverRaw.toLowerCase())) ||
    (typeof publicRaw === 'string' && FLAG_TRUE_VALUES.has(publicRaw.toLowerCase()))
  );
}

/**
 * Evaluate whether `marketplace-core` is enabled server-side.
 *
 * Precedence (matching `ee/packages/workflows/src/lib/featureGatedEvents.ts`):
 *   1. `FEATURE_FLAG_TENANTS__MARKETPLACE_CORE` (`resolveFlagTargeting`)
 *   2. `DISABLE_FEATURE_FLAGS` / `NEXT_PUBLIC_DISABLE_FEATURE_FLAGS`
 *   3. `NEXT_PUBLIC_FORCE_FEATURE_FLAGS=marketplace-core:true|false`
 *   4. `isFeatureFlagEnabled('marketplace-core', context)` (fails closed to `false`)
 */
export async function isMarketplaceCoreFlagEnabled(
  context: FeatureFlagContext = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  try {
    const targeted = resolveFlagTargeting(
      MARKETPLACE_CORE_FEATURE_FLAG,
      context.tenantId,
      env
    );
    if (targeted !== null) {
      return targeted;
    }

    if (marketplaceFeatureFlagsAreGloballyDisabled(env)) {
      return true;
    }

    const forced = parseForcedMarketplaceFlagBoolean(MARKETPLACE_CORE_FEATURE_FLAG, env);
    if (forced !== null) {
      return forced;
    }

    return await isFeatureFlagEnabled(MARKETPLACE_CORE_FEATURE_FLAG, context);
  } catch {
    return false;
  }
}

export type InvoiceLicenceBreakdownLabelTranslatorBridge = (
  key: string,
  options: { defaultValue: string; [key: string]: unknown }
) => string;

export interface InvoiceLicenceBreakdownRenderOptionsBridge {
  readonly locale?: string;
  readonly dateFormat?: CountryDateFormat;
  readonly t?: InvoiceLicenceBreakdownLabelTranslatorBridge;
}

/**
 * CE-safe bridge to map a saved S12 client-safe invoice evidence snapshot into
 * customer-safe template rows (`WasmInvoiceViewModel.licenseBreakdown`).
 * Returns `[]` on CE builds or when the snapshot is empty/unavailable.
 */
export async function buildInvoiceLicenceBreakdownTemplateRowsBridge(
  snapshot: MarketplaceClientSafeInvoiceEvidenceSnapshotBridge | null | undefined,
  options: InvoiceLicenceBreakdownRenderOptionsBridge = {}
): Promise<WasmInvoiceLicenseBreakdownSegment[]> {
  if (!isEnterpriseMarketplaceBuild()) {
    return [];
  }
  if (!snapshot || !Array.isArray(snapshot.segments) || snapshot.segments.length === 0) {
    return [];
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.buildInvoiceLicenceBreakdownTemplateRowsPure !== 'function') {
    return [];
  }

  try {
    const fn = mod.buildInvoiceLicenceBreakdownTemplateRowsPure as (
      snap: MarketplaceClientSafeInvoiceEvidenceSnapshotBridge,
      opts: InvoiceLicenceBreakdownRenderOptionsBridge
    ) => WasmInvoiceLicenseBreakdownSegment[];
    const rows = fn(snapshot, options);
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * CE-safe bridge to render the localized, print-ready customer-safe Licence
 * Breakdown HTML appendix from a saved S12 snapshot. Returns `null` on CE
 * builds or when the snapshot has no segments.
 */
export async function renderInvoiceLicenceBreakdownAppendixHtmlBridge(
  snapshot: MarketplaceClientSafeInvoiceEvidenceSnapshotBridge | null | undefined,
  options: InvoiceLicenceBreakdownRenderOptionsBridge = {}
): Promise<string | null> {
  if (!isEnterpriseMarketplaceBuild()) {
    return null;
  }
  if (!snapshot || !Array.isArray(snapshot.segments) || snapshot.segments.length === 0) {
    return null;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.renderInvoiceLicenceBreakdownAppendixHtml !== 'function') {
    return null;
  }

  try {
    const fn = mod.renderInvoiceLicenceBreakdownAppendixHtml as (
      snap: MarketplaceClientSafeInvoiceEvidenceSnapshotBridge,
      opts: InvoiceLicenceBreakdownRenderOptionsBridge
    ) => string | null;
    return fn(snapshot, options) ?? null;
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * CE-safe bridge to insert the Licence Breakdown appendix HTML before `</body>`
 * (or append to an HTML fragment). Returns `htmlDocument` unchanged on CE builds
 * or when `appendixHtml` is empty.
 */
export async function appendLicenceBreakdownAppendixToHtmlDocumentBridge(
  htmlDocument: string,
  appendixHtml: string | null | undefined
): Promise<string> {
  if (!isEnterpriseMarketplaceBuild() || !appendixHtml) {
    return htmlDocument;
  }

  const mod = await loadEnterpriseMarketplaceModule();
  if (!mod || typeof mod.appendLicenceBreakdownAppendixToHtmlDocument !== 'function') {
    return htmlDocument;
  }

  try {
    const fn = mod.appendLicenceBreakdownAppendixToHtmlDocument as (
      doc: string,
      block: string
    ) => string;
    return fn(htmlDocument, appendixHtml);
  } catch (error) {
    if (isInertMarketplaceBridgeError(error)) {
      return htmlDocument;
    }
    throw error;
  }
}
