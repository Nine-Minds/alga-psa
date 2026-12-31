import { fixedLineRepairDeferral, inEffectForPeriod, repairFirstPeriodStart } from '@alga-psa/shared/billingClients/repairCutover';
import { billsOrdinaryUsage, isUsagePoolOnly, selectHourlyMemberIds, selectMeteredMemberIds, selectUsageConfigurations } from '../contractLineServiceConfigPolicy';
import { loadClientBillingBusinessHoursSchedule } from "@alga-psa/shared/billingClients/bucketUsageService";
import { blockOwnerAtDate } from "@alga-psa/shared/billingClients/hourBlockService";
import { resolveInvoiceDiscounts } from './resolveInvoiceDiscounts';
import { applyProjectCapAdjustments } from './domain/projectCapAdjustments';
import { capAppliesToInvoiceCurrency, resolveInvoiceCurrency } from './compute/projectCapMath';
import { resolveUsageMeasurementRevision } from './usageMeasurementTransitions';
import {
  DEFAULT_BILLING_CURRENCY,
  getEffectiveTenantDefaultCurrency,
} from '../catalog/tenantDefaultCurrency';
import { Knex } from "knex";
import {
  calculateContractBilling,
  applyCanonicalLiveBillingResult,
  type UnpricedContractBillingObligation,
} from "./domain";
import {
  type LoadedContractChargeObligation,
  normalizeResolvedContractCharge,
} from "./domain/calculateContractCharge";
import { createTenantKnex, tenantDb, withTransaction } from "@alga-psa/db";
import { commercialTimeEntrySql } from "@alga-psa/types";
import { ensureUtcMidnightIsoDate, normalizeAnchorSettingsForCycle } from "@alga-psa/shared/billingClients/billingCycleAnchors";
import type { CadenceAdvanceRule } from "@alga-psa/shared/billingClients/cadenceBoundaryAdvance";
import { resolvePrepaidBlockBusinessDate, toDateOnly as toPrepaidBlockDateOnly } from "../prepaidBlockDates";
import {
  IBillingPeriod,
  IBillingResult,
  IBillingCharge,
  IClientContractLine,
  IBucketUsage,
  IBucketCharge,
  IDiscount,
  IAdjustment,
  IUsageBasedCharge,
  ITimeBasedCharge,
  IFixedPriceCharge,
  IProductCharge,
  ILicenseCharge,
  IHourBlockCharge,
  IProjectBillingConfig,
  IProjectBillingScheduleEntry,
  IProjectPhaseRateOverride,
  IProjectBillingCapUsage,
  IProjectMilestoneCharge,
  IProjectDepositCharge,
  IProject,
  IClientContractLineCycle,
  IRecurringServicePeriod,
  IRecurringServicePeriodRecord,
  IUsageServicePeriodStatus,
  IMarketplaceBillingHold,
  FixedLineBlockerCode,
  BillingCycleType,
  DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES,
  RECURRING_RANGE_SEMANTICS,
} from "@alga-psa/types";
import {
  IContractLineServiceConfiguration,
  IContractLineServiceFixedConfig,
  IContractLineServiceHourlyConfig,
  IContractLineServiceUsageConfig,
  IContractLineServiceBucketConfig,
  IContractLineServiceRateTier,
} from "@alga-psa/types";
// Use the Temporal polyfill for all date arithmetic and plain‐date handling
import { Temporal } from "@js-temporal/polyfill";
import type {
  ISO8601String,
  IClient,
  IRecurringObligationRef,
} from "@alga-psa/types";
import {
  toPlainDate,
  toISODate,
  toISOTimestamp,
  toCalendarDateString,
  getCurrencySymbol,
} from "@alga-psa/core";
import { getClientDefaultTaxRegionCode as getClientDefaultTaxRegionCodeShared } from "@alga-psa/shared/billingClients";
import {
  isAdvanceTimingAllowedForLineType,
  resolveEffectiveBillingTiming,
  streamForChargeFamily,
  type RecurringChargeStream,
} from "@alga-psa/shared/billingClients/contractLineTimingRule";
import {
  ambiguousTicketProjectLinksQuery,
  ticketProjectAttributionJoin,
  ticketProjectIdExpression,
} from "@alga-psa/shared/billingClients/ticketProjectAttribution";
import {
  calculateServicePeriodCoverage,
  resolveCadenceOwner,
  resolveRecurringSettlementsForInvoiceWindow,
} from "@alga-psa/shared/billingClients/recurringTiming";
import {
  generateAnnualContractCadenceServicePeriods,
  generateMonthlyContractCadenceServicePeriods,
  generateQuarterlyContractCadenceServicePeriods,
  generateSemiAnnualContractCadenceServicePeriods,
  resolveContractCadenceAnchorDate,
  resolveContractCadenceInvoiceWindowForServicePeriod,
} from "@alga-psa/shared/billingClients/contractCadenceServicePeriods";
// Removed TaxService import as it's no longer directly used here
// Import necessary functions from invoiceService
import {
  calculateAndDistributeTax,
  reconcileInvoiceAdjustmentTransaction,
  getClientDetails,
} from "../../services/invoiceService";
import { calculateTaxAfterCommit } from "../tax-provider/calculateAfterCommit";
import { v4 as uuidv4 } from "uuid";
import ContractLineFixedConfig from "../../models/contractLineFixedConfig"; // Added import for new model
import contractLine from "../../models/contractLine";
import service from "../../models/service";
import { TaxService } from "../../services/taxService";
import {
  isFixedLineUnpriceable,
  hasUnitPricedFixedMembers,
  buildChargeComputeTaxContext,
  buildTimeEntryWorkItemSnapshot,
  resolveAfterHoursTerms,
  type ChargeComputeClient,
  type ChargeComputeTaxContext,
  type LoadedChargeTaxRate,
  type LoadedProfileTaxIdentity,
  type UsageServiceConfigEntry,
  type HourlyServiceConfigEntry,
} from "./compute";
import {
  resolveChargeProfile,
  resolveChargeProfileFor,
  type ChargeProfileAssignments,
} from "./billingProfileResolution";
import {
  DatabaseChargeSource,
  loadConfiguredServicesByLine,
  type ConfiguredService,
  orderChargesForInvoice,
  resolveContractLineChargesWithDiagnostics,
  type ChargeFamily,
  type ContractObligationSink,
  type HourBlockDrawSupplyRow,
  type PrepaidCoverageRow,
  type PooledTimeExclusion,
  type CadencePrepaidBlockSupply,
  type PrepaidBlockIssuanceSupply,
  type ResolvedLineCharge,
} from "./chargeResolution";

import {
  PERIOD_VALUE_FAMILIES,
  PERIOD_VALUE_TAX_CONTEXT,
  projectLinePeriodValues,
} from "./chargeResolution/projectRecurringPeriodValue";
import type { ClientCadenceValueProjectionInput } from "@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration";
import type { ClientCadenceLineValue } from "@alga-psa/shared/billingClients/clientCadencePeriodValue";

import { getClientDefaultBillingProfileId } from "./billingProfileLookup";
import { BILLABLE_TICKET_MATERIAL_MODE } from "./ticketMaterialBilling";
import { listSeparatelyBillingProfiles } from "@alga-psa/shared/billingClients/billingProfileSettings";
import { loadLineCycleOverrides } from "@alga-psa/shared/billingClients/billingProfileCadence";
import {
  normalizeRecurringBoundary,
  resolveRecurringUnitBaseline,
  selectEffectiveRecurringUnitPricing,
  toRecurringUnitRevisionCandidate,
} from "@alga-psa/shared/billingClients/recurringUnitPricing";
import {
  isUnresolvedPriceBookUnitRate,
  isScheduledUnitRateValid,
  resolveMemberRate,
} from "@alga-psa/shared/billingClients/resolveFixedLineRate";
import { whereLiveRecurringContractLine } from "@alga-psa/shared/billingClients/liveClientCadenceRecurringLine";
import {
  loadPrepaidBlockPriceTerms,
  loadPrepaidBlockPriceTermsForLine,
} from "@alga-psa/shared/billingClients/prepaidBlockPrice";
import {
  buildContractLineAttributionDecision,
  resolveDeterministicContractLineSelection,
  type ContractLineSelectionReason,
} from "../contractLineDisambiguation.shared";
import { ClientContractServiceConfigurationService } from "../../services/clientContractServiceConfigurationService";
import {
  computeDepositReconciliation,
  computeEntryAmounts,
} from "../../services/projectBillingService";
import {
  normalizeProjectBillingCapUsage,
  normalizeProjectBillingConfig,
  normalizeProjectBillingScheduleEntry,
  normalizeProjectPhaseRateOverride,
} from "../../models/projectBillingModelUtils";
import { isProjectMaterialEligible } from "@alga-psa/inventory/lib";
import {
  findServicesWithForeignPrimaryPrice,
  joinEffectiveServicePrice,
} from "./pricing/joinEffectiveServicePrice";
import { joinPriceBookCreatedCatalogItems } from "../catalog/publishedPriceBookRows";
import { resolveContractLineBillingWindow } from "./contractLineWindow";
import { findWindow, loadCarriedForwardWindows } from "./lateHourlyTime";
import {
  contractAdjustmentDateOnly,
  reconcileContractChangeAdjustmentsForInvoice,
  releaseOrphanedContractAdjustments,
  resolveContractChangeChargesForWindow,
  type ContractChangeLedgerRow,
} from "./reconcileContractChangeAdjustments";
import { describeContractChange } from "./contractChangeDescription";
import { reconcileAutomaticInvoiceAdjustments } from "./reconcileAutomaticInvoiceDiscounts";
import { lockTenantBilling } from "./billingMutationLock";
import {
  findInvoiceAccountingMapping,
  findInvoiceExportInProgress,
} from "../../services/accountingSync/invoiceExportGuards";
import {
  captureDraftInvoiceMarketplaceEvidenceSnapshotBridge,
  evaluateClientMarketplaceBillingHolds,
} from "../../services/enterpriseMarketplaceBridge";
// Workflow imports removed as event emission is moved back to the calling action

type ResolvedRecurringChargeTiming = {
  servicePeriodRecordId: string | null;
  duePosition: "arrears" | "advance";
  servicePeriodStart: ISO8601String;
  servicePeriodEnd: ISO8601String;
  servicePeriodStartExclusive: ISO8601String;
  servicePeriodEndExclusive: ISO8601String;
  coverageRatio: number;
};

/** One line's due timing per recurring stream (absent stream: not due). */
type RecurringStreamTimings = Partial<
  Record<RecurringChargeStream, ResolvedRecurringChargeTiming>
>;

/** Keyed by line id, then stream: timing is resolved per (line, stream). */
type RecurringChargeTimingSelections = Record<string, RecurringStreamTimings>;

type CalculateBillingOptions = {
  recurringTimingSelections?: RecurringChargeTimingSelections;
  recurringTimingSelectionSource?: "derived" | "persisted";
  nonContractSelection?: {
    include: boolean;
    timeEntryIds?: string[];
    usageRecordIds?: string[];
  };
  /**
   * Scheduled Prepaid Block issuances selected for this invoice
   * (`schedule:{tenant}:prepaid_block:{issuanceId}` selector keys). Each one
   * becomes an up-front `prepaid_block` charge.
   */
  prepaidBlockSelection?: {
    issuanceIds: string[];
  };
  projectTarget?: {
    projectId: string;
    entryIds?: string[];
    projectClosed?: boolean;
    materialMode?: "project_invoice" | "separate_invoice";
    selectedMaterialIds?: string[];
  };
};

type ProjectBillingConfigWithProject = IProjectBillingConfig & {
  project_name: string;
  project_number: string;
};

type ProjectBillingTarget = Pick<
  IProject,
  "project_id" | "client_id" | "start_date" | "created_at" | "is_closed"
>;

type ProjectPhaseRateOverrideWithService = IProjectPhaseRateOverride & {
  override_service_name: string | null;
  override_tax_rate_id: string | null;
  override_default_rate: number | null;
};

type ProjectBillingContext = {
  configs: ProjectBillingConfigWithProject[];
  configsById: Map<string, ProjectBillingConfigWithProject>;
  configsByProjectId: Map<string, ProjectBillingConfigWithProject>;
  entriesByConfigId: Map<string, IProjectBillingScheduleEntry[]>;
  computedAmountsByEntryId: Map<string, number>;
  phaseNamesByEntryId: Map<string, string | null>;
  overridesByPhaseId: Map<string, ProjectPhaseRateOverrideWithService[]>;
  capUsageByConfigId: Map<string, IProjectBillingCapUsage>;
};

export type { ProjectCapThresholdCrossing } from './domain/projectCapAdjustments';
import type { ProjectCapThresholdCrossing } from './domain/projectCapAdjustments';
// L6a1/T0-2 seam stand-in (timeEntryWorkContext): contributed work context for time whose work item is not a native ticket/task.
import {
  activeTimeEntryWorkContributors,
  joinContributedTimeEntryWork,
  CONTRIBUTED_WORK_ALIAS,
} from './timeEntryWorkContext';

/** L6a1/T0-2 seam stand-in: retained source evidence for contributed (shared) work, selected only when a contributor serves the tenant. */
function contributedSourceSelects(knex: Knex) {
  return [
    knex.raw(`${CONTRIBUTED_WORK_ALIAS}.source_tenant as work_source_tenant`),
    knex.raw(`${CONTRIBUTED_WORK_ALIAS}.source_kind as work_source_kind`),
    knex.raw(`${CONTRIBUTED_WORK_ALIAS}.source_id as work_source_id`),
    knex.raw(`${CONTRIBUTED_WORK_ALIAS}.relationship_id as work_relationship_id`),
  ];
}


export type ProjectBillingEngineResult = IBillingResult & {
  error?: string;
  projectCapThresholdCrossings?: ProjectCapThresholdCrossing[];
  warnings?: string[];
};

type ProjectScheduleCharge = (
  | IProjectMilestoneCharge
  | IProjectDepositCharge
) & {
  project_name: string;
  project_number: string;
  phase_name: string | null;
  project_billing_config_id: string;
  deposit_treatment: IProjectBillingConfig["deposit_treatment"];
};

type PersistedRecurringTimingSelectionRecord = Pick<
  IRecurringServicePeriodRecord,
  | "recordId"
  | "sourceObligation"
  | "cadenceOwner"
  | "duePosition"
  | "servicePeriod"
  | "activityWindow"
  | "timingMetadata"
>;

type ContractCadenceGenerator =
  typeof generateMonthlyContractCadenceServicePeriods;

const RECURRING_TIMING_ROLLOUT_GUARD_PREFIX =
  "Recurring timing rollout guard blocked mixed legacy/canonical timing state";

/**
 * Raised when generation is asked to bill items that a contract covers but
 * whose contract line could not be chosen, and for which nobody has accepted
 * catalog pricing (F139). Carries the offending records so the caller can turn
 * it into an actionable message rather than a generic failure.
 */
export class UnresolvedCatalogPricingError extends Error {
  readonly items: Array<{
    kind: "time_entry" | "usage_record";
    id: string;
    label: string;
  }>;

  constructor(
    message: string,
    items: Array<{
      kind: "time_entry" | "usage_record";
      id: string;
      label: string;
    }>,
  ) {
    super(message);
    this.name = "UnresolvedCatalogPricingError";
    this.items = items;
  }
}

/**
 * Window-independent load inputs for one fixed contract line: the same rows are
 * valid for every invoice window the line is priced in.
 */
type FixedChargeLineStaticInputs = {
  contractLineDetails: any;
  planServices: any[];
  fallbackService: any | null;
  /** planServices is empty because every member is a product/license. */
  hasProductMembers: boolean;
  /**
   * First day the line's repaired configuration bills, when the line has no
   * billable service for this period solely because that is later
   * (`fixedLineRepairDeferral`). The fee is then skipped, not refused.
   */
  repairDeferredFrom: string | null;
  /**
   * True when no base rate resolves from any source for this service period
   * and currency (see computeFixedCharges' base-rate resolution).
   */
  unpriceable: boolean;
};

/**
 * Per-request cache of fixed-line inputs for a line, price date, and currency.
 */
export type FixedChargePreviewSession = Map<
  string,
  FixedChargeLineStaticInputs
>;

export const createFixedChargePreviewSession = (): FixedChargePreviewSession =>
  new Map();

/** Everything calculateFixedPriceCharges would otherwise query per line. */
type PreloadedFixedChargeInputs = FixedChargeLineStaticInputs & {
  client: IClient;
  /** Schedules for the line's contract, ordered by effective_date desc. */
  pricingSchedules: any[];
  taxContext: ChargeComputeTaxContext;
};

const normalizeScheduleDate = (value: unknown): string | null => {
  if (value === null || value === undefined) {
    return null;
  }
  try {
    return toCalendarDateString(value as Date | string) as string | null;
  } catch {
    return null;
  }
};

/**
 * In-memory equivalent of the per-line active-pricing-schedule query:
 * [start, end) overlap against the service period, newest effective_date first.
 */
const selectActivePricingSchedule = (
  schedules: any[],
  servicePeriodStartExclusive: ISO8601String,
  servicePeriodEndExclusive: ISO8601String,
  contractLineId?: string | null,
): any | undefined => {
  const candidates = schedules.filter((schedule) => {
    // A line-scoped schedule applies only to its line; contract-wide (NULL)
    // applies to all of them. Mirrors the resolver's selection.
    if (contractLineId !== undefined && contractLineId !== null) {
      const scope = schedule.contract_line_id ?? null;
      if (scope !== null && scope !== contractLineId) {
        return false;
      }
    }
    const effectiveDate = normalizeScheduleDate(schedule.effective_date);
    if (effectiveDate === null || effectiveDate >= servicePeriodEndExclusive) {
      return false;
    }
    const endDate = normalizeScheduleDate(schedule.end_date);
    return endDate === null || endDate > servicePeriodStartExclusive;
  });

  // Most-specific scope wins, then newest effective_date.
  return candidates
    .slice()
    .sort((a, b) => {
      const scopeDelta =
        Number((b.contract_line_id ?? null) !== null) -
        Number((a.contract_line_id ?? null) !== null);
      if (scopeDelta !== 0) return scopeDelta;
      const aDate = normalizeScheduleDate(a.effective_date) ?? "";
      const bDate = normalizeScheduleDate(b.effective_date) ?? "";
      return bDate < aDate ? -1 : bDate > aDate ? 1 : 0;
    })[0];
};

type InvoiceContractLine = IClientContractLine & {
  configuredServices?: ConfiguredService[];
  coverage_start_date?: ISO8601String;
  coverage_end_date?: ISO8601String;
};

export class BillingEngine {
  private knex: Knex;
  private tenant: string | null;
  private readonly clientDefaultTaxRegionCodeCache = new Map<
    string,
    string | null
  >();
  private readonly locationTaxRegionCodeCache = new Map<
    string,
    string | null
  >();
  private readonly clientDefaultBillingProfileIdCache = new Map<
    string,
    string
  >();
  private readonly contractProfileAssignmentCache = new Map<
    string,
    {
      contractLineBillingProfileId: string | null;
      contractBillingProfileId: string | null;
    }
  >();
  private tenantDefaultCurrencyPromise?: Promise<string>;
  private readonly defaultTaxSettingsProvisionPromises = new Map<
    string,
    Promise<unknown>
  >();

  private getTenantDefaultCurrency(): Promise<string> {
    if (!this.tenant) return Promise.resolve(DEFAULT_BILLING_CURRENCY);
    // Avoid caching a rejected read if callers run outside an active DB seam.
    if (!this.tenantDefaultCurrencyPromise) {
      this.tenantDefaultCurrencyPromise = getEffectiveTenantDefaultCurrency(
        this.knex,
        this.tenant,
      ).catch((error) => {
        this.tenantDefaultCurrencyPromise = undefined;
        throw error;
      });
    }
    return this.tenantDefaultCurrencyPromise;
  }

  private async resolveFallbackCurrency(
    client: Pick<IClient, "default_currency_code"> | undefined,
  ): Promise<string> {
    return client?.default_currency_code || (await this.getTenantDefaultCurrency());
  }

  private async suppressForeignOrNonDefaultFallbackRates(
    db: ReturnType<typeof tenantDb>,
    rows: Array<Record<string, any>>,
    contractCurrency: string,
    asOf: string,
  ): Promise<void> {
    const candidates = rows.filter(
      (row) => row.default_rate != null && (row.currency_rate ?? row.price_rate) == null,
    );
    if (candidates.length === 0) return;

    const tenantDefaultCurrency = await this.getTenantDefaultCurrency();
    if (contractCurrency !== tenantDefaultCurrency) {
      for (const row of candidates) {
        row.default_rate = null;
      }
      return;
    }

    const foreignPrimaryIds = await findServicesWithForeignPrimaryPrice({
      db,
      serviceIds: candidates.map((row) => String(row.service_id)),
      asOf,
      currency: contractCurrency,
    });
    if (foreignPrimaryIds.size === 0) return;
    for (const row of candidates) {
      if (foreignPrimaryIds.has(String(row.service_id))) {
        row.default_rate = null;
      }
    }
  }

  private ensureDefaultTaxSettingsForProfile(
    clientId: string,
    billingProfileId: string,
  ): Promise<unknown> {
    const key = `${this.tenant ?? ""}:${clientId}:${billingProfileId}`;
    let pending = this.defaultTaxSettingsProvisionPromises.get(key);
    if (!pending) {
      const taxService = new TaxService();
      pending = taxService
        .createDefaultTaxSettings(clientId, billingProfileId)
        .catch((error) => {
          this.defaultTaxSettingsProvisionPromises.delete(key);
          throw error;
        });
      this.defaultTaxSettingsProvisionPromises.set(key, pending);
    }
    return pending;
  }

  constructor() {
    this.knex = null as any;
    this.tenant = null;
  }

  static forTransaction(trx: Knex.Transaction, tenant: string): BillingEngine {
    const engine = new BillingEngine();
    engine.knex = trx;
    engine.tenant = tenant;
    return engine;
  }

  private async initKnex() {
    if (!this.knex) {
      const { knex, tenant } = await createTenantKnex();
      if (!tenant) {
        throw new Error("tenant context not found");
      }
      this.knex = knex;
      this.tenant = tenant;
    }
  }

  private isTransactionKnex(
    knex: Knex | Knex.Transaction,
  ): knex is Knex.Transaction {
    return (
      typeof (knex as Knex.Transaction).commit === "function" &&
      typeof (knex as Knex.Transaction).rollback === "function"
    );
  }

  private async withPinnedTransaction<T>(
    callback: (trx: Knex.Transaction) => Promise<T>,
  ): Promise<T> {
    await this.initKnex();

    if (this.isTransactionKnex(this.knex)) {
      return callback(this.knex);
    }

    return withTransaction(this.knex, async (trx) => {
      const previousKnex = this.knex;
      this.knex = trx;
      try {
        return await callback(trx);
      } finally {
        this.knex = previousKnex;
      }
    });
  }

  private async loadProjectBillingContext(
    clientId: string,
    projectId?: string,
  ): Promise<ProjectBillingContext | null> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const configsQuery = db.table<any>("project_billing_configs as config");
    db.tenantJoin(
      configsQuery,
      "projects as project",
      "config.project_id",
      "project.project_id",
    );
    configsQuery
      .where("project.client_id", clientId)
      .select("config.*", "project.project_name", "project.project_number");
    if (projectId) {
      configsQuery.where("project.project_id", projectId);
    }

    const configRows = await configsQuery;
    if (configRows.length === 0) {
      return null;
    }

    const configs = configRows.map(
      (row): ProjectBillingConfigWithProject => ({
        ...normalizeProjectBillingConfig(row as Record<string, unknown>),
        project_name: String(row.project_name),
        project_number: String(row.project_number ?? ""),
      }),
    );
    const configIds = configs.map((config) => config.config_id);
    const configsById = new Map(
      configs.map((config) => [config.config_id, config]),
    );
    const configsByProjectId = new Map(
      configs.map((config) => [config.project_id, config]),
    );

    const entriesQuery = db.table<any>(
      "project_billing_schedule_entries as entry",
    );
    db.tenantJoin(
      entriesQuery,
      "project_phases as phase",
      "entry.phase_id",
      "phase.phase_id",
      { type: "left" },
    );
    const entryRows = await entriesQuery
      .whereIn("entry.config_id", configIds)
      .select("entry.*", "phase.phase_name")
      .orderBy("entry.display_order", "asc")
      .orderBy("entry.created_at", "asc")
      .orderBy("entry.schedule_entry_id", "asc");

    const entriesByConfigId = new Map<string, IProjectBillingScheduleEntry[]>();
    const phaseNamesByEntryId = new Map<string, string | null>();
    for (const row of entryRows) {
      const entry = normalizeProjectBillingScheduleEntry(
        row as Record<string, unknown>,
      );
      const entries = entriesByConfigId.get(entry.config_id) ?? [];
      entries.push(entry);
      entriesByConfigId.set(entry.config_id, entries);
      phaseNamesByEntryId.set(
        entry.schedule_entry_id,
        typeof row.phase_name === "string" ? row.phase_name : null,
      );
    }

    const computedAmountsByEntryId = new Map<string, number>();
    for (const config of configs) {
      const entries = entriesByConfigId.get(config.config_id) ?? [];
      const amounts = computeEntryAmounts(config, entries);
      entries.forEach((entry, index) => {
        computedAmountsByEntryId.set(entry.schedule_entry_id, amounts[index]);
      });
    }

    const tmConfigIds = configs
      .filter((config) => config.billing_model === "time_and_materials")
      .map((config) => config.config_id);
    const overridesByPhaseId = new Map<
      string,
      ProjectPhaseRateOverrideWithService[]
    >();
    if (tmConfigIds.length > 0) {
      const overridesQuery = db.table<any>(
        "project_phase_rate_overrides as rate_override",
      );
      db.tenantJoin(
        overridesQuery,
        "project_phases as phase",
        "rate_override.phase_id",
        "phase.phase_id",
      );
      db.tenantJoin(
        overridesQuery,
        "projects as project",
        "phase.project_id",
        "project.project_id",
      );
      db.tenantJoin(
        overridesQuery,
        "project_billing_configs as config",
        "project.project_id",
        "config.project_id",
      );
      db.tenantJoin(
        overridesQuery,
        "service_catalog as override_service",
        "rate_override.override_service_id",
        "override_service.service_id",
        { type: "left" },
      );
      const overrideRows = await overridesQuery
        .whereIn("config.config_id", tmConfigIds)
        .select(
          "rate_override.*",
          "override_service.service_name as override_service_name",
          "override_service.tax_rate_id as override_tax_rate_id",
          "override_service.default_rate as override_default_rate",
        )
        .orderBy("rate_override.created_at", "asc")
        .orderBy("rate_override.rate_override_id", "asc");

      for (const row of overrideRows) {
        const normalized = normalizeProjectPhaseRateOverride(
          row as Record<string, unknown>,
        );
        const override: ProjectPhaseRateOverrideWithService = {
          ...normalized,
          override_service_name:
            typeof row.override_service_name === "string"
              ? row.override_service_name
              : null,
          override_tax_rate_id:
            typeof row.override_tax_rate_id === "string"
              ? row.override_tax_rate_id
              : null,
          override_default_rate:
            row.override_default_rate === null ||
            row.override_default_rate === undefined
              ? null
              : Number(row.override_default_rate),
        };
        const overrides = overridesByPhaseId.get(override.phase_id) ?? [];
        overrides.push(override);
        overridesByPhaseId.set(override.phase_id, overrides);
      }
    }

    const capUsageRows =
      tmConfigIds.length === 0
        ? []
        : await db
            .table("project_billing_cap_usage")
            .whereIn("config_id", tmConfigIds);
    const capUsageByConfigId = new Map(
      capUsageRows.map((row) => {
        const usage = normalizeProjectBillingCapUsage(
          row as Record<string, unknown>,
        );
        return [usage.config_id, usage] as const;
      }),
    );

    return {
      configs,
      configsById,
      configsByProjectId,
      entriesByConfigId,
      computedAmountsByEntryId,
      phaseNamesByEntryId,
      overridesByPhaseId,
      capUsageByConfigId,
    };
  }

  private resolveProjectPhaseRateOverride(
    context: ProjectBillingContext | null,
    phaseId: string | null | undefined,
    serviceId: string,
  ): ProjectPhaseRateOverrideWithService | null {
    if (!context || !phaseId) {
      return null;
    }

    const overrides = context.overridesByPhaseId.get(phaseId) ?? [];
    return (
      overrides.find((override) => override.service_id === serviceId) ??
      overrides.find((override) => override.service_id === null) ??
      null
    );
  }

  private getNextBillingDateForCycle(
    currentEndDate: ISO8601String,
    billingCycle: BillingCycleType,
  ): ISO8601String {
    const currentDate = toPlainDate(currentEndDate);
    let nextDate: Temporal.PlainDate;

    switch (billingCycle) {
      case "weekly":
        nextDate = currentDate.add({ days: 7 });
        break;
      case "bi-weekly":
        nextDate = currentDate.add({ days: 14 });
        break;
      case "monthly":
        nextDate = currentDate.add({ months: 1 });
        break;
      case "quarterly":
        nextDate = currentDate.add({ months: 3 });
        break;
      case "semi-annually":
        nextDate = currentDate.add({ months: 6 });
        break;
      case "annually":
        nextDate = currentDate.add({ years: 1 });
        break;
      default:
        nextDate = currentDate.add({ months: 1 });
        break;
    }

    return toISODate(nextDate);
  }

  private async getClientDefaultTaxRegionCode(
    clientId: string,
  ): Promise<string | null> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const cacheKey = `${this.tenant}:${clientId}`;
    if (this.clientDefaultTaxRegionCodeCache.has(cacheKey)) {
      return this.clientDefaultTaxRegionCodeCache.get(cacheKey) ?? null;
    }

    const taxRegionCode = await getClientDefaultTaxRegionCodeShared(
      this.knex,
      this.tenant,
      clientId,
    );
    this.clientDefaultTaxRegionCodeCache.set(cacheKey, taxRegionCode);
    return taxRegionCode;
  }

  /**
   * The client's default billing profile — step 5 of the resolution chain, and
   * the reason the chain always terminates. F002 guarantees exactly one exists
   * per client at the database layer, so a miss here is a broken invariant, not
   * a case to fall back from.
   */
  private async getClientDefaultBillingProfileId(
    clientId: string,
  ): Promise<string> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    const cacheKey = `${this.tenant}:${clientId}`;
    const cached = this.clientDefaultBillingProfileIdCache.get(cacheKey);
    if (cached) return cached;

    const billingProfileId = await getClientDefaultBillingProfileId(
      this.knex,
      this.tenant,
      clientId,
    );
    this.clientDefaultBillingProfileIdCache.set(cacheKey, billingProfileId);
    return billingProfileId;
  }

  /**
   * Steps 2, 3, and 5 of the resolution chain for one contract line — the part
   * that is constant across every charge the line produces. Compute modules
   * combine this with any per-charge work-item assignment.
   *
   * Prefers values already selected onto the contract line and only queries for
   * lines loaded by paths that do not select them.
   */
  private async loadChargeProfileAssignments(
    clientId: string,
    clientContractLine: IClientContractLine,
  ): Promise<ChargeProfileAssignments> {
    const clientDefaultBillingProfileId =
      await this.getClientDefaultBillingProfileId(clientId);

    if ("billing_profile_id" in clientContractLine) {
      return {
        contractLineBillingProfileId:
          clientContractLine.billing_profile_id ?? null,
        contractBillingProfileId:
          clientContractLine.contract_billing_profile_id ?? null,
        clientDefaultBillingProfileId,
      };
    }

    const db = tenantDb(this.knex, this.tenant as string);
    const cacheKey = `${this.tenant}:${clientContractLine.client_contract_line_id}:${clientContractLine.client_contract_id ?? ""}`;
    let assignments = this.contractProfileAssignmentCache.get(cacheKey);
    if (!assignments) {
      const [lineRow, contractRow] = await Promise.all([
        db
          .table("contract_lines")
          .where({ contract_line_id: clientContractLine.contract_line_id })
          .select("billing_profile_id")
          .first(),
        clientContractLine.client_contract_id
          ? db
              .table("client_contracts")
              .where({
                client_contract_id: clientContractLine.client_contract_id,
              })
              .select("billing_profile_id")
              .first()
          : Promise.resolve(undefined),
      ]);
      assignments = {
        contractLineBillingProfileId:
          (lineRow?.billing_profile_id as string | null) ?? null,
        contractBillingProfileId:
          (contractRow?.billing_profile_id as string | null) ?? null,
      };
      this.contractProfileAssignmentCache.set(cacheKey, assignments);
    }

    return { ...assignments, clientDefaultBillingProfileId };
  }

  /** Work-item profiles for a set of projects, for charge types whose only
   * segment-bearing record is the project itself. */
  private async loadProjectBillingProfileIds(
    projectIds: string[],
  ): Promise<Map<string, string | null>> {
    const distinctIds = [...new Set(projectIds.filter(Boolean))];
    if (distinctIds.length === 0) return new Map();
    await this.initKnex();
    const rows = await tenantDb(this.knex, this.tenant as string)
      .table("projects")
      .whereIn("project_id", distinctIds)
      .select("project_id", "billing_profile_id");
    return new Map(
      rows.map(
        (row: { project_id: string; billing_profile_id: string | null }) => [
          row.project_id,
          row.billing_profile_id ?? null,
        ],
      ),
    );
  }

  /**
   * Determines the tax region and taxability based on a service's tax_rate_id.
   * @param service - The service object, expected to have service_id and tax_rate_id.
   * @returns An object containing the taxRegion (string | null) and isTaxable (boolean).
   *
   * `isTaxable: false` here means "no usable internal rate", which covers an
   * unconfigured service as well as a stale rate id. It is NOT evidence of a
   * deliberate exemption, so callers must never set `non_taxable_explicit` from
   * it (see compute/explicitTaxExemption.ts for the signal that is).
   */
  private async getTaxInfoFromService(
    service: any,
  ): Promise<{ taxRegion: string | null; isTaxable: boolean }> {
    if (!this.knex || !this.tenant) {
      await this.initKnex(); // Ensure Knex is initialized
      if (!this.tenant)
        throw new Error("Tenant context not found in getTaxInfoFromService");
    }

    // Default values if no service is provided or found
    if (!service) {
      console.warn("[getTaxInfoFromService] No service object provided.");
      return { taxRegion: null, isTaxable: false }; // Assuming non-taxable if no service context
    }

    if (service.tax_rate_id) {
      try {
        const db = tenantDb(this.knex, this.tenant);
        const taxRateInfo = await db
          .table("tax_rates")
          .where({ tax_rate_id: service.tax_rate_id })
          // TODO: Add validity checks if needed (e.g., is_active, date range matching billing period)
          .select("region_code")
          .first();

        if (taxRateInfo && taxRateInfo.region_code) {
          // Valid tax_rate_id found, service is taxable in this region
          return { taxRegion: taxRateInfo.region_code, isTaxable: true };
        } else {
          // tax_rate_id exists but doesn't link to a valid/active rate? Treat as non-taxable.
          console.warn(
            `[getTaxInfoFromService] Service ${service.service_id} has tax_rate_id ${service.tax_rate_id} but no matching/valid tax_rate found in tenant ${this.tenant}. Treating as non-taxable.`,
          );
          return { taxRegion: null, isTaxable: false };
        }
      } catch (error) {
        console.error(
          `[getTaxInfoFromService] Error fetching tax rate info for tax_rate_id ${service.tax_rate_id}:`,
          error,
        );
        return { taxRegion: null, isTaxable: false }; // Treat as non-taxable on error
      }
    } else {
      // Service exists but tax_rate_id is NULL, explicitly non-taxable
      return { taxRegion: null, isTaxable: false };
    }
  }

  /** Resolve tax region codes for many locations in one query (cached). */
  private async loadLocationTaxRegionCodes(
    locationIds: Array<string | null | undefined>,
  ): Promise<Map<string, string | null>> {
    const regions = new Map<string, string | null>();
    const missing: string[] = [];
    for (const locationId of locationIds) {
      if (!locationId || regions.has(locationId)) {
        continue;
      }
      const cacheKey = `${this.tenant}:${locationId}`;
      if (this.locationTaxRegionCodeCache.has(cacheKey)) {
        regions.set(
          locationId,
          this.locationTaxRegionCodeCache.get(cacheKey) ?? null,
        );
        continue;
      }
      missing.push(locationId);
    }

    if (missing.length > 0) {
      const db = tenantDb(this.knex, this.tenant!);
      const rows = await db
        .table("client_locations")
        .whereIn("location_id", missing)
        .select("location_id", "region_code");
      const regionByLocationId = new Map(
        rows.map((row: any) => [
          row.location_id,
          (row.region_code as string | null | undefined) ?? null,
        ]),
      );
      for (const locationId of missing) {
        const regionCode = regionByLocationId.get(locationId) ?? null;
        this.locationTaxRegionCodeCache.set(
          `${this.tenant}:${locationId}`,
          regionCode,
        );
        regions.set(locationId, regionCode);
      }
    }

    return regions;
  }

  /** Load every tax row needed by deterministic charge arithmetic. */
  /**
   * Load every tax row deterministic charge arithmetic consumes.
   *
   * Since S7 this builds tax identity **per billing profile**, not once per
   * client (F131). Exemption, reverse charge, and tax ID are per legal entity,
   * and one client can hold several — so a single invoice can legitimately
   * carry both exempt and non-exempt lines. A NULL on the profile means
   * "inherit from the client", which is what keeps a single-profile client's
   * output identical.
   *
   * The **region chain is untouched** (F089, decision D9): service region →
   * contract-line location region → client default region. A profile does not
   * participate in it.
   */
  private async loadChargeComputeTaxContext(input: {
    client: ChargeComputeClient;
    locationId: string | null | undefined;
    /** Preload several locations at once; defaults to just `locationId`. */
    locationIds?: Array<string | null | undefined>;
    services: Array<{ tax_rate_id?: string | null }>;
    /** Profiles whose charges this context will price; defaults to all of the client's. */
    billingProfileIds?: Array<string | null | undefined>;
  }): Promise<ChargeComputeTaxContext> {
    await this.initKnex();
    if (!this.tenant) throw new Error("tenant context not found");
    const db = tenantDb(this.knex, this.tenant);
    const rateRows = await db
      .table("tax_rates")
      .select(
        "tax_rate_id",
        "region_code",
        "tax_percentage",
        "is_active",
        "start_date",
        "end_date",
        "currency_code",
        "cap_amount",
      );
    const rates: LoadedChargeTaxRate[] = rateRows.map((rate) => ({
      taxRateId: rate.tax_rate_id,
      regionCode: rate.region_code ?? null,
      percentage: Number(rate.tax_percentage) || 0,
      isActive: Boolean(rate.is_active),
      startDate: toISODate(toPlainDate(rate.start_date)),
      endDate: rate.end_date ? toISODate(toPlainDate(rate.end_date)) : null,
      currencyCode: rate.currency_code ?? null,
      capAmount: rate.cap_amount ?? null,
    }));
    const rateById = new Map(rates.map((rate) => [rate.taxRateId, rate]));
    const hasTaxableService = input.services.some((service) => {
      const rate = service.tax_rate_id
        ? rateById.get(service.tax_rate_id)
        : undefined;
      return Boolean(rate?.regionCode);
    });

    // The client's default profile carries the client-level answer: since S7
    // the settings table is keyed per profile, and the default profile's row is
    // the one the pre-S7 schema held.
    const defaultProfileId = await this.getClientDefaultBillingProfileId(
      input.client.client_id,
    );
    const profileIds = new Set<string>([defaultProfileId]);
    for (const id of input.billingProfileIds ?? []) {
      if (id) profileIds.add(id);
    }

    const profileRows = await db
      .table("client_billing_profiles")
      .whereIn("billing_profile_id", [...profileIds])
      .select("billing_profile_id", "is_tax_exempt");

    let settingsRows = await db
      .table("client_tax_settings")
      .where({ client_id: input.client.client_id })
      .whereIn("billing_profile_id", [...profileIds])
      .select("billing_profile_id", "is_reverse_charge_applicable");

    // Preserve TaxService.calculateTax's production-only provisioning side
    // effect, but keep it in this load phase and only when tax would be read.
    // Provisioning is per profile now (F132): a row for the client alone would
    // leave the resolved profile without one, and the next read would provision
    // it again.
    const missingProfileIds = [...profileIds].filter(
      (id) => !settingsRows.some((row: any) => row.billing_profile_id === id),
    );
    if (
      missingProfileIds.length > 0 &&
      !input.client.is_tax_exempt &&
      hasTaxableService
    ) {
      for (const billingProfileId of missingProfileIds) {
        await this.ensureDefaultTaxSettingsForProfile(
          input.client.client_id,
          billingProfileId,
        );
      }
      settingsRows = await db
        .table("client_tax_settings")
        .where({ client_id: input.client.client_id })
        .whereIn("billing_profile_id", [...profileIds])
        .select("billing_profile_id", "is_reverse_charge_applicable");
    }

    const reverseChargeByProfile = new Map<string, boolean>(
      settingsRows.map((row: any) => [
        row.billing_profile_id as string,
        Boolean(row.is_reverse_charge_applicable),
      ]),
    );
    const profileTax = new Map<string, LoadedProfileTaxIdentity>(
      profileRows.map((row: any) => [
        row.billing_profile_id as string,
        {
          // NULL means inherit from the client; only an explicit false/true on
          // the profile overrides it.
          isTaxExempt: row.is_tax_exempt ?? null,
          reverseCharge:
            reverseChargeByProfile.get(row.billing_profile_id) ?? null,
        },
      ]),
    );

    const [locationRegions, clientDefaultRegion] = await Promise.all([
      this.loadLocationTaxRegionCodes(input.locationIds ?? [input.locationId]),
      this.getClientDefaultTaxRegionCode(input.client.client_id),
    ]);

    return buildChargeComputeTaxContext({
      clientId: input.client.client_id,
      clientIsTaxExempt: Boolean(input.client.is_tax_exempt),
      reverseCharge: Boolean(reverseChargeByProfile.get(defaultProfileId)),
      clientDefaultRegion,
      locationRegions,
      profileTax,
      rates,
    });
  }

  // Removed getDefaultTaxRatePercentage function as it uses outdated logic
  // and tax calculation is now delegated to invoiceService.

  private async hasExistingInvoiceForCycle(
    clientId: string,
    billingCycleId: string,
  ): Promise<boolean> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }
    const existingInvoice = await db
      .table("invoices")
      .where({
        client_id: clientId,
        billing_cycle_id: billingCycleId,
        tenant: this.tenant,
      })
      .first();
    return !!existingInvoice;
  }

  async calculateBilling(
    clientId: string,
    startDate: ISO8601String,
    endDate: ISO8601String,
    billingCycleId: string,
    options: CalculateBillingOptions = {},
  ): Promise<IBillingResult & { error?: string }> {
    this.clientDefaultTaxRegionCodeCache.clear();
    this.locationTaxRegionCodeCache.clear();
    return this.withPinnedTransaction(async () => {
      return this.calculateBillingInternal(
        clientId,
        startDate,
        endDate,
        billingCycleId,
        options,
      );
    });
  }

  async calculateBillingForExecutionWindow(
    clientId: string,
    startDate: ISO8601String,
    endDate: ISO8601String,
    options: CalculateBillingOptions = {},
  ): Promise<IBillingResult & { error?: string }> {
    this.clientDefaultTaxRegionCodeCache.clear();
    this.locationTaxRegionCodeCache.clear();
    return this.withPinnedTransaction(async () => {
      await this.initKnex();
      const db = tenantDb(this.knex, this.tenant!);
      const client = await db
        .table<IClient>("clients")
        .where({ client_id: clientId })
        .first();
      const billingPeriod: IBillingPeriod = {
        startDate: toISODate(toPlainDate(startDate)),
        endDate: toISODate(toPlainDate(endDate)),
      };

      console.log(
        `Calculating billing for client ${client?.client_name} (${clientId}) using execution window: ${billingPeriod.startDate} to ${billingPeriod.endDate}`,
      );

      return this.calculateBillingForPreparedPeriod(
        clientId,
        billingPeriod,
        client,
        options,
      );
    });
  }

  async calculateProjectBilling(
    projectId: string,
    entryIds?: string[],
  ): Promise<ProjectBillingEngineResult> {
    this.clientDefaultTaxRegionCodeCache.clear();
    this.locationTaxRegionCodeCache.clear();
    return this.withPinnedTransaction(async () => {
      await this.initKnex();
      if (!this.tenant) {
        throw new Error("tenant context not found");
      }

      const db = tenantDb(this.knex, this.tenant);
      const project = await this.loadProjectBillingTarget(projectId);
      if (!project) {
        throw new Error(`Project ${projectId} not found`);
      }

      const client = await db
        .table<IClient>("clients")
        .where({ client_id: project.client_id })
        .first();
      if (!client) {
        throw new Error(
          `Client ${project.client_id} not found for project ${projectId}`,
        );
      }

      const context = await this.loadProjectBillingContext(
        project.client_id,
        projectId,
      );
      if (!context) {
        throw new Error(
          `Project ${projectId} does not have project billing configured`,
        );
      }

      const startDate = toISODate(
        toPlainDate(project.start_date ?? project.created_at),
      );
      const endDate = toISODate(Temporal.Now.plainDateISO().add({ days: 1 }));
      return this.calculateBillingForPreparedPeriod(
        project.client_id,
        { startDate, endDate },
        client,
        {
          projectTarget: {
            projectId,
            entryIds,
            projectClosed: project.is_closed === true,
          },
        },
      );
    });
  }

  async calculateSeparateProjectProductBilling(
    projectId: string,
    materialIds: string[],
    currencyCode: string,
  ): Promise<IBillingResult> {
    this.clientDefaultTaxRegionCodeCache.clear();
    this.locationTaxRegionCodeCache.clear();
    return this.withPinnedTransaction(async () => {
      await this.initKnex();
      if (!this.tenant) {
        throw new Error("tenant context not found");
      }
      if (materialIds.length === 0) {
        throw new Error("At least one project product must be selected");
      }

      const project = await this.loadProjectBillingTarget(projectId);
      if (!project) {
        throw new Error(`Project ${projectId} not found`);
      }
      const context = await this.loadProjectBillingContext(
        project.client_id,
        projectId,
      );
      const billingPeriod: IBillingPeriod = {
        startDate: toISODate(
          toPlainDate(project.start_date ?? project.created_at),
        ),
        endDate: toISODate(Temporal.Now.plainDateISO().add({ days: 1 })),
      };
      const charges = await this.calculateMaterialCharges(
        project.client_id,
        billingPeriod,
        currencyCode,
        projectId,
        context ?? undefined,
        {
          projectId,
          projectClosed: project.is_closed === true,
          materialMode: "separate_invoice",
          selectedMaterialIds: materialIds,
        },
      );
      const totalAmount = charges.reduce(
        (sum, charge) => sum + charge.total,
        0,
      );
      return {
        tenant: this.tenant,
        charges,
        totalAmount,
        discounts: [],
        adjustments: [],
        finalAmount:
          totalAmount +
          charges.reduce((sum, charge) => sum + (charge.tax_amount || 0), 0),
        currency_code: currencyCode,
      };
    });
  }

  private async loadProjectBillingTarget(
    projectId: string,
  ): Promise<ProjectBillingTarget | undefined> {
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const query = db
      .table("projects as project")
      .where("project.project_id", projectId);
    db.tenantJoin(
      query,
      "statuses as project_status",
      "project.status",
      "project_status.status_id",
      { type: "left" },
    );

    return (await query.first(
      "project.project_id",
      "project.client_id",
      "project.start_date",
      "project.created_at",
      "project_status.is_closed",
    )) as ProjectBillingTarget | undefined;
  }

  async selectDueRecurringServicePeriodsForBillingWindow(
    clientId: string,
    startDate: ISO8601String,
    endDate: ISO8601String,
  ): Promise<RecurringChargeTimingSelections> {
    this.clientDefaultTaxRegionCodeCache.clear();
    this.locationTaxRegionCodeCache.clear();
    return this.withPinnedTransaction(async () => {
      const billingPeriod: IBillingPeriod = {
        startDate: toISODate(toPlainDate(startDate)),
        endDate: toISODate(toPlainDate(endDate)),
      };
      const clientContractLines =
        await this.getClientContractLinesForBillingPeriod(
          clientId,
          billingPeriod,
        );
      const persistedSelections =
        await this.loadPersistedRecurringTimingSelections(
          billingPeriod,
          clientContractLines,
        );

      if (persistedSelections === null) {
        throw new Error(
          `Recurring service periods have not been materialized for client ${clientId} in execution window ${billingPeriod.startDate} to ${billingPeriod.endDate}`,
        );
      }

      return persistedSelections;
    });
  }

  private async loadPersistedRecurringTimingSelections(
    billingPeriod: IBillingPeriod,
    clientContractLines: IClientContractLine[],
  ): Promise<RecurringChargeTimingSelections | null> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const eligibleLineIds = [
      ...new Set(
        clientContractLines.map((line) => line.client_contract_line_id),
      ),
    ];

    if (eligibleLineIds.length === 0) {
      return {};
    }

    const db = tenantDb(this.knex, this.tenant);
    const dueRows = await db
      .table("recurring_service_periods")
      .whereIn("obligation_id", eligibleLineIds)
      .whereIn("lifecycle_state", [
        ...DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES,
      ])
      .where("invoice_window_start", billingPeriod.startDate)
      .where("invoice_window_end", billingPeriod.endDate)
      .whereNull("invoice_charge_detail_id")
      .orderBy("obligation_id", "asc")
      .orderBy("service_period_start", "asc")
      .orderBy("revision", "asc")
      .select(
        "record_id",
        "obligation_id",
        "charge_family",
        "cadence_owner",
        "due_position",
        "service_period_start",
        "service_period_end",
        "activity_window_start",
        "activity_window_end",
        "timing_metadata",
      );

    if (dueRows.length === 0) {
      const existingMaterializedRow = await db
        .table("recurring_service_periods")
        .whereIn("obligation_id", eligibleLineIds)
          .whereNotIn("lifecycle_state", ["archived", "superseded"])
        .first("record_id");

      return existingMaterializedRow ? {} : null;
    }

    return this.buildRecurringTimingSelectionsFromPersistedRecords(
      dueRows.map((row) => ({
        recordId: row.record_id,
        timingMetadata: row.timing_metadata ?? undefined,
        sourceObligation: {
          tenant: this.tenant!,
          obligationId: row.obligation_id,
          chargeFamily: row.charge_family,
        },
        cadenceOwner: row.cadence_owner,
        duePosition: row.due_position,
        servicePeriod: {
          start: toISODate(toPlainDate(row.service_period_start)),
          end: toISODate(toPlainDate(row.service_period_end)),
          semantics: RECURRING_RANGE_SEMANTICS,
        },
        activityWindow:
          row.activity_window_start && row.activity_window_end
            ? {
                start: toISODate(toPlainDate(row.activity_window_start)),
                end: toISODate(toPlainDate(row.activity_window_end)),
                semantics: RECURRING_RANGE_SEMANTICS,
              }
            : null,
      })),
    );
  }

  private async calculateBillingInternal(
    clientId: string,
    startDate: ISO8601String,
    endDate: ISO8601String,
    billingCycleId: string,
    options: CalculateBillingOptions = {},
  ): Promise<IBillingResult & { error?: string }> {
    let client: IClient | undefined;
    let billingPeriod: IBillingPeriod;
    try {
      await this.initKnex();
      if (!this.tenant) {
        throw new Error("tenant context not found");
      }
      const db = tenantDb(this.knex, this.tenant);
      client = await db
        .table<IClient>("clients")
        .where({ client_id: clientId })
        .first();
      console.log(
        `Calculating billing for client ${client?.client_name} (${clientId}) using billingCycleId: ${billingCycleId}`,
      );

      // Fetch the specific billing cycle record
      const cycleRecord = await db
        .table("client_billing_cycles")
        .where({
          billing_cycle_id: billingCycleId,
          client_id: clientId, // Ensure it matches the client
        })
        .first();

      if (!cycleRecord) {
        return {
          charges: [],
          totalAmount: 0,
          discounts: [],
          adjustments: [],
          finalAmount: 0,
          currency_code: await this.resolveFallbackCurrency(client),
          error: `Billing cycle ${billingCycleId} not found for client ${clientId}`,
        };
      }

      // Check for existing invoice in this billing cycle (using the fetched cycleRecord)
      const hasExistingInvoice = await this.hasExistingInvoiceForCycle(
        clientId,
        cycleRecord.billing_cycle_id,
      );
      if (hasExistingInvoice) {
        // Return zero-amount billing result if already invoiced
        return {
          charges: [],
          totalAmount: 0,
          discounts: [],
          adjustments: [],
          finalAmount: 0,
          currency_code: await this.resolveFallbackCurrency(client),
        };
      }

      // Determine billing period dates CONSISTENTLY
      let periodStartDate: ISO8601String;
      let periodEndDate: ISO8601String;

      if (cycleRecord.period_start_date && cycleRecord.period_end_date) {
        console.log(
          `Using period dates from cycle record: ${cycleRecord.period_start_date} to ${cycleRecord.period_end_date}`,
        );
        // Ensure dates are in the correct plain date format before converting
        periodStartDate = toISODate(toPlainDate(cycleRecord.period_start_date));
        periodEndDate = toISODate(toPlainDate(cycleRecord.period_end_date));
      } else if (cycleRecord.effective_date) {
        console.log(
          `Calculating period dates from effective date: ${cycleRecord.effective_date}`,
        );
        // Ensure effective_date is in the correct plain date format
        const effectivePlainDate = toPlainDate(cycleRecord.effective_date);
        periodStartDate = toISODate(effectivePlainDate); // Start date is the effective date
        // Need client billing frequency to calculate end date accurately
        // Use the cycle's effective date to determine the relevant frequency
        const clientBillingCycle = (await this.getBillingCycle(
          clientId,
          periodStartDate,
        )) as BillingCycleType;
        const nextBillingDate = this.getNextBillingDateForCycle(
          periodStartDate,
          clientBillingCycle,
        );
        // Billing periods are treated as [start, end) (end exclusive).
        // The end date is the start of the next cycle.
        periodEndDate = toISODate(toPlainDate(nextBillingDate));
        console.log(
          `Calculated period: ${periodStartDate} to ${periodEndDate}`,
        );
      } else {
        return {
          charges: [],
          totalAmount: 0,
          discounts: [],
          adjustments: [],
          finalAmount: 0,
          currency_code: await this.resolveFallbackCurrency(client),
          error: `Billing cycle ${billingCycleId} has invalid dates (no period dates or effective date)`,
        };
      }

      billingPeriod = {
        startDate: periodStartDate,
        endDate: periodEndDate,
      };
      console.log(
        `Consistent billing period: ${billingPeriod.startDate} to ${billingPeriod.endDate}`,
      );
    } catch (err) {
      console.error("Error in calculateBilling:", err);
      return {
        charges: [],
        totalAmount: 0,
        discounts: [],
        adjustments: [],
        finalAmount: 0,
        currency_code: DEFAULT_BILLING_CURRENCY,
        error:
          err instanceof Error
            ? err.message
            : "An error occurred while calculating billing",
      };
    }

    // Calculation rejections reach callers that handle rollout and catalog pricing errors.
    return this.calculateBillingForPreparedPeriod(
      clientId,
      billingPeriod,
      client,
      options,
    );
  }

  private async calculateBillingForPreparedPeriod(
    clientId: string,
    billingPeriod: IBillingPeriod,
    client: IClient | undefined,
    options: CalculateBillingOptions = {},
  ): Promise<ProjectBillingEngineResult> {
    if (
      !options.projectTarget &&
      options.recurringTimingSelectionSource !== "persisted"
    ) {
      // Legacy cycle validation is still relevant for cycle-driven/manual runs.
      const validationResult = await this.validateBillingPeriod(
        clientId,
        billingPeriod.startDate,
        billingPeriod.endDate,
      );
      if (!validationResult.success) {
        return {
          charges: [],
          totalAmount: 0,
          discounts: [],
          adjustments: [],
          finalAmount: 0,
          currency_code: await this.resolveFallbackCurrency(client),
          error: validationResult.error,
        };
      }
    }

    let totalCharges: IBillingCharge[] = [];
    let clientContractLines: InvoiceContractLine[] = [];
    let cycle: string | undefined;

    if (options.projectTarget) {
      clientContractLines = await this.getClientContractLinesForBillingPeriod(
        clientId,
        billingPeriod,
        true,
      );
    } else if (options.recurringTimingSelectionSource === "persisted") {
      clientContractLines = await this.getClientContractLinesForBillingPeriod(
        clientId,
        billingPeriod,
        true,
      );
    } else {
      const plansResult = await this.getClientContractLinesAndCycle(
        clientId,
        billingPeriod,
      );

      const {
        clientContractLines: loadedContractLines,
        billingCycle,
        error: plansError,
      } = plansResult as {
        clientContractLines: InvoiceContractLine[];
        billingCycle: string;
        error?: string;
      };

      if (plansError) {
        return {
          charges: [],
          totalAmount: 0,
          discounts: [],
          adjustments: [],
          finalAmount: 0,
          currency_code: await this.resolveFallbackCurrency(client),
          error: plansError,
        };
      }

      clientContractLines = loadedContractLines;
      cycle = billingCycle;
    }

    // The mixed-currency guard applies **per invoice**, and once profiles bill
    // separately one client produces more than one (F098). Two separately
    // billed entities under one client can legitimately be in different
    // currencies — that is the point of billing them separately — so each gets
    // its own bucket. Everything else, including every line on a profile that
    // does *not* bill separately, shares the client's invoice and therefore
    // shares one bucket: relaxing the guard for them would let a genuinely
    // mixed-currency invoice through.
    const separatelyBillingIds = new Set(
      (
        await listSeparatelyBillingProfiles(
          this.knex,
          this.tenant as string,
          clientId,
        )
      ).map((profile) => profile.billing_profile_id),
    );
    const SHARED_INVOICE_BUCKET = "__shared_invoice__";
    const currenciesByInvoice = new Map<string, Set<string>>();
    for (const line of clientContractLines) {
      if (!line.currency_code) continue;
      const profileId =
        line.billing_profile_id ?? line.contract_billing_profile_id ?? null;
      const bucket =
        profileId && separatelyBillingIds.has(profileId)
          ? profileId
          : SHARED_INVOICE_BUCKET;
      const currencies = currenciesByInvoice.get(bucket) ?? new Set<string>();
      currencies.add(line.currency_code);
      currenciesByInvoice.set(bucket, currencies);
    }

    const conflicting = [...currenciesByInvoice.values()].find(
      (currencies) => currencies.size > 1,
    );
    if (conflicting) {
      return {
        charges: [],
        totalAmount: 0,
        discounts: [],
        adjustments: [],
        finalAmount: 0,
        currency_code: await this.resolveFallbackCurrency(client),
        error: `Billing Error: Client ${clientId} has active contracts in multiple currencies (${[...conflicting].join(", ")}). Mixed currency billing is not supported.`,
      };
    }

    const lineCurrencies = clientContractLines.map((line) => line.currency_code);
    const hasLineOrClientCurrency =
      lineCurrencies.some((code) => Boolean(code)) || Boolean(client?.default_currency_code);
    const billingCurrency = resolveInvoiceCurrency(
      lineCurrencies,
      client?.default_currency_code ||
        (hasLineOrClientCurrency ? undefined : await this.getTenantDefaultCurrency()),
    );

    console.log(
      `[BillingEngine] Resolved billing currency: ${billingCurrency}`,
    );

    const projectBillingContext = await this.loadProjectBillingContext(
      clientId,
      options.projectTarget?.projectId,
    );
    const targetProjectConfig = options.projectTarget
      ? projectBillingContext?.configsByProjectId.get(
          options.projectTarget.projectId,
        )
      : undefined;

    const recurringTimingSelections = options.recurringTimingSelections
      ? options.recurringTimingSelectionSource === "persisted"
        ? this.assertPersistedRecurringTimingSelectionsReferenceEligibleLines(
            clientContractLines,
            options.recurringTimingSelections,
          )
        : this.assertRecurringTimingSelectionsMatchCanonical(
            this.buildRecurringTimingSelections(
              billingPeriod,
              clientContractLines,
              cycle!,
            ),
            options.recurringTimingSelections,
          )
      : cycle
        ? this.buildRecurringTimingSelections(
            billingPeriod,
            clientContractLines,
            cycle,
          )
        : {};

    const nonContractSelection = options.nonContractSelection;

    const materialCharges: IBillingCharge[] = projectBillingContext
      ? await this.calculateMaterialCharges(
          clientId,
          billingPeriod,
          billingCurrency,
          options.projectTarget?.projectId,
          projectBillingContext,
          options.projectTarget,
        )
      : await this.calculateMaterialCharges(
          clientId,
          billingPeriod,
          billingCurrency,
        );
    // The project billing context is loaded whenever the client has any project
    // billing config, so only a project-targeted run may skip ticket fixed fees.
    if (!options.projectTarget) {
      materialCharges.push(...await this.calculateTicketFixedFeeCharges(clientId, billingPeriod, billingCurrency));
    }
    const projectMaterialWarnings = options.projectTarget
      ? await this.getProjectMaterialCurrencyWarnings(
          clientId,
          options.projectTarget.projectId,
          billingCurrency,
        )
      : [];
    // Reported once per run, alongside the material warnings, and only where a
    // project run can act on them.
    const runWarnings = projectBillingContext
      ? [
          ...projectMaterialWarnings,
          ...(await this.getAmbiguousTicketProjectWarnings(
            clientId,
            billingPeriod,
            options.projectTarget,
          )),
          ...this.getProjectCapCurrencyWarnings(
            projectBillingContext,
            billingCurrency,
            options.projectTarget,
          ),
        ]
      : projectMaterialWarnings;

    const prepaidBlockIssuanceIds =
      options.prepaidBlockSelection?.issuanceIds ?? [];
    if (
      clientContractLines.length === 0 &&
      !nonContractSelection?.include &&
      prepaidBlockIssuanceIds.length === 0
    ) {
      if (materialCharges.length === 0 && !projectBillingContext) {
        return {
          charges: [],
          totalAmount: 0,
          discounts: [],
          adjustments: [],
          finalAmount: 0,
          currency_code: billingCurrency,
          warnings: runWarnings,
          error:
            "No active contract lines found for this client in the selected billing period.",
        };
      }

      totalCharges = totalCharges.concat(materialCharges);
    }

    console.log(
      `Found ${clientContractLines.length} active contract line(s) for client ${clientId}`,
    );
    if (cycle) {
      console.log(`Billing cycle: ${cycle}`);
    } else if (options.recurringTimingSelectionSource === "persisted") {
      console.log(
        "[BillingEngine] Using persisted recurring service-period timing without client billing cycle lookup",
      );
    }

    const contractObligations: UnpricedContractBillingObligation[] = [];
    const contractTaxContexts: Record<string, ChargeComputeTaxContext> = {};
    const resolvedContractCharges: ResolvedLineCharge[] = [];
    const usageServicePeriodStatuses: IUsageServicePeriodStatus[] = [];
    for (const clientContractLine of clientContractLines) {
      const timings = recurringTimingSelections[clientContractLine.client_contract_line_id];
      // Persisted selections are scoped to the invoice. Other active lines
      // remain available for attribution, but have no charges on this invoice.
      if (!options.projectTarget && options.recurringTimingSelectionSource === "persisted" &&
          !timings?.line && !timings?.prepaid_block) continue;
      console.log(
        `Processing contract line: ${clientContractLine.contract_line_name}`,
      );
      // Which charges the line produces is decided once, by the shared
      // resolver (also used by the contract simulator). A project-driven run is
      // not pool-aware and only prices time.
      const families: Set<ChargeFamily> = options.projectTarget
        ? targetProjectConfig?.billing_model === "fixed_price"
          ? new Set()
          : new Set<ChargeFamily>(["hourly"])
        : new Set<ChargeFamily>([
            "fixed",
            "hourly",
            "usage",
            "bucket",
            "product",
            "license",
            "hourBlockDraw",
            "cadencePrepaidBlock",
          ]);
      const resolved = await this.resolveLineCharges({
        clientId,
        billingPeriod,
        line: clientContractLine,
        cycle,
        timings,
        timingSource: options.recurringTimingSelectionSource,
        projectContext: projectBillingContext,
        projectTarget: options.projectTarget,
        families,
        pools: options.projectTarget ? "ignore" : "apply",
        configuredServices: clientContractLine.configuredServices,
      });
      resolvedContractCharges.push(...resolved.charges);
      usageServicePeriodStatuses.push(...resolved.usageStatuses);
    }

    // The selected prepaid-block issuances are the client's, not a line's: a
    // block invoices whether or not its line bills in this window. A block
    // whose line is no longer active is refused by the issuance loader.
    if (prepaidBlockIssuanceIds.length > 0 && !options.projectTarget) {
      const issuances = await this.resolveLineCharges({
        clientId,
        billingPeriod,
        line: this.documentScopeLine(clientId),
        cycle,
        families: new Set<ChargeFamily>(["prepaidBlock"]),
        pools: "ignore",
        prepaidBlockIssuanceIds,
      });
      resolvedContractCharges.push(...issuances.charges);
    }

    for (const charge of orderChargesForInvoice(resolvedContractCharges)) {
      contractObligations.push(charge.obligation);
      contractTaxContexts[charge.obligation.taxContextKey] = charge.taxContext;
    }

    if (clientContractLines.length > 0 && materialCharges.length > 0) {
      totalCharges = totalCharges.concat(materialCharges);
    }

    if (projectBillingContext) {
      const [milestoneCharges, depositCharges] = await Promise.all([
        this.calculateProjectMilestoneCharges(
          projectBillingContext,
          client,
          billingPeriod,
          billingCurrency,
          options.projectTarget,
        ),
        this.calculateProjectDepositCharges(
          projectBillingContext,
          client,
          billingPeriod,
          billingCurrency,
          options.projectTarget,
        ),
      ]);
      totalCharges = totalCharges.concat(milestoneCharges, depositCharges);
    }

    const includeTargetProjectActivity =
      options.projectTarget &&
      targetProjectConfig?.billing_model === "time_and_materials";
    if (nonContractSelection?.include || includeTargetProjectActivity) {
      const selection = includeTargetProjectActivity
        ? {
            timeEntryIds: nonContractSelection?.timeEntryIds,
            usageRecordIds: nonContractSelection?.usageRecordIds,
            invoiceCurrency: billingCurrency,
            // Time a contract line already prices on this invoice.
            excludeTimeEntryIds: contractObligations.flatMap(({ facts }) =>
              facts.kind === "hourly"
                ? facts.activity.map((entry) => entry.sourceId)
                : [],
            ),
            // This is the billing path, not the listing path: an ambiguous item
            // must not be billed at catalog rate without an explicit decision.
            requireCatalogPricingDecision: true,
          }
        : {
            timeEntryIds: nonContractSelection?.timeEntryIds,
            usageRecordIds: nonContractSelection?.usageRecordIds,
            invoiceCurrency: billingCurrency,
            requireCatalogPricingDecision: true,
          };
      const nonContractCharges =
        projectBillingContext || options.projectTarget
          ? await this.calculateUnresolvedNonContractCharges(
              clientId,
              billingPeriod,
              selection,
              projectBillingContext,
              options.projectTarget,
            )
          : await this.calculateUnresolvedNonContractCharges(
              clientId,
              billingPeriod,
              selection,
            );
      totalCharges = totalCharges.concat(nonContractCharges);

      // Zero-dollar prepaid-hour-block informational lines. Emitted alongside
      // the non-contract billing they offset so covered time is marked
      // invoiced; fully-covered entries therefore produce no hourly charge.
      if (!options.projectTarget) {
        const hourBlockCharges = await this.calculateHourBlockUsageCharges(
          clientId,
          billingPeriod,
        );
        totalCharges = totalCharges.concat(hourBlockCharges);
      }
    }

    // One-time mid-period recurring-unit true-ups. They join the supplemental
    // charges so the shared discount pipeline sees them in the eligible base
    // exactly once (the amount is already resolved; it is never prorated again).
    if (!options.projectTarget) {
      const contractChangeCharges = await this.loadPendingContractChangeCharges(
        clientId,
        billingPeriod,
        client,
        billingCurrency,
        clientContractLines,
      );
      totalCharges = totalCharges.concat(contractChangeCharges);
    }

    // Dependent-only marketplace billing holds (EE): withhold only explicitly
    // bound items whose required quantity or derived-price evidence failed;
    // `cost_only` bundles, unbound items, and unrelated lines pass through untouched.
    const marketplaceHoldFilter =
      !options.projectTarget && clientContractLines.length > 0
        ? await this.filterHeldMarketplaceObligationsAndCharges(
            clientId,
            billingPeriod,
            billingCurrency,
            contractObligations,
            totalCharges,
          )
        : {
            obligations: contractObligations,
            supplementalCharges: totalCharges,
            activeDerivedHolds: [] as IMarketplaceBillingHold[],
          };
    const eligibleContractObligations = marketplaceHoldFilter.obligations;
    const eligibleSupplementalCharges = marketplaceHoldFilter.supplementalCharges;
    const activeMarketplaceDerivedHolds = marketplaceHoldFilter.activeDerivedHolds;

    // Resolve discount rows without pricing the obligations. Service-period
    // facts are enough for the existing effective-window query.
    const obligationWindows: IBillingCharge[] = eligibleContractObligations.flatMap(
      (obligation) => {
        const timing = obligation.facts.timing;
        if (!timing) return [];
        return [
          {
            type: "fixed" as const,
            client_contract_line_id: obligation.contractLineId,
            serviceName:
              obligation.metadata?.description ?? obligation.chargeFamily,
            quantity: 0,
            rate: 0,
            total: 0,
            tax_amount: 0,
            tax_rate: 0,
            servicePeriodStart: timing.servicePeriodStart,
            servicePeriodEnd: timing.servicePeriodEnd,
          },
        ];
      },
    );
    const discountCandidates = await this.fetchDiscounts(
      clientId,
      billingPeriod,
      [...eligibleSupplementalCharges, ...obligationWindows],
    );

    // Exactly one document calculation owns contract-family dispatch, pricing,
    // tax, discounts, adjustments, canonical keys and totals. Non-contract
    // charges remain an explicit scope carve-out but participate in totals.
    const canonical = this.calculateContractBillingDocument({
      schemaVersion: 1,
      execution: {
        mode: "live",
        tenantId: this.tenant as string,
        calculationId: `${clientId}:${billingPeriod.startDate}:${billingPeriod.endDate}`,
        asOf: `${billingPeriod.endDate}T00:00:00Z`,
      },
      document: {
        clientId,
        currencyCode: billingCurrency,
        invoiceWindow: {
          start: billingPeriod.startDate,
          endExclusive: billingPeriod.endDate,
        },
      },
      obligations: eligibleContractObligations,
      taxContexts: contractTaxContexts,
      supplementalCharges: eligibleSupplementalCharges,
      projectCaps: projectBillingContext
        ? { ...projectBillingContext, invoiceCurrency: billingCurrency }
        : undefined,
      discountsAndAdjustments: {
        billingPeriod,
        discountCandidates: discountCandidates.map((discount) => ({
          ...discount,
          start_date: billingPeriod.startDate,
          end_date: null,
        })),
        adjustments: [],
      },
    });
    const canonicalFinalCharges = applyCanonicalLiveBillingResult(
      {
        tenant: this.tenant as string,
        charges: canonical.sourceCharges,
        totalAmount: canonical.sourceCharges.reduce(
          (sum, charge) => sum + charge.total,
          0,
        ),
        discounts: [],
        adjustments: [],
        finalAmount: canonical.subtotal,
        currency_code: billingCurrency,
      },
      canonical,
    );

    // Coded, unpriceable fixed lines travel with the result (like usage
    // statuses) so preview and generation refuse instead of billing short.
    const fixedLineBlockers = (canonical.diagnostics ?? []).flatMap(
      (diagnostic) =>
        (diagnostic.code === "FIXED_LINE_RATE_UNRESOLVED" ||
          diagnostic.code === "FIXED_LINE_NO_SERVICES") &&
        diagnostic.contractLineId
          ? [
              {
                code: diagnostic.code as FixedLineBlockerCode,
                message: diagnostic.message,
                contractLineId: diagnostic.contractLineId,
                contractLineName:
                  diagnostic.contractLineName ?? diagnostic.contractLineId,
              },
            ]
          : [],
    );
    // Fixed lines not charged because their repair starts later: shown, never refused.
    const fixedLineSkips = (canonical.diagnostics ?? []).flatMap((diagnostic) =>
      diagnostic.code === "FIXED_LINE_REPAIR_NOT_IN_EFFECT" &&
      diagnostic.contractLineId &&
      diagnostic.effectiveFrom
        ? [
            {
              code: "FIXED_LINE_REPAIR_NOT_IN_EFFECT" as const,
              message: diagnostic.message,
              contractLineId: diagnostic.contractLineId,
              contractLineName:
                diagnostic.contractLineName ?? diagnostic.contractLineId,
              effectiveFrom: diagnostic.effectiveFrom,
            },
          ]
        : [],
    );
    const usageStatusField = {
      ...(fixedLineSkips.length > 0 ? { fixedLineSkips } : {}),
      ...(usageServicePeriodStatuses.length > 0
        ? { usageServicePeriodStatuses }
        : {}),
      ...(fixedLineBlockers.length > 0 ? { fixedLineBlockers } : {}),
      ...(activeMarketplaceDerivedHolds.length > 0
        ? { marketplaceBillingHolds: activeMarketplaceDerivedHolds }
        : {}),
    };

    return projectBillingContext
      ? {
          ...canonicalFinalCharges,
          ...usageStatusField,
          projectCapThresholdCrossings: canonical.projectCapThresholdCrossings,
          warnings: runWarnings,
        }
      : { ...canonicalFinalCharges, ...usageStatusField };
  }

  /**
   * Dependent-only marketplace billing hold filter (EE). In CE or when a client
   * has zero active derived holds, returns inputs untouched with zero overhead.
   */
  private async filterHeldMarketplaceObligationsAndCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    billingCurrency: string,
    obligations: UnpricedContractBillingObligation[],
    supplementalCharges: IBillingCharge[],
  ): Promise<{
    obligations: UnpricedContractBillingObligation[];
    supplementalCharges: IBillingCharge[];
    activeDerivedHolds: IMarketplaceBillingHold[];
  }> {
    const normalizeBillingBoundaryIso = (value: string): string => {
      const trimmed = value.trim();
      if (trimmed.includes("T")) {
        const parsed = new Date(trimmed);
        if (!Number.isNaN(parsed.getTime())) {
          return parsed.toISOString();
        }
      }
      return `${toISODate(toPlainDate(trimmed))}T00:00:00.000Z`;
    };

    const holdResult = await evaluateClientMarketplaceBillingHolds(
      this.knex,
      this.tenant,
      {
        clientId,
        periodStart: normalizeBillingBoundaryIso(billingPeriod.startDate),
        periodEnd: normalizeBillingBoundaryIso(billingPeriod.endDate),
        targetCurrencyCode: billingCurrency,
      },
    );
    const activeDerivedHolds = holdResult.holds.filter(
      (hold) => hold.derivedChargeHeld,
    );
    if (activeDerivedHolds.length === 0) {
      return {
        obligations,
        supplementalCharges,
        activeDerivedHolds: [],
      };
    }

    const isHeldItem = (
      clientContractId: string | null | undefined,
      contractLineId: string | null | undefined,
      serviceId: string | null | undefined,
      configId: string | null | undefined,
    ): boolean => {
      if (!contractLineId || !serviceId) return false;
      return activeDerivedHolds.some(
        (hold) =>
          hold.contractLineId === contractLineId &&
          hold.serviceId === serviceId &&
          (!clientContractId || hold.clientContractId === clientContractId) &&
          (hold.configId === null ||
            (Boolean(configId) && hold.configId === configId)),
      );
    };

    const filteredObligations: UnpricedContractBillingObligation[] = [];
    for (const obligation of obligations) {
      const facts = obligation.facts;
      const lineClientContractId = facts.line.clientContractId ?? null;
      const lineId =
        facts.line.contractLineId ??
        facts.line.clientContractLineId ??
        obligation.contractLineId ??
        null;

      if (facts.kind === "product" || facts.kind === "license") {
        const remainingServices = facts.services.filter(
          (svc) =>
            !isHeldItem(
              lineClientContractId,
              lineId,
              svc.serviceId,
              svc.configurationId ?? null,
            ),
        );
        if (remainingServices.length === 0) continue;
        filteredObligations.push(
          remainingServices.length === facts.services.length
            ? obligation
            : {
                ...obligation,
                facts: {
                  ...facts,
                  services: remainingServices,
                },
              },
        );
      } else if (facts.kind === "fixed") {
        if (facts.services.length > 0) {
          const remainingServices = facts.services.filter(
            (svc) =>
              !isHeldItem(
                lineClientContractId,
                lineId,
                svc.serviceId,
                svc.configurationId ?? null,
              ),
          );
          if (remainingServices.length === 0) continue;
          filteredObligations.push(
            remainingServices.length === facts.services.length
              ? obligation
              : {
                  ...obligation,
                  facts: {
                    ...facts,
                    services: remainingServices,
                  },
                },
          );
        } else if (
          facts.fallbackService &&
          isHeldItem(
            lineClientContractId,
            lineId,
            facts.fallbackService.serviceId,
            facts.fallbackService.configurationId ?? null,
          )
        ) {
          continue;
        } else {
          filteredObligations.push(obligation);
        }
      } else if (facts.kind === "usage") {
        const remainingActivity = facts.activity.filter(
          (act) => !isHeldItem(lineClientContractId, lineId, act.serviceId, null),
        );
        const remainingConfigs = facts.serviceConfigurations.filter(
          (cfg) =>
            !isHeldItem(
              lineClientContractId,
              lineId,
              cfg.serviceId,
              cfg.configurationId ?? null,
            ),
        );
        if (
          remainingActivity.length === 0 &&
          facts.activity.length > 0
        ) {
          continue;
        }
        filteredObligations.push(
          remainingActivity.length === facts.activity.length &&
            remainingConfigs.length === facts.serviceConfigurations.length
            ? obligation
            : {
                ...obligation,
                facts: {
                  ...facts,
                  activity: remainingActivity,
                  serviceConfigurations: remainingConfigs,
                },
              },
        );
      } else {
        filteredObligations.push(obligation);
      }
    }

    const filteredSupplementalCharges = supplementalCharges.filter((charge) => {
      const chargeRecord = charge as IBillingCharge & {
        serviceId?: string;
        config_id?: string;
        client_contract_id?: string;
      };
      return !isHeldItem(
        chargeRecord.client_contract_id ?? null,
        chargeRecord.client_contract_line_id ?? null,
        chargeRecord.serviceId ?? null,
        chargeRecord.config_id ?? null,
      );
    });

    return {
      obligations: filteredObligations,
      supplementalCharges: filteredSupplementalCharges,
      activeDerivedHolds,
    };
  }

  /**
   * The sole live-engine seam around the pure shared document calculation.
   * It deliberately adds no pricing behavior; keeping it as an instance seam
   * lets orchestration tests isolate loading/persistence from financial rules.
   */
  private calculateContractBillingDocument(
    input: Parameters<typeof calculateContractBilling>[0],
  ) {
    return calculateContractBilling(input);
  }

  /**
   * A ticket flagged into more than one project cannot be attributed without
   * guessing, so the resolver drops it (project_count = 1) and the biller is
   * told once per run which links to fix.
   *
   * Only tickets whose time this very run would have billed are reported: the
   * same uninvoiced/approved/billable time the loaders read, in the same window
   * (a project-target run ignores the period, exactly as the loaders do), and
   * for a project run only when one of the competing links points at the
   * project being invoiced. Otherwise one stale link would warn on every run
   * forever, with nothing at stake.
   */
  private async getAmbiguousTicketProjectWarnings(
    clientId: string,
    billingPeriod: IBillingPeriod,
    projectTarget?: CalculateBillingOptions["projectTarget"],
  ): Promise<string[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const query = db.table("tickets");
    // Shared with the resolver, so the warning can never claim time was dropped
    // that in fact billed.
    query.joinRaw(
      `JOIN (${ambiguousTicketProjectLinksQuery()}) ambiguous
         ON ambiguous.tenant = tickets.tenant
        AND ambiguous.ticket_id = tickets.ticket_id`,
    );
    query.where("tickets.client_id", clientId);
    if (projectTarget) {
      query.whereRaw(
        `EXISTS (SELECT 1 FROM project_ticket_links target_link
                  WHERE target_link.tenant = tickets.tenant
                    AND target_link.ticket_id = tickets.ticket_id
                    AND target_link.bill_under_project
                    AND target_link.project_id = ?)`,
        [projectTarget.projectId],
      );
      query.whereRaw(
        `EXISTS (SELECT 1 FROM time_entries te
                  WHERE te.tenant = tickets.tenant
                    AND te.work_item_type = 'ticket'
                    AND te.work_item_id = tickets.ticket_id
                    AND te.invoiced = false
                    AND te.approval_status = 'APPROVED'
                    AND te.billable_duration > 0
                    AND ${commercialTimeEntrySql('te')})`,
      );
    } else {
      query.whereRaw(
        `EXISTS (SELECT 1 FROM time_entries te
                  WHERE te.tenant = tickets.tenant
                    AND te.work_item_type = 'ticket'
                    AND te.work_item_id = tickets.ticket_id
                    AND te.invoiced = false
                    AND te.approval_status = 'APPROVED'
                    AND te.billable_duration > 0
                    AND ${commercialTimeEntrySql('te')}
                    AND te.start_time >= ?
                    AND te.end_time < ?)`,
        [billingPeriod.startDate, billingPeriod.endDate],
      );
    }
    const rows = await query
      .groupBy("tickets.ticket_number")
      .select<{ ticket_number: string }[]>("tickets.ticket_number");

    if (rows.length === 0) {
      return [];
    }

    const listed = rows.slice(0, 5).map((row) => row.ticket_number);
    const remainder = rows.length - listed.length;
    const tickets =
      remainder > 0 ? `${listed.join(", ")} and ${remainder} more` : listed.join(", ");

    return [
      `Time on ticket(s) ${tickets} was not attributed to a project: each is linked to more than one project. ` +
        `Untick "Bill this ticket's time as project time" on the links that should not carry its time.`,
    ];
  }

  private async getProjectMaterialCurrencyWarnings(
    clientId: string,
    projectId: string,
    invoiceCurrency: string,
  ): Promise<string[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const rows = await tenantDb(this.knex, this.tenant)
      .table("project_materials")
      .where({
        client_id: clientId,
        project_id: projectId,
        is_billed: false,
      })
      .whereNot("currency_code", invoiceCurrency)
      .groupBy("currency_code")
      .select("currency_code")
      .count<{ currency_code: string; count: string }[]>({ count: "*" });

    return rows.map(
      (row) =>
        `${Number(row.count)} materials in ${row.currency_code} were skipped — invoice currency is ${invoiceCurrency}`,
    );
  }

  /**
   * A budget cap is minor units of the project's own billing currency, and the
   * engine has no exchange rate, so a cap denominated in anything other than
   * this invoice's currency is not applied (see `capAppliesToInvoiceCurrency`).
   * Reported here so the biller learns the cap is dormant from the run rather
   * than from an unexpectedly large invoice.
   */
  private getProjectCapCurrencyWarnings(
    context: ProjectBillingContext,
    invoiceCurrency: string,
    target?: CalculateBillingOptions["projectTarget"],
  ): string[] {
    return context.configs
      .filter(
        (config) =>
          config.cap_amount !== null &&
          (!target || config.project_id === target.projectId) &&
          !capAppliesToInvoiceCurrency(config.currency, invoiceCurrency),
      )
      .map(
        (config) =>
          `${config.project_name}'s budget cap is set in ${config.currency} but this invoice bills in ${invoiceCurrency}, ` +
          `so the cap was not applied. Set the project's billing currency to ${invoiceCurrency} and re-enter the cap.`,
      );
  }

  private async calculateProjectMilestoneCharges(
    context: ProjectBillingContext,
    client: IClient | undefined,
    billingPeriod: IBillingPeriod,
    billingCurrency: string,
    target?: CalculateBillingOptions["projectTarget"],
  ): Promise<ProjectScheduleCharge[]> {
    return this.calculateProjectScheduleCharges(
      "milestone",
      context,
      client,
      billingPeriod,
      billingCurrency,
      target,
    );
  }

  private async calculateProjectDepositCharges(
    context: ProjectBillingContext,
    client: IClient | undefined,
    billingPeriod: IBillingPeriod,
    billingCurrency: string,
    target?: CalculateBillingOptions["projectTarget"],
  ): Promise<ProjectScheduleCharge[]> {
    return this.calculateProjectScheduleCharges(
      "deposit",
      context,
      client,
      billingPeriod,
      billingCurrency,
      target,
    );
  }

  private async calculateProjectScheduleCharges(
    entryType: "milestone" | "deposit",
    context: ProjectBillingContext,
    client: IClient | undefined,
    billingPeriod: IBillingPeriod,
    billingCurrency: string,
    target?: CalculateBillingOptions["projectTarget"],
  ): Promise<ProjectScheduleCharge[]> {
    if (!client) {
      return [];
    }

    const selectedEntryIds = target?.entryIds ? new Set(target.entryIds) : null;
    const charges: ProjectScheduleCharge[] = [];

    // Project schedule charges have no contract line behind them at all — the
    // schedule entry hangs off the project. The project is therefore the only
    // segment-bearing record in the chain, so these charges resolve at the
    // work-item step or fall through to the client default (F030).
    const clientDefaultBillingProfileId =
      await this.getClientDefaultBillingProfileId(client.client_id);
    const projectProfileIds = await this.loadProjectBillingProfileIds(
      context.configs.map((config) => config.project_id),
    );

    for (const config of context.configs) {
      if (target) {
        if (config.project_id !== target.projectId) {
          continue;
        }
      } else if (config.invoice_mode !== "recurring") {
        continue;
      }

      const entries = context.entriesByConfigId.get(config.config_id) ?? [];
      const finalMilestone = entries.findLast(
        (entry) =>
          entry.entry_type === "milestone" && entry.status !== "canceled",
      );
      const depositReconciliation =
        entryType === "milestone" && finalMilestone
          ? computeDepositReconciliation(
              entries.map((entry) => ({
                entry_type: entry.entry_type,
                status: entry.status,
                computed_amount:
                  context.computedAmountsByEntryId.get(
                    entry.schedule_entry_id,
                  ) ?? 0,
              })),
              config.deposit_treatment,
            )
          : 0;

      for (const entry of entries) {
        if (
          entry.entry_type !== entryType ||
          entry.status !== "approved" ||
          (selectedEntryIds && !selectedEntryIds.has(entry.schedule_entry_id))
        ) {
          continue;
        }

        if (entry.frozen_amount === null) {
          throw new Error(
            `Approved project billing schedule entry ${entry.schedule_entry_id} has no frozen amount`,
          );
        }
        const computedAmount = entry.frozen_amount;
        const amount =
          entryType === "milestone" &&
          finalMilestone?.schedule_entry_id === entry.schedule_entry_id
            ? Math.max(0, computedAmount - depositReconciliation)
            : computedAmount;
        const effectiveTaxRegion =
          config.tax_region ??
          (await this.getClientDefaultTaxRegionCode(client.client_id)) ??
          undefined;
        let taxAmount = 0;
        let taxRate = 0;
        if (
          !client.is_tax_exempt &&
          config.is_taxable &&
          effectiveTaxRegion &&
          amount > 0
        ) {
          const taxResult = await new TaxService().calculateTax(
            client.client_id,
            amount,
            billingPeriod.endDate,
            effectiveTaxRegion,
            true,
            config.currency ?? billingCurrency,
          );
          taxAmount = taxResult.taxAmount;
          taxRate = taxResult.taxRate;
        }

        const scheduleChargeProfile = resolveChargeProfile({
          workItemBillingProfileId:
            projectProfileIds.get(config.project_id) ?? null,
          clientDefaultBillingProfileId,
        });

        charges.push({
          type:
            entryType === "milestone" ? "project_milestone" : "project_deposit",
          project_id: config.project_id,
          schedule_entry_id: entry.schedule_entry_id,
          project_name: config.project_name,
          project_number: config.project_number,
          phase_name:
            context.phaseNamesByEntryId.get(entry.schedule_entry_id) ?? null,
          project_billing_config_id: config.config_id,
          deposit_treatment: config.deposit_treatment,
          serviceName: entry.description,
          quantity: 1,
          rate: amount,
          total: amount,
          tax_amount: taxAmount,
          tax_rate: taxRate,
          tax_region: effectiveTaxRegion,
          is_taxable: config.is_taxable,
          non_taxable_explicit: config.is_taxable === false,
          billing_profile_id: scheduleChargeProfile.billingProfileId,
          billing_profile_source: scheduleChargeProfile.source,
        } as ProjectScheduleCharge);
      }
    }

    return charges;
  }

  async calculateUnresolvedNonContractChargesForExecutionWindow(input: {
    clientId: string;
    windowStart: ISO8601String;
    windowEnd: ISO8601String;
    selectedTimeEntryIds?: string[];
    selectedUsageRecordIds?: string[];
    /**
     * The client's own currency. Only the fallback: the listing resolves the
     * currency this work would be invoiced in from the same contract lines
     * generation reads (`resolveInvoiceCurrency`), so a cap left out of the
     * listing's arithmetic is exactly the cap generation leaves out. Passing
     * the client default as the answer made the two disagree for a client whose
     * currency moved after a contract was signed.
     */
    clientDefaultCurrency?: string | null;
  }): Promise<IBillingCharge[]> {
    return this.withPinnedTransaction(async () => {
      const billingPeriod: IBillingPeriod = {
        startDate: toISODate(toPlainDate(input.windowStart)),
        endDate: toISODate(toPlainDate(input.windowEnd)),
      };
      const context = await this.loadProjectBillingContext(input.clientId);
      const contractLines = await this.getClientContractLinesForBillingPeriod(input.clientId, billingPeriod);
      const lineCurrencies = contractLines.map((line) => line.currency_code);
      const fallbackCurrency =
        input.clientDefaultCurrency ??
        (lineCurrencies.some((code) => Boolean(code))
          ? undefined
          : await this.getTenantDefaultCurrency());
      const invoiceCurrency = resolveInvoiceCurrency(
        lineCurrencies,
        fallbackCurrency,
      );
      const selection = {
        timeEntryIds: input.selectedTimeEntryIds,
        usageRecordIds: input.selectedUsageRecordIds,
        invoiceCurrency,
      };
      const charges = context
        ? await this.calculateUnresolvedNonContractCharges(
            input.clientId,
            billingPeriod,
            selection,
            context,
          )
        : await this.calculateUnresolvedNonContractCharges(
            input.clientId,
            billingPeriod,
            selection,
          );
      return context
        ? applyProjectCapAdjustments(charges, {
            ...context,
            invoiceCurrency,
          }).charges
        : charges;
    });
  }

  /**
   * Eligible contract lines for a service on a date, carrying the profile
   * assignments the reconcile path needs to narrow a multi-candidate field
   * (F135). Returns candidates, not ids, so the shared disambiguation rule can
   * be applied instead of re-deriving it here.
   */

  private async getEligibleContractLinesForServiceAtDate(input: {
    clientId: string;
    serviceId: string;
    workDate: ISO8601String;
  }): Promise<
    Array<{
      client_contract_line_id: string;
      billing_profile_id: string | null;
      contract_billing_profile_id: string | null;
    }>
  > {
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const eligibleLinesQuery = db.table("client_contracts as cc");
    db.tenantJoin(
      eligibleLinesQuery,
      "contracts as c",
      "c.contract_id",
      "cc.contract_id",
    );
    db.tenantJoin(
      eligibleLinesQuery,
      "contract_lines as cl",
      "cl.contract_id",
      "c.contract_id",
    );
    db.tenantJoin(
      eligibleLinesQuery,
      "contract_line_services as cls",
      "cls.contract_line_id",
      "cl.contract_line_id",
    );

    // System-managed default contracts are not excluded: they carry ad-hoc time.
    whereLiveRecurringContractLine(eligibleLinesQuery, { excludeSystemManagedDefault: false }, { cc: "cc", ct: "c", cl: "cl" });

    const rows = await eligibleLinesQuery
      .where({
        "cc.client_id": input.clientId,
        "cls.service_id": input.serviceId,
      })
      .where("cc.start_date", "<=", input.workDate)
      .where(function (this: Knex.QueryBuilder) {
        this.whereNull("cc.end_date").orWhere(
          "cc.end_date",
          ">=",
          input.workDate,
        );
      })
      .distinct("cl.contract_line_id")
      .select(
        "cl.contract_line_id",
        "cl.billing_profile_id",
        "cc.billing_profile_id as contract_billing_profile_id",
      );

    return rows
      .filter(
        (row: any) =>
          typeof row.contract_line_id === "string" &&
          row.contract_line_id.length > 0,
      )
      .map((row: any) => ({
        client_contract_line_id: row.contract_line_id as string,
        billing_profile_id: (row.billing_profile_id as string | null) ?? null,
        contract_billing_profile_id:
          (row.contract_billing_profile_id as string | null) ?? null,
      }));
  }

  private async calculateUnresolvedNonContractCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    selection?: {
      timeEntryIds?: string[];
      usageRecordIds?: string[];
      invoiceCurrency?: string | null;
      excludeTimeEntryIds?: string[];
      /**
       * Set by invoice generation (not by the listing). When true, an item that
       * is unresolved *because more than one contract line covers its service*
       * may not be billed at catalog rate unless the biller has explicitly
       * chosen catalog pricing for it. See F139 and the migration
       * 20260818020000 for why the two unresolved reasons diverge here.
       */
      requireCatalogPricingDecision?: boolean;
    },
    projectBillingContext?: ProjectBillingContext | null,
    projectTarget?: CalculateBillingOptions["projectTarget"],
  ): Promise<IBillingCharge[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    // Naming records of one kind selects none of the other. No names at all selects everything.
    const namesTime = (selection?.timeEntryIds?.length ?? 0) > 0;
    const namesUsage = (selection?.usageRecordIds?.length ?? 0) > 0;
    const selectedTimeEntryIds =
      namesTime || (namesUsage && !projectTarget)
        ? new Set(selection?.timeEntryIds ?? [])
        : null;
    const selectedUsageRecordIds =
      namesTime || namesUsage
        ? new Set(selection?.usageRecordIds ?? [])
        : null;
    const excludedTimeEntryIds = new Set(selection?.excludeTimeEntryIds ?? []);
    const requireCatalogPricingDecision = Boolean(
      selection?.requireCatalogPricingDecision,
    );

    const db = tenantDb(this.knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    const unresolvedCharges: Array<ITimeBasedCharge | IUsageBasedCharge> = [];
    const defaultTaxRegion = await this.getClientDefaultTaxRegionCode(clientId);
    // Why each record stayed unresolved, keyed by entry/usage id. The engine
    // has always computed this and written it only to logs; carrying it onto
    // the charge is what lets the biller see whether catalog pricing is honest.
    const unresolvedReasonByRecordId = new Map<
      string,
      ContractLineSelectionReason
    >();
    // Items a contract *does* cover but whose line could not be chosen, and for
    // which no one has accepted catalog pricing. Collected rather than thrown
    // on first sight so the biller gets the whole list at once (F139).
    const blockedFromCatalogPricing: Array<{
      kind: "time_entry" | "usage_record";
      id: string;
      label: string;
    }> = [];
    const clientDefaultBillingProfileId =
      await this.getClientDefaultBillingProfileId(clientId);

    // L6a1/T0-2 seam stand-in: [] unless a contributor is registered and serves this tenant (SQL then unchanged).
    const contributors = await activeTimeEntryWorkContributors(this.tenant);
    const timeEntriesQuery = db.table<any>("time_entries");
    db.tenantJoin(
      timeEntriesQuery,
      "users",
      "time_entries.user_id",
      "users.user_id",
    );
    db.tenantJoin(
      timeEntriesQuery,
      "service_catalog",
      "service_catalog.service_id",
      "time_entries.service_id",
      { type: "left" },
    );
    // Ticket time counts as project time when its link says so, so the project
    // reached below is the phase's project for task time and the resolved link
    // project for ticket time.
    timeEntriesQuery.joinRaw(ticketProjectAttributionJoin("time_entries"));
    db.tenantJoin(
      timeEntriesQuery,
      "project_tasks",
      "time_entries.work_item_id",
      "project_tasks.task_id",
      { type: "left" },
    );
    db.tenantJoin(
      timeEntriesQuery,
      "project_phases",
      "project_tasks.phase_id",
      "project_phases.phase_id",
      { type: "left" },
    );
    db.tenantJoin(
      timeEntriesQuery,
      "projects",
      this.knex.raw(
        ticketProjectIdExpression("project_phases"),
      ) as unknown as string,
      "projects.project_id",
      // project_phases is null for ticket time, so the tenant predicate has to
      // come from the time entry rather than the (inferred) phase.
      { type: "left", rootTenantColumn: "time_entries.tenant" },
    );
    db.tenantJoin(
      timeEntriesQuery,
      "tickets",
      "time_entries.work_item_id",
      "tickets.ticket_id",
      { type: "left" },
    );

    const contributed = joinContributedTimeEntryWork(
      this.knex, this.tenant, timeEntriesQuery, contributors,
    );
    timeEntriesQuery
      .where({
        "time_entries.tenant": this.tenant,
      })
      .where("time_entries.invoiced", false)
      .whereRaw(commercialTimeEntrySql("time_entries"))
      .whereNull("time_entries.contract_line_id")
      .whereNotNull("time_entries.service_id")
      .where("time_entries.approval_status", "APPROVED")
      .where("time_entries.billable_duration", ">", 0)
      .where(function (this: Knex.QueryBuilder) {
        this.where("projects.client_id", clientId).orWhere(
          "tickets.client_id",
          clientId,
        );
        // L6a1/T0-2 seam stand-in
        if (contributed) this.orWhere(`${CONTRIBUTED_WORK_ALIAS}.client_id`, clientId);
      });

    if (projectTarget) {
      timeEntriesQuery.where("projects.project_id", projectTarget.projectId);
    } else {
      timeEntriesQuery
        .where("time_entries.start_time", ">=", billingPeriod.startDate)
        .where("time_entries.end_time", "<", billingPeriod.endDate);
    }

    const fixedPriceProjectIds =
      projectBillingContext?.configs
        .filter((config) => config.billing_model === "fixed_price")
        .map((config) => config.project_id) ?? [];
    if (fixedPriceProjectIds.length > 0) {
      timeEntriesQuery.where(function (this: Knex.QueryBuilder) {
        this.whereNull("projects.project_id").orWhereNotIn(
          "projects.project_id",
          fixedPriceProjectIds,
        );
      });
    }

    const timeEntries = await timeEntriesQuery.select(
      "time_entries.*",
      "service_catalog.service_name",
      "service_catalog.default_rate",
      "service_catalog.tax_rate_id",
      // Same customer-visible work-item fields as the contract-line loader,
      // so unresolved/catalog-priced time carries an identical snapshot.
      // L6a1/T0-2 seam stand-in: COALESCE with contributed work only when a contributor serves the tenant.
      ...(contributed
        ? [
            this.knex.raw(`COALESCE(tickets.ticket_number, ${CONTRIBUTED_WORK_ALIAS}.ticket_number) as ticket_number`),
            this.knex.raw(`COALESCE(tickets.title, ${CONTRIBUTED_WORK_ALIAS}.ticket_title) as ticket_title`),
          ]
        : ["tickets.ticket_number as ticket_number", "tickets.title as ticket_title"]),
      this.knex.raw(
        "tickets.attributes->>'description' as ticket_description",
      ),
      ...(contributed
        ? [this.knex.raw(`COALESCE(project_tasks.task_name, ${CONTRIBUTED_WORK_ALIAS}.project_task_name) as project_task_name`)]
        : ["project_tasks.task_name as project_task_name"]),
      "project_phases.phase_id as project_phase_id",
      "projects.project_id as project_id",
      this.knex.raw(
        contributed
          ? `COALESCE(tickets.billing_profile_id, projects.billing_profile_id, ${CONTRIBUTED_WORK_ALIAS}.billing_profile_id) as work_item_billing_profile_id`
          : "COALESCE(tickets.billing_profile_id, projects.billing_profile_id) as work_item_billing_profile_id",
      ),
      ...(contributed ? contributedSourceSelects(this.knex) : []),
      this.knex.raw(
        "COALESCE((SELECT SUM(a.minutes) FROM hour_block_time_allocations a " +
          "WHERE a.tenant = time_entries.tenant AND a.time_entry_id = time_entries.entry_id), 0) " +
          "as block_allocated_minutes",
      ),
    );

    for (const entry of timeEntries) {
      if (excludedTimeEntryIds.has(entry.entry_id)) {
        continue;
      }
      if (selectedTimeEntryIds && !selectedTimeEntryIds.has(entry.entry_id)) {
        continue;
      }
      if (!entry.service_id) {
        continue;
      }
      if (!projectTarget) {
        const workDate = toISODate(toPlainDate(entry.start_time));
        const eligibleLines =
          await this.getEligibleContractLinesForServiceAtDate({
            clientId,
            serviceId: entry.service_id,
            workDate,
          });
        // Profile-aware narrowing at generation time (F135): parallel
        // per-profile contracts carrying the same service are exactly the
        // multi-candidate case, and the work item's profile answers it.
        const selection = resolveDeterministicContractLineSelection(
          eligibleLines,
          { billingProfileId: entry.work_item_billing_profile_id ?? null },
        );
        const attributionDecision = buildContractLineAttributionDecision({
          kind: "time_entry",
          recordId: entry.entry_id,
          selection,
        });
        if (attributionDecision.action === "assign") {
          console.info("[billing_engine.reconcile.unresolved]", {
            event: "billing_engine.reconcile.unresolved",
            recordType: "time_entry",
            tenant: this.tenant,
            clientId,
            recordId: entry.entry_id,
            decision: "deterministic_single_match",
            reason: selection.reason,
            selectedContractLineId: attributionDecision.contractLineId,
            eligibleLineCount: eligibleLines.length,
            persisted: false,
            metric: { name: "unmatched_resolved_deterministically", value: 1 },
          });
          continue;
        }
        // The reason is what distinguishes "no contract covers this service"
        // (catalog rate is honest) from "a contract does, and we could not tell
        // which line" (catalog rate is wrong). Carried rather than only
        // logged, so billing can use the same reason without mutating the read
        // path (F137).
        unresolvedReasonByRecordId.set(
          entry.entry_id,
          attributionDecision.reason,
        );
        if (
          requireCatalogPricingDecision &&
          attributionDecision.reason !== "no_match" &&
          !entry.catalog_pricing_acknowledged_at
        ) {
          blockedFromCatalogPricing.push({
            kind: "time_entry",
            id: entry.entry_id,
            label: entry.service_name ?? entry.entry_id,
          });
        }
        console.info("[billing_engine.reconcile.unresolved]", {
          event: "billing_engine.reconcile.unresolved",
          recordType: "time_entry",
          tenant: this.tenant,
          clientId,
          recordId: entry.entry_id,
          decision:
            attributionDecision.reason === "no_match"
              ? "no_match"
              : "ambiguous",
          reason: attributionDecision.reason,
          selectedContractLineId: null,
          eligibleLineCount: eligibleLines.length,
          persisted: false,
          metric:
            selection.reason !== "no_match"
              ? { name: "unresolved_ambiguous_count", value: 1 }
              : undefined,
        });
      }

      // Bill the positive billable minutes; zero-billable entries are filtered
      // out of the loader, so the authoritative quantity can never be zero.
      // Unresolved (non-contract) entries have no contract-line rounding
      // config, so fall back to exact time rather than Math.ceil to a whole
      // hour, which overbilled every partial-hour entry.
      //
      // Prepaid hour blocks offset this bucket: minutes the entry burned from
      // an hour block (hour_block_time_allocations) were already paid for and
      // must not be billed here. Fully covered entries produce no charge; the
      // zero-dollar hour_block info line marks them invoiced downstream.
      const blockAllocatedMinutes = Math.max(
        0,
        Number(entry.block_allocated_minutes ?? 0),
      );
      const billableMinutes = Math.max(
        0,
        Number(entry.billable_duration) - blockAllocatedMinutes,
      );
      if (billableMinutes <= 0) {
        continue;
      }
      const duration = billableMinutes / 60;
      const phaseOverride = this.resolveProjectPhaseRateOverride(
        projectBillingContext ?? null,
        entry.project_phase_id,
        entry.service_id,
      );
      const effectiveServiceId =
        phaseOverride?.override_service_id ?? entry.service_id;
      const effectiveServiceName =
        phaseOverride?.override_service_name ?? entry.service_name;
      const effectiveTaxRateId =
        phaseOverride?.override_tax_rate_id ?? entry.tax_rate_id;
      const rate = Math.ceil(
        phaseOverride?.rate ??
          entry.custom_rate ??
          phaseOverride?.override_default_rate ??
          entry.default_rate ??
          0,
      );
      const total = Math.round(duration * rate);
      const { taxRegion: serviceTaxRegion, isTaxable } =
        await this.getTaxInfoFromService({
          service_id: effectiveServiceId,
          tax_rate_id: effectiveTaxRateId,
        });

      let taxAmount = 0;
      let taxRate = 0;
      const effectiveTaxRegion =
        serviceTaxRegion ?? defaultTaxRegion ?? undefined;
      if (!client.is_tax_exempt && isTaxable && effectiveTaxRegion) {
        try {
          const taxServiceInstance = new TaxService();
          const taxResult = await taxServiceInstance.calculateTax(
            client.client_id,
            total,
            billingPeriod.endDate,
            effectiveTaxRegion,
            true,
            selection?.invoiceCurrency || await this.getTenantDefaultCurrency(),
          );
          taxRate = taxResult.taxRate;
          taxAmount = taxResult.taxAmount;
        } catch (error) {
          console.error(
            `Error calculating tax for unresolved time entry ${entry.entry_id}:`,
            error,
          );
        }
      }

      const projectConfig = entry.project_id
        ? projectBillingContext?.configsByProjectId.get(entry.project_id)
        : undefined;
      const unresolvedTimeProfile = resolveChargeProfile({
        workItemBillingProfileId: entry.work_item_billing_profile_id ?? null,
        clientDefaultBillingProfileId,
      });
      unresolvedCharges.push({
        type: "time",
        serviceId: effectiveServiceId,
        serviceName: effectiveServiceName,
        userId: entry.user_id,
        duration,
        quantity: duration,
        rate,
        total,
        workItemSnapshot: buildTimeEntryWorkItemSnapshot(entry, {
          billedMinutes: billableMinutes,
          rateKind: 'uniform',
          uniformRate: rate,
          rate,
          netAmount: total,
          serviceId: effectiveServiceId ?? null,
          serviceName: effectiveServiceName ?? null,
        }),
        tax_amount: taxAmount,
        tax_rate: taxRate,
        tax_region: effectiveTaxRegion,
        entryId: entry.entry_id,
        is_taxable: isTaxable,
        servicePeriodStart: billingPeriod.startDate,
        servicePeriodEnd: billingPeriod.endDate,
        billingTiming: "arrears",
        billing_profile_id: unresolvedTimeProfile.billingProfileId,
        billing_profile_source: unresolvedTimeProfile.source,
        unresolved_reason:
          unresolvedReasonByRecordId.get(entry.entry_id) ?? null,
        ...(projectConfig?.billing_model === "time_and_materials"
          ? {
              project_id: projectConfig.project_id,
              project_name: projectConfig.project_name,
              project_number: projectConfig.project_number,
              project_billing_config_id: projectConfig.config_id,
            }
          : {}),
      } satisfies ITimeBasedCharge);
    }

    if (projectTarget) {
      return unresolvedCharges;
    }

    const usageRecordsQuery = db.table<any>("usage_tracking");
    db.tenantJoin(
      usageRecordsQuery,
      "service_catalog",
      "service_catalog.service_id",
      "usage_tracking.service_id",
      { type: "left" },
    );

    const usageRecords = await usageRecordsQuery
      .where({
        "usage_tracking.client_id": clientId,
        "usage_tracking.tenant": this.tenant,
        "usage_tracking.invoiced": false,
      })
      .where("usage_tracking.usage_date", ">=", billingPeriod.startDate)
      .where("usage_tracking.usage_date", "<", billingPeriod.endDate)
      .whereNull("usage_tracking.contract_line_id")
      .whereNotNull("usage_tracking.service_id")
      .select(
        "usage_tracking.*",
        "service_catalog.service_name",
        "service_catalog.default_rate",
        "service_catalog.item_kind",
        "service_catalog.tax_rate_id",
      );
    const unpricedProductUsage: typeof blockedFromCatalogPricing = [];

    for (const record of usageRecords) {
      if (
        selectedUsageRecordIds &&
        !selectedUsageRecordIds.has(record.usage_id)
      ) {
        continue;
      }
      if (!record.service_id) {
        continue;
      }
      const workDate = toISODate(toPlainDate(record.usage_date));
      const eligibleLines = await this.getEligibleContractLinesForServiceAtDate(
        {
          clientId,
          serviceId: record.service_id,
          workDate,
        },
      );
      // usage_tracking carries no work item, so there is no profile to narrow
      // with here — the reason surfacing below is the part that applies
      // symmetrically to usage (F141).
      const usageSelection =
        resolveDeterministicContractLineSelection(eligibleLines);
      const attributionDecision = buildContractLineAttributionDecision({
        kind: "usage_record",
        recordId: record.usage_id,
        selection: usageSelection,
      });
      if (attributionDecision.action === "assign") {
        console.info("[billing_engine.reconcile.unresolved]", {
          event: "billing_engine.reconcile.unresolved",
          recordType: "usage_record",
          tenant: this.tenant,
          clientId,
          recordId: record.usage_id,
          decision: "deterministic_single_match",
          reason: usageSelection.reason,
          selectedContractLineId: attributionDecision.contractLineId,
          eligibleLineCount: eligibleLines.length,
          persisted: false,
          metric: { name: "unmatched_resolved_deterministically", value: 1 },
        });
        continue;
      }
      unresolvedReasonByRecordId.set(
        record.usage_id,
        attributionDecision.reason,
      );
      if (
        requireCatalogPricingDecision &&
        attributionDecision.reason !== "no_match" &&
        !record.catalog_pricing_acknowledged_at
      ) {
        blockedFromCatalogPricing.push({
          kind: "usage_record",
          id: record.usage_id,
          label: record.service_name ?? record.usage_id,
        });
      }
      console.info("[billing_engine.reconcile.unresolved]", {
        event: "billing_engine.reconcile.unresolved",
        recordType: "usage_record",
        tenant: this.tenant,
        clientId,
        recordId: record.usage_id,
        decision:
          attributionDecision.reason === "no_match" ? "no_match" : "ambiguous",
        reason: attributionDecision.reason,
        selectedContractLineId: null,
        eligibleLineCount: eligibleLines.length,
        persisted: false,
        metric:
          usageSelection.reason !== "no_match"
            ? { name: "unresolved_ambiguous_count", value: 1 }
            : undefined,
      });

      if (
        requireCatalogPricingDecision &&
        record.item_kind === "product" &&
        (record.custom_rate ?? record.default_rate) == null
      ) {
        // A product without a catalog price (an imported order created it). 0 would be a price,
        // so generation refuses; the listing still shows the record.
        unpricedProductUsage.push({
          kind: "usage_record",
          id: record.usage_id,
          label: record.service_name ?? record.usage_id,
        });
        continue;
      }

      const quantity = Math.max(0, Number(record.quantity ?? 0));
      const rate = Math.ceil(record.custom_rate ?? record.default_rate ?? 0);
      const total = Math.ceil(quantity * rate);
      const { taxRegion: serviceTaxRegion, isTaxable } =
        await this.getTaxInfoFromService({
          service_id: record.service_id,
          tax_rate_id: record.tax_rate_id,
        });

      let taxAmount = 0;
      let taxRate = 0;
      const effectiveTaxRegion =
        serviceTaxRegion ?? defaultTaxRegion ?? undefined;
      if (!client.is_tax_exempt && isTaxable && effectiveTaxRegion) {
        try {
          const taxServiceInstance = new TaxService();
          const taxResult = await taxServiceInstance.calculateTax(
            client.client_id,
            total,
            billingPeriod.endDate,
            effectiveTaxRegion,
            true,
            selection?.invoiceCurrency || await this.getTenantDefaultCurrency(),
          );
          taxRate = taxResult.taxRate;
          taxAmount = taxResult.taxAmount;
        } catch (error) {
          console.error(
            `Error calculating tax for unresolved usage record ${record.usage_id}:`,
            error,
          );
        }
      }

      unresolvedCharges.push({
        type: "usage",
        serviceId: record.service_id,
        serviceName: record.service_name,
        quantity,
        rate,
        total,
        tax_amount: taxAmount,
        tax_rate: taxRate,
        tax_region: effectiveTaxRegion,
        usageId: record.usage_id,
        is_taxable: isTaxable,
        servicePeriodStart: billingPeriod.startDate,
        servicePeriodEnd: billingPeriod.endDate,
        billingTiming: "arrears",
        billing_profile_id: clientDefaultBillingProfileId,
        billing_profile_source: "client_default",
        unresolved_reason:
          unresolvedReasonByRecordId.get(record.usage_id) ?? null,
      } satisfies IUsageBasedCharge);
    }

    if (unpricedProductUsage.length > 0) {
      const names = [...new Set(unpricedProductUsage.map((item) => item.label))].join(", ");
      throw new UnresolvedCatalogPricingError(
        `Usage was recorded for products that have no catalog price (${names}). Set their price, then bill again.`,
        unpricedProductUsage,
      );
    }

    if (blockedFromCatalogPricing.length > 0) {
      // Refusing is the point: silently dropping these would replace one silent
      // default with another, and billing them at catalog rate is what this
      // guard exists to prevent. Naming them tells the biller exactly what to
      // act on.
      const names = blockedFromCatalogPricing
        .map((item) => item.label)
        .filter((label, index, all) => all.indexOf(label) === index)
        .join(", ");
      throw new UnresolvedCatalogPricingError(
        `A contract covers ${blockedFromCatalogPricing.length === 1 ? "this item" : "these items"} (${names}) but more than one contract line matched, ` +
          "so they cannot be billed at catalog rate. Assign a contract line to each, or explicitly choose catalog pricing for it.",
        blockedFromCatalogPricing,
      );
    }

    return unresolvedCharges;
  }

  /**
   * Zero-dollar informational lines for prepaid-hour-block consumption in the
   * invoice window: one `hour_block` charge per block with burn, carrying the
   * fully-covered entry ids so invoiceService marks them invoiced. Burns only
   * ever come from non-contract (block-eligible) entries, so a covered entry
   * is by construction never billed hourly — no double-billing.
   */
  private async calculateHourBlockUsageCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
  ): Promise<IHourBlockCharge[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const query = db.table("hour_block_time_allocations as hba");
    db.tenantJoin(query, "hour_blocks as hb", "hba.block_id", "hb.block_id");
    db.tenantJoin(
      query,
      "time_entries as te",
      "hba.time_entry_id",
      "te.entry_id",
    );
    db.tenantJoin(
      query,
      "service_catalog as sc",
      "hb.service_id",
      "sc.service_id",
      {
        type: "left",
      },
    );

    const rows = await query
      .where({
        "hb.client_id": clientId,
        "te.invoiced": false,
      })
      .whereRaw(commercialTimeEntrySql("te"))
      .whereNull("te.contract_line_id")
      .where("te.approval_status", "APPROVED")
      .where("te.start_time", ">=", billingPeriod.startDate)
      .where("te.end_time", "<", billingPeriod.endDate)
      .select(
        "hb.block_id",
        "hb.remaining_minutes",
        "hb.service_id",
        "sc.service_name as service_name",
        "hba.time_entry_id",
        "hba.minutes",
        "te.billable_duration",
      );

    const { aggregateHourBlockBurnRows, computeHourBlockCharges } =
      await import("./compute/computeHourBlockCharges");
    const blocks = aggregateHourBlockBurnRows(rows);

    return computeHourBlockCharges({ billingPeriod, blocks }).charges;
  }

  /**
   * Placeholder line for the client's document: the prepaid-block issuances a
   * run selects belong to the client, not to one contract line.
   */
  private documentScopeLine(clientId: string): IClientContractLine {
    return {
      client_contract_line_id: `document:${clientId}`,
      client_id: clientId,
    } as IClientContractLine;
  }

  /**
   * Data supply for the shared resolver's hourBlockDraw family: the
   * allocation rows of one contract line's own blocks inside its service
   * period, oldest block first. Which of them count is the resolver's call.
   */
  /**
   * Work dated before the first period the contract line service repair applies
   * to stays unbilled, as the earlier period left it. Returns, per repaired
   * service, the earliest date its work may bill on: a later invoice must not
   * carry that work forward.
   */
  private async repairedWorkFloors(
    clientContractLine: IClientContractLine,
    configs: Array<{ serviceId: string; baseConfig: { repair_effective_from?: string | null } }>,
    servicePeriodStart: string,
  ): Promise<Map<string, string>> {
    const floors = new Map<string, string>();
    const anchors = [...new Set(configs.flatMap(({ baseConfig }) =>
      baseConfig.repair_effective_from ? [baseConfig.repair_effective_from] : []))];
    if (anchors.length === 0) return floors;
    const db = tenantDb(this.knex, this.tenant!);
    const byAnchor = new Map<string, string>();
    for (const anchor of anchors) {
      const periods = await db.table("recurring_service_periods")
        .where({ obligation_id: clientContractLine.client_contract_line_id })
        .where("service_period_start", ">=", anchor)
        .whereNotIn("lifecycle_state", ["archived", "superseded"])
        .min({ first: "service_period_start" })
        .first();
      byAnchor.set(anchor, repairFirstPeriodStart(
        anchor,
        periods?.first ? [toISODate(toPlainDate(periods.first))] : [],
        servicePeriodStart,
      ));
    }
    for (const { serviceId, baseConfig } of configs) {
      if (baseConfig.repair_effective_from) floors.set(serviceId, byAnchor.get(baseConfig.repair_effective_from)!);
    }
    return floors;
  }

  /**
   * Earlier invoice-claimed windows whose approved time rides this line's
   * next invoice (see lateHourlyTime.ts). The hourly load and the block draw
   * lines read the same windows, so late time is priced, covered and shown on
   * the same invoice, once.
   */
  private async loadCarriedWindowsForLine(
    clientContractLine: IClientContractLine,
    before: ISO8601String,
    periodEndExclusive: ISO8601String,
  ) {
    return loadCarriedForwardWindows(this.knex, this.tenant as string, {
      obligationIds: [
        ...new Set(
          [
            clientContractLine.client_contract_line_id,
            clientContractLine.contract_line_id,
          ].filter((id): id is string => Boolean(id)),
        ),
      ],
      before,
      periodEndExclusive,
    });
  }

  private async loadHourBlockDrawRows(
    clientId: string,
    clientContractLine: IClientContractLine,
    timing: ResolvedRecurringChargeTiming,
  ): Promise<HourBlockDrawSupplyRow[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    const db = tenantDb(this.knex, this.tenant);
    const query = db.table("hour_block_time_allocations as hba");
    db.tenantJoin(query, "hour_blocks as hb", "hba.block_id", "hb.block_id");
    db.tenantJoin(
      query,
      "time_entries as te",
      "hba.time_entry_id",
      "te.entry_id",
    );
    db.tenantJoin(
      query,
      "service_catalog as sc",
      "hb.service_id",
      "sc.service_id",
      { type: "left" },
    );

    const carriedWindows = await this.loadCarriedWindowsForLine(
      clientContractLine,
      timing.servicePeriodStartExclusive,
      timing.servicePeriodEndExclusive,
    );
    query
      .where({
        "hb.client_id": clientId,
        "te.invoiced": false,
      })
      .whereRaw("? = ?", [
        blockOwnerAtDate(this.knex, this.tenant,
          this.knex.raw("COALESCE(te.work_date::text, to_char(te.start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD'))"),
          "contract_line_id"),
        clientContractLine.contract_line_id,
      ])
      .whereRaw(commercialTimeEntrySql("te"))
      .where("te.approval_status", "APPROVED");
    if (carriedWindows.length === 0) {
      query
        .where("te.start_time", ">=", timing.servicePeriodStartExclusive)
        .where("te.end_time", "<", timing.servicePeriodEndExclusive);
    } else {
      query.where(function (this: Knex.QueryBuilder) {
        this.where(function (this: Knex.QueryBuilder) {
          this.where("te.start_time", ">=", timing.servicePeriodStartExclusive).where(
            "te.end_time",
            "<",
            timing.servicePeriodEndExclusive,
          );
        });
        // Late time dated in an earlier, already-invoiced window draws the
        // block valid on its work date; its draw line rides this invoice with
        // the entry (same windows and line rule as the hourly load).
        for (const window of carriedWindows) {
          this.orWhere(function (this: Knex.QueryBuilder) {
            this.where("te.contract_line_id", clientContractLine.contract_line_id)
              .where("te.start_time", ">=", window.startInclusive)
              .where("te.start_time", "<", window.endExclusive);
          });
        }
      });
    }
    return await query
      .orderBy("hb.purchased_at", "asc")
      .orderBy("hb.block_id", "asc")
      .select(
        "hb.block_id",
        "hb.status as block_status",
        "hb.remaining_minutes",
        "hb.service_id",
        "sc.service_name as service_name",
        "hba.time_entry_id",
        "hba.minutes",
        "te.billable_duration",
      );
  }

  /**
   * Data supply for the shared resolver's prepaidBlock family: the selected
   * issuances with their block configuration, as stored. Whether each is
   * scheduled, due and fully configured is the resolver's call.
   */
  private async loadPrepaidBlockIssuanceSupply(
    clientId: string,
    billingPeriod: IBillingPeriod,
    issuanceIds: string[],
  ): Promise<PrepaidBlockIssuanceSupply[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    const tenant = this.tenant;
    const db = tenantDb(this.knex, tenant);

    const query = db.table("contract_line_block_issuances as cbi");
    db.tenantJoin(
      query,
      "contract_line_prepaid_blocks as cfg",
      "cfg.contract_line_id",
      "cbi.contract_line_id",
    );
    db.tenantJoin(
      query,
      "contract_lines as cl",
      "cl.contract_line_id",
      "cbi.contract_line_id",
    );
    db.tenantJoin(query, "contracts as ct", "ct.contract_id", "cl.contract_id");
    db.tenantJoin(
      query,
      "service_catalog as sc",
      "sc.service_id",
      "cfg.sold_as_service_id",
      { type: "left" },
    );
    const issuances = await query
      .where("cbi.client_id", clientId)
      .where("cl.is_active", true)
      .whereIn("cbi.issuance_id", issuanceIds)
      .orderBy("cbi.due_date", "asc")
      .orderBy("cbi.issuance_id", "asc")
      .select(
        "cbi.issuance_id",
        "cbi.contract_line_id",
        "cbi.client_contract_id",
        "cbi.status",
        "cbi.due_date",
        "cfg.block_minutes",
        "cfg.expiry_months",
        "cfg.sold_as_service_id",
        "ct.currency_code as contract_currency_code",
        "ct.contract_name",
        "cl.billing_profile_id as line_billing_profile_id",
        "cl.location_id as line_location_id",
        "sc.service_name as sold_as_service_name",
        "sc.tax_rate_id as sold_as_tax_rate_id",
      );

    const found = new Set(issuances.map((row: any) => row.issuance_id));
    const missing = issuanceIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new Error(
        `Prepaid block issuance ${missing.join(", ")} was not found for this client, or its line is inactive or no longer has a prepaid block configuration.`,
      );
    }

    const clientDefaultBillingProfileId =
      await this.getClientDefaultBillingProfileId(clientId);
    // Both sides of the readiness check are on the tenant business date; the
    // due date is read TZ-independently from the date column.
    const readyAsOf = await resolvePrepaidBlockBusinessDate(this.knex, tenant);
    const pricingByLine = await loadPrepaidBlockPriceTerms(
      this.knex,
      tenant,
      issuances.map((row: any) => row.contract_line_id),
    );

    const supplies: PrepaidBlockIssuanceSupply[] = [];
    for (const row of issuances) {
      const scopeRows = await db
        .table("contract_line_services")
        .where({ contract_line_id: row.contract_line_id })
        .select("service_id");
      const pricing = pricingByLine.get(row.contract_line_id);
      if (!pricing) {
        throw new Error(
          `Prepaid block line ${row.contract_line_id} no longer has a prepaid block configuration.`,
        );
      }
      supplies.push({
        issuanceId: row.issuance_id,
        contractLineId: row.contract_line_id,
        clientContractId: row.client_contract_id,
        contractName: row.contract_name,
        blockMinutes: Number(row.block_minutes),
        pricing,
        expiryMonths:
          row.expiry_months === null || row.expiry_months === undefined
            ? null
            : Number(row.expiry_months),
        scopeServiceIds: scopeRows.map((scope: any) => scope.service_id),
        soldAsServiceId: row.sold_as_service_id,
        serviceName: row.sold_as_service_name ?? "Prepaid block",
        soldAsTaxRateId: row.sold_as_tax_rate_id,
        currencyCode: row.contract_currency_code,
        locationId: row.line_location_id ?? null,
        taxDate: billingPeriod.endDate,
        servicePeriodStart: billingPeriod.startDate,
        servicePeriodEnd: billingPeriod.endDate,
        status: row.status,
        dueDate:
          toPrepaidBlockDateOnly(row.due_date) ??
          String(row.due_date).slice(0, 10),
        readyAsOf,
        billingProfile: {
          contractLineBillingProfileId: row.line_billing_profile_id ?? null,
          clientDefaultBillingProfileId,
        },
      });
    }
    return supplies;
  }

  /**
   * Data supply for the shared resolver's cadencePrepaidBlock family: the
   * line's stored block terms (null unless the block is cadence-issued) and the
   * cadence rollover is counted on. Whether a period is due, and the block's
   * dates and price, are the resolver's call.
   */
  private async loadCadencePrepaidBlockSupply(
    clientId: string,
    line: IClientContractLine,
  ): Promise<CadencePrepaidBlockSupply | null> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    const db = tenantDb(this.knex, this.tenant);
    const query = db.table("contract_line_prepaid_blocks as cfg");
    db.tenantJoin(
      query,
      "service_catalog as sc",
      "sc.service_id",
      "cfg.sold_as_service_id",
      { type: "left" },
    );
    const cfg = await query
      .where("cfg.contract_line_id", line.contract_line_id)
      .where("cfg.issue_mode", "cadence")
      .first(
        "cfg.block_minutes",
        "cfg.rollover_periods",
        "cfg.sold_as_service_id",
        "sc.service_name as sold_as_service_name",
        "sc.tax_rate_id as sold_as_tax_rate_id",
      );
    if (!cfg) return null;

    const scopeRows = await db
      .table("contract_line_services")
      .where({ contract_line_id: line.contract_line_id })
      .select("service_id");

    const isClientCadence =
      (line as { is_system_managed_default?: boolean | null })
        .is_system_managed_default === true ||
      resolveCadenceOwner(line.cadence_owner) === "client";
    let cadence: CadenceAdvanceRule;
    if (isClientCadence) {
      const clientRow = await db
        .table("clients")
        .where({ client_id: clientId })
        .first("billing_cycle");
      const settings = await db
        .table("client_billing_settings")
        .where({ client_id: clientId })
        .first(
          "billing_cycle_anchor_day_of_month",
          "billing_cycle_anchor_month_of_year",
          "billing_cycle_anchor_day_of_week",
          "billing_cycle_anchor_reference_date",
        );
      const cycleOverrides = await loadLineCycleOverrides(this.knex, this.tenant, {
        clientIds: [clientId],
        contractLineIds: [line.contract_line_id],
      });
      const billingCycle = (cycleOverrides.get(line.contract_line_id) ??
        clientRow?.billing_cycle ??
        "monthly") as BillingCycleType;
      cadence = {
        owner: "client",
        billingCycle,
        anchor: normalizeAnchorSettingsForCycle(billingCycle, {
          dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? null,
          monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? null,
          dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? null,
          referenceDate: settings?.billing_cycle_anchor_reference_date
            ? ensureUtcMidnightIsoDate(
              new Date(settings.billing_cycle_anchor_reference_date).toISOString(),
            )
            : null,
        }),
      };
    } else {
      cadence = {
        owner: "contract",
        billingCycle: (line.billing_frequency ?? "monthly") as BillingCycleType,
        anchorDate: resolveContractCadenceAnchorDate({
          assignmentStartDate: toISOTimestamp(toPlainDate(line.start_date)),
        }).slice(0, 10),
      };
    }

    return {
      contractLineId: line.contract_line_id,
      blockMinutes: Number(cfg.block_minutes),
      pricing: await loadPrepaidBlockPriceTermsForLine(
        this.knex,
        this.tenant,
        line.contract_line_id,
      ),
      rolloverPeriods: Number(cfg.rollover_periods ?? 0),
      scopeServiceIds: scopeRows.map((scope: any) => scope.service_id),
      soldAsServiceId: cfg.sold_as_service_id ?? null,
      serviceName: cfg.sold_as_service_name ?? "Prepaid block",
      soldAsTaxRateId: cfg.sold_as_tax_rate_id ?? null,
      cadence,
    };
  }

  async projectClientCadenceLineValues(input: ClientCadenceValueProjectionInput): Promise<ClientCadenceLineValue[]> {
    const { clientId, tenant } = input;
    const asOf = toISOTimestamp(toPlainDate(new Date().toISOString()));
    const lines = await this.getClientContractLinesForBillingPeriod(
      clientId, { startDate: asOf }, false, [...input.affectedPeriods.keys()],
    );
    const transitionsByLine = new Map<string, IRecurringServicePeriodRecord[]>();
    for (const record of input.transitionRecords) {
      const id = record.sourceObligation.obligationId;
      const records = transitionsByLine.get(id) ?? [];
      records.push(record);
      transitionsByLine.set(id, records);
    }

    const result: ClientCadenceLineValue[] = [];
    for (const line of lines) {
      if (!line.contract_id) continue;
      const coverageStart = line.coverage_start_date ?? line.start_date;
      const coverageEnd = line.coverage_end_date;
      const hasEnded = coverageEnd != null && coverageEnd <= asOf.slice(0, 10);
      let comparisonCoverage: { start: ISO8601String; end: ISO8601String } | undefined;
      if (line.cadence_owner === "client") {
        // Use the earliest changeable coverage for a live line, and keep the
        // latest outstanding comparison for a line or assignment that ended.
        const periods = input.affectedPeriods.get(line.contract_line_id)?.get(line.client_contract_id ?? "");
        for (const period of periods ?? []) {
          const start = period.start.slice(0, 10);
          const end = period.end.slice(0, 10);
          const overlapStart = start > coverageStart ? start : coverageStart;
          const overlapEnd = coverageEnd && coverageEnd < end ? coverageEnd : end;
          if (overlapStart >= overlapEnd) continue;
          if (!comparisonCoverage || (hasEnded
            ? overlapEnd > comparisonCoverage.end
            : overlapStart < comparisonCoverage.start)) {
            comparisonCoverage = { start: overlapStart, end: overlapEnd };
          }
        }
        if (!comparisonCoverage) continue;
      } else if (hasEnded) {
        continue;
      }
      const historicalCoverage = hasEnded ? comparisonCoverage : undefined;
      const projected = await projectLinePeriodValues({
        line: {
          ...line,
          contract_id: line.contract_id,
          coverage_start_date: comparisonCoverage?.start ?? line.coverage_start_date,
        },
        asOf: historicalCoverage
          ? toISODate(toPlainDate(historicalCoverage.end).subtract({ days: 1 }))
          : comparisonCoverage?.start ?? asOf,
        historicalCoverage,
        current: input.currentScheduleFor(line.contract_line_id),
        proposed: input.proposedScheduleFor(line.contract_line_id),
        cadenceBlock: await this.loadCadencePrepaidBlockSupply(clientId, line),
        contractPeriod: (frequency, sampleDate) => {
          const definition = this.getContractCadenceDefinition(frequency);
          const [period] = definition?.generator({
            rangeStart: sampleDate,
            rangeEnd: toISOTimestamp(toPlainDate(sampleDate).add({ days: 1 })),
            anchorDate: resolveContractCadenceAnchorDate({
              assignmentStartDate: toISOTimestamp(toPlainDate(line.start_date)),
            }),
            duePosition: resolveEffectiveBillingTiming(line.contract_line_type, line.billing_timing),
            sourceObligation: { tenant, obligationId: line.contract_line_id, chargeFamily: "fixed" },
            maxPeriods: 1,
          }) ?? [];
          return period ? { start: period.start, end: period.end } : null;
        },
        transitionRecords: (transitionsByLine.get(line.contract_line_id) ?? []).filter(record => {
          const start = (record.activityWindow?.start ?? record.servicePeriod.start).slice(0, 10);
          const end = (record.activityWindow?.end ?? record.servicePeriod.end).slice(0, 10);
          return end > coverageStart && (!coverageEnd || start < coverageEnd);
        }),
        transitionTiming: (record) =>
          this.buildRecurringTimingSelectionsFromPersistedRecords([record])[line.contract_line_id][
            streamForChargeFamily(record.sourceObligation.chargeFamily)
          ]!,
        resolveCharges: async ({ start, end }, timings, cadenceBlock) =>
          (await this.resolveLineCharges({
            clientId,
            line,
            billingPeriod: { tenant, startDate: start, endDate: end },
            // This adapter always supplies the stream timing. Use the persisted
            // selection mode so absent streams cannot derive a due period.
            timings,
            timingSource: "persisted",
            families: PERIOD_VALUE_FAMILIES,
            pools: "ignore",
            periodValueProjection: { cadenceBlock },
          })).charges,
      });
      if (projected) result.push(projected);
    }
    return result;
  }

  private async getClientContractLinesForBillingPeriod(
    clientId: string,
    billingPeriod: { startDate: ISO8601String; endDate?: ISO8601String },
    includeServiceConfigurations = false,
    affectedObligationIds: string[] = [],
  ): Promise<InvoiceContractLine[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    const knex = this.knex;
    if (!knex) {
      throw new Error("Database connection not initialized");
    }

    const db = tenantDb(knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    console.log(
      `[BillingEngine] Loading contract lines for client ${clientId}, period: ${billingPeriod.startDate} to ${billingPeriod.endDate}`,
    );

    // Query contract lines via client-owned client_contracts -> contracts -> contract_lines.
    // template_contract_id is provenance for draft/review flows only; live billing must
    // read the cloned lines from cc.contract_id.
    const clientContractLinesQuery = db.table<any>("client_contracts as cc");
    db.tenantJoin(
      clientContractLinesQuery,
      "contracts as c",
      "c.contract_id",
      "cc.contract_id",
    );
    db.tenantJoin(
      clientContractLinesQuery,
      "contract_lines as cl",
      "cl.contract_id",
      "c.contract_id",
    );

    // Same definition of a live line as the period materializer and the
    // materialization guard (cc + contract + line all active). The engine
    // includes default contracts to bill ad-hoc time.
    const previewUpcomingLines = billingPeriod.endDate === undefined;
    whereLiveRecurringContractLine(clientContractLinesQuery, { excludeSystemManagedDefault: previewUpcomingLines }, { cc: "cc", ct: "c", cl: "cl" });
    const assignmentOverlapsStart = (builder: Knex.QueryBuilder) =>
      builder.where("cc.end_date", ">=", billingPeriod.startDate).orWhereNull("cc.end_date");
    if (billingPeriod.endDate) {
      // A contract starting exactly at the window end is outside the window.
      clientContractLinesQuery
        .where("cc.start_date", "<", billingPeriod.endDate)
        .where(assignmentOverlapsStart);
    } else {
      clientContractLinesQuery
        .whereNotNull("cl.billing_timing")
        .where((builder) => {
          builder.where((upcoming) => {
            upcoming.where(assignmentOverlapsStart).where((line) => {
              line.whereNull("cl.end_date").orWhere("cl.end_date", ">", billingPeriod.startDate);
            });
          });
          if (affectedObligationIds.length > 0) {
            builder.orWhere((affected) => {
              affected.where("cl.cadence_owner", "client").whereIn("cl.contract_line_id", affectedObligationIds);
            });
          }
        })
        .orderBy(["c.contract_name", "cl.contract_line_name", "cc.client_contract_id"]);
    }

    const clientContractLines: InvoiceContractLine[] = await clientContractLinesQuery
      .where({
        "cc.client_id": clientId,
        "cc.tenant": this.tenant,
      })
      .select(
        // Map to IClientContractLine interface
        "cl.contract_line_id as client_contract_line_id", // Use contract_line_id as the identifier
        "cc.client_id",
        "cl.contract_line_id",
        "cl.service_category",
        "cc.start_date",
        "cc.end_date",
        // The line's own flag (the scope guarantees the assignment is active
        // too), so the `line.is_active` checks downstream test the line.
        "cl.is_active",
        // Authored line bounds narrow the assignment window; resolved below.
        "cl.start_date as line_start_date",
        "cl.end_date as line_end_date",
        "cc.client_contract_id",
        "cc.template_contract_id",
        "c.contract_id",
        "c.contract_name",
        "c.is_system_managed_default",
        "c.currency_code",
        "cl.contract_line_name",
        "cl.contract_line_type",
        "cl.billing_frequency",
        "cl.billing_timing",
        "cl.cadence_owner",
        "cl.custom_rate",
        "cl.enable_proration",
        "cl.location_id",
        // Steps 2 and 3 of the billing-profile resolution chain, loaded with
        // the line so charge attribution needs no extra round trip.
        "cl.billing_profile_id",
        "cc.billing_profile_id as contract_billing_profile_id",
        knex.raw("cc.tenant as tenant"),
      );

    console.log(
      `[BillingEngine] Found ${clientContractLines.length} contract lines for client ${clientId}:`,
      JSON.stringify(clientContractLines, null, 2),
    );

    const tenantDefaultCurrency = clientContractLines.some((plan: any) => !plan.currency_code)
      ? await this.getTenantDefaultCurrency()
      : null;

    // Convert dates from the DB into plain ISO strings and normalize values.
    // `start_date`/`end_date` stay the contract assignment window (the cadence
    // anchor is the assignment start, matching the service-period materializer);
    // the authored line bounds are carried separately as a coverage window. The
    // assignment end is an inclusive last day, the line end is half-open, so the
    // intersection is computed in exclusive space.
    clientContractLines.forEach((plan: any) => {
      // Legacy contracts may have no currency. Resolve them through the same
      // effective tenant default currency used by price preview.
      plan.currency_code = plan.currency_code || tenantDefaultCurrency;
      const billingWindow = resolveContractLineBillingWindow(
        { start_date: plan.start_date, end_date: plan.end_date },
        { start_date: plan.line_start_date, end_date: plan.line_end_date },
      );
      plan.start_date = billingWindow.anchorStart;
      plan.end_date = billingWindow.inclusiveEnd;
      plan.coverage_start_date = billingWindow.coverageStart;
      plan.coverage_end_date = billingWindow.coverageEndExclusive;
      delete plan.line_start_date;
      delete plan.line_end_date;

      // Normalize billing_timing. Hourly/Usage lines always bill in arrears, so a
      // stale stored 'advance' can never reach the timing selection or the
      // advance duplicate guard below.
      plan.billing_timing = resolveEffectiveBillingTiming(
        plan.contract_line_type,
        plan.billing_timing,
      );
      plan.cadence_owner = resolveCadenceOwner(plan.cadence_owner);
      plan.is_system_managed_default = plan.is_system_managed_default === true;

      // custom_rate is already stored in cents in the database, just parse it
      if (plan.custom_rate !== null && plan.custom_rate !== undefined) {
        const parsedRate =
          typeof plan.custom_rate === "string"
            ? parseFloat(plan.custom_rate)
            : Number(plan.custom_rate);
        plan.custom_rate = Number.isFinite(parsedRate)
          ? Math.round(parsedRate)
          : null;
      }

      // Set defaults for recurring coverage settlement.
      plan.enable_proration = plan.enable_proration ?? false;
    });

    if (includeServiceConfigurations) {
      const configsByLine = await loadConfiguredServicesByLine(
        knex, this.tenant, clientContractLines.map((line) => line.contract_line_id),
      );
      for (const line of clientContractLines) {
        line.configuredServices = configsByLine.get(line.contract_line_id) ?? [];
      }
    }
    return previewUpcomingLines
      ? clientContractLines.filter((line) =>
          !line.coverage_start_date || !line.coverage_end_date
          || line.coverage_start_date < line.coverage_end_date)
      : clientContractLines;
  }

  private async getClientContractLinesAndCycle(
    clientId: string,
    billingPeriod: IBillingPeriod,
  ): Promise<{
    clientContractLines: InvoiceContractLine[];
    billingCycle: string;
  }> {
    const clientContractLines =
      await this.getClientContractLinesForBillingPeriod(
        clientId,
        billingPeriod,
        true,
      );
    const billingCycle = await this.getBillingCycle(
      clientId,
      billingPeriod.startDate,
    );

    return { clientContractLines, billingCycle };
  }

  private async getBillingCycle(
    clientId: string,
    date: ISO8601String = toISODate(Temporal.Now.plainDateISO()),
  ): Promise<string> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    const result = (await db
      .table("client_billing_cycles")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .where("effective_date", "<=", date)
      .orderBy("effective_date", "desc")
      .first()) as IClientContractLineCycle | undefined;

    if (!result) {
      // Check again for existing cycle to handle race conditions
      const existingCycle = await db
        .table("client_billing_cycles")
        .where({
          client_id: clientId,
          tenant: this.tenant,
        })
        .first();

      if (existingCycle) {
        return existingCycle.billing_cycle;
      }

      try {
        const defaultCycle: Partial<IClientContractLineCycle> = {
          client_id: clientId,
          billing_cycle: "monthly",
          effective_date: "2023-01-01T00:00:00Z",
          tenant: this.tenant,
        };

        await db.table("client_billing_cycles").insert(defaultCycle);
      } catch (error) {
        // If insert fails due to race condition, get the existing record
        const cycle = await db
          .table("client_billing_cycles")
          .where({
            client_id: clientId,
            tenant: this.tenant,
          })
          .first();

        if (!cycle) {
          throw new Error(
            `Failed to create or retrieve billing cycle for client ${clientId} in tenant ${this.tenant}`,
          );
        }

        return cycle.billing_cycle;
      }
      return "monthly" as BillingCycleType;
    }

    return result.billing_cycle as BillingCycleType;
  }

  private async validateBillingPeriod(
    clientId: string,
    startDate: ISO8601String,
    endDate: ISO8601String,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      await this.initKnex();
      if (!this.tenant) {
        return {
          success: false,
          error: "tenant context not found",
        };
      }

      const db = tenantDb(this.knex, this.tenant);
      const client = await db
        .table("clients")
        .where({
          client_id: clientId,
          tenant: this.tenant,
        })
        .first();
      if (!client) {
        return {
          success: false,
          error: `Client ${clientId} not found in tenant ${this.tenant}`,
        };
      }

      const cycles = await db
        .table("client_billing_cycles")
        .where({
          client_id: clientId,
          tenant: this.tenant,
        })
        // [start, end) semantics: a cycle starting exactly on endDate is not inside the period.
        .where("effective_date", "<", endDate)
        .orderBy("effective_date", "asc");

      let currentCycle = null;
      for (const cycle of cycles) {
        const cycleDate = toPlainDate(cycle.effective_date);
        const start = toPlainDate(startDate);
        const end = toPlainDate(endDate);
        if (Temporal.PlainDate.compare(cycleDate, start) <= 0) {
          currentCycle = cycle;
        } else if (
          Temporal.PlainDate.compare(cycleDate, start) > 0 &&
          Temporal.PlainDate.compare(cycleDate, end) < 0
        ) {
          return {
            success: false,
            error: "Invoice period cannot span billing cycle change",
          };
        }
      }

      if (!currentCycle) {
        // If no cycle found, create default monthly cycle
        await this.getBillingCycle(clientId, startDate);
      }

      return { success: true };
    } catch (err) {
      return {
        success: false,
        error:
          err instanceof Error
            ? err.message
            : "Failed to validate billing period",
      };
    }
  }
  /**
   * Preview the fixed-price charge total (pre-tax cents) for each Fixed contract
   * line whose persisted recurring service period settles within the given
   * INVOICE WINDOW, reusing the EXACT path generation uses for persisted
   * recurring timing: getClientContractLinesForBillingPeriod(invoiceWindow) +
   * loadPersistedRecurringTimingSelections + calculateFixedPriceCharges with
   * recurringTimingSelectionSource='persisted'. The recurring due-work listing
   * uses this to show confirmed fixed amounts instead of "calculated at
   * generation".
   *
   * The invoice window — not the service period — is the engine's billing-period
   * axis here: for arrears/advance lines the engine derives the covered service
   * period from the window, and clamps coverage to the line's activity window.
   * Passing the service period directly would shift the derivation by one cycle
   * and zero out coverage for a line's first/last period (its true cause of
   * "calculated at generation" on otherwise-ready fixed rows).
   *
   * Returns a map keyed by BOTH contract_line_id and client_contract_line_id so
   * callers can match on either id. Best-effort: anything not materialized or not
   * priceable is omitted (caller falls back to "calculated at generation").
   *
   * The load phase is batched across the whole window (line details, plan
   * services, pricing schedules, client, tax context) instead of running per
   * line. The session shares loads with matching price dates and currencies.
   */
  public async previewFixedChargeAmountsForInvoiceWindow(
    clientId: string,
    invoiceWindowStart: ISO8601String,
    invoiceWindowEnd: ISO8601String,
    session?: FixedChargePreviewSession,
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const warnPreviewFailure = (
      stage: string,
      error: unknown,
      contractLineId?: string,
    ) => {
      console.warn(
        `[BillingEngine] Fixed-charge preview ${stage} failed for client ${clientId}, window ${invoiceWindowStart} to ${invoiceWindowEnd}${contractLineId ? `, contract line ${contractLineId}` : ""}.`,
        error,
      );
    };

    try {
      await this.initKnex();
    } catch (error) {
      warnPreviewFailure("initialization", error);
      return result;
    }
    if (!this.tenant) {
      return result;
    }
    const billingPeriod = {
      tenant: this.tenant,
      startDate: invoiceWindowStart,
      endDate: invoiceWindowEnd,
    } as IBillingPeriod;
    let lines: IClientContractLine[];
    try {
      lines = await this.getClientContractLinesForBillingPeriod(
        clientId,
        billingPeriod,
      );
    } catch (error) {
      warnPreviewFailure("contract-line load", error);
      return result;
    }
    let persistedSelections: RecurringChargeTimingSelections | null;
    try {
      persistedSelections = await this.loadPersistedRecurringTimingSelections(
        billingPeriod,
        lines,
      );
    } catch (error) {
      warnPreviewFailure("persisted-timing load", error);
      return result;
    }
    if (!persistedSelections) {
      // Service periods are not materialized for this window; defer to generation.
      return result;
    }

    let priceableLines: IClientContractLine[];
    const staticInputsByLineId = new Map<string, FixedChargeLineStaticInputs>();
    try {
      // Arrears and advance can share an invoice window while covering different
      // service periods. Price each group using the same date as invoice generation.
      const dueFixedLines = lines.filter(
        (line) =>
          line.contract_line_type?.toLowerCase() === "fixed" &&
          Boolean(persistedSelections[line.client_contract_line_id]?.line),
      );
      if (dueFixedLines.length === 0) {
        return result;
      }
      const tenantCurrency = dueFixedLines.some((line) => !line.currency_code)
        ? await this.getTenantDefaultCurrency()
        : undefined;
      const groups = new Map<string, { asOf: string; currency: string; lines: IClientContractLine[] }>();
      for (const line of dueFixedLines) {
        const selection = persistedSelections[line.client_contract_line_id]?.line;
        const currency = line.currency_code || tenantCurrency;
        if (!selection || !currency) continue;
        const asOf = selection.servicePeriodStart;
        const key = `${asOf}:${currency}`;
        const group = groups.get(key) ?? { asOf, currency, lines: [] };
        group.lines.push(line);
        groups.set(key, group);
      }
      for (const { asOf, currency, lines: groupLines } of groups.values()) {
        const inputs = await this.loadFixedChargeLineStaticInputs(groupLines, asOf, currency, session);
        for (const [lineId, input] of inputs) staticInputsByLineId.set(lineId, input);
      }
      priceableLines = lines.filter(
        (line) =>
          staticInputsByLineId.get(line.client_contract_line_id)
            ?.unpriceable === false,
      );
    } catch (error) {
      warnPreviewFailure("static-input batch load", error);
      return result;
    }
    if (priceableLines.length === 0) {
      return result;
    }

    let client: IClient;
    let pricingSchedulesByContractId: Map<string, any[]>;
    let taxContext: ChargeComputeTaxContext;
    try {
      const db = tenantDb(this.knex, this.tenant);
      client = (await db
        .table("clients")
        .where({ client_id: clientId, tenant: this.tenant })
        .first()) as IClient;
      if (!client) {
        warnPreviewFailure(
          "client load",
          new Error(
            `Client ${clientId} was not found in tenant ${this.tenant}`,
          ),
        );
        return result;
      }
      pricingSchedulesByContractId =
        await this.loadFixedChargePricingSchedules(priceableLines);
      // One tax context for the whole window: the compute layer reads only its
      // own line's location. The provisioning probe intentionally sees the
      // union of all priceable lines' services, which preserves the resulting
      // default settings while avoiding one settings read per line.
      taxContext = await this.loadChargeComputeTaxContext({
        client,
        locationId: null,
        locationIds: priceableLines.map((line) => line.location_id),
        services: priceableLines.flatMap((line) => {
          const inputs = staticInputsByLineId.get(
            line.client_contract_line_id,
          )!;
          return inputs.fallbackService
            ? [...inputs.planServices, inputs.fallbackService]
            : inputs.planServices;
        }),
      });
    } catch (error) {
      warnPreviewFailure("shared client/tax-context load", error);
      return result;
    }

    for (const line of priceableLines) {
      const selection = persistedSelections[line.client_contract_line_id]?.line;
      let charges: IFixedPriceCharge[] = [];
      try {
        charges = await this.calculateFixedPriceCharges(
          clientId,
          billingPeriod,
          line,
          undefined,
          selection,
          "persisted",
          {
            ...staticInputsByLineId.get(line.client_contract_line_id)!,
            client,
            pricingSchedules:
              pricingSchedulesByContractId.get(
                String(line.contract_id ?? ""),
              ) ?? [],
            taxContext,
          },
        );
      } catch (error) {
        warnPreviewFailure(
          "line computation",
          error,
          String(line.contract_line_id ?? line.client_contract_line_id),
        );
        continue;
      }
      if (charges.length === 0) {
        continue;
      }
      const total = charges.reduce(
        (sum, charge) =>
          sum +
          (typeof charge.total === "number" && Number.isFinite(charge.total)
            ? charge.total
            : 0),
        0,
      );
      if (line.contract_line_id) {
        result.set(String(line.contract_line_id), total);
      }
      if (line.client_contract_line_id) {
        result.set(String(line.client_contract_line_id), total);
      }
    }
    return result;
  }

  /**
   * Rows the contract line service repair created count from its start date.
   * For an earlier billing period the member has no configuration, as before
   * the repair. The marker is removed so it never reaches the charge math.
   */
  private billedConfigurationRows<T extends { repair_effective_from?: string | null }>(
    rows: T[],
    periodStart: string,
  ): Array<Omit<T, "repair_effective_from">> {
    return inEffectForPeriod(rows, periodStart).map(
      ({ repair_effective_from: _marker, ...row }) => row,
    );
  }

  /**
   * Batched twin of calculateFixedPriceCharges' per-line load phase: contract
   * line details and plan services (plus the product-only fallback service) for
   * every line in one invoice window, in three queries instead of three per
   * line. Lines already resolved in `session` are reused as-is.
   */
  private async loadFixedChargeLineStaticInputs(
    clientContractLines: IClientContractLine[],
    asOf: string,
    currency: string,
    session?: FixedChargePreviewSession,
  ): Promise<Map<string, FixedChargeLineStaticInputs>> {
    const staticInputsByLineId = new Map<string, FixedChargeLineStaticInputs>();
    const pendingLines: IClientContractLine[] = [];
    // Catalog prices are effective-dated, so a cached load is only reusable for
    // the same as-of date and currency.
    const sessionKey = (lineId: string) => `${lineId}::${asOf}::${currency}`;
    for (const line of clientContractLines) {
      const cached = session?.get(sessionKey(line.client_contract_line_id));
      if (cached) {
        staticInputsByLineId.set(line.client_contract_line_id, cached);
        continue;
      }
      pendingLines.push(line);
    }
    if (pendingLines.length === 0) {
      return staticInputsByLineId;
    }

    const db = tenantDb(this.knex, this.tenant!);
    const detailIds = [
      ...new Set(
        pendingLines
          .map((line) => line.contract_line_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const serviceLineIds = [
      ...new Set(pendingLines.map((line) => line.client_contract_line_id)),
    ];

    const detailRows =
      detailIds.length > 0
        ? await db
            .table("contract_lines")
            .where({ tenant: this.tenant })
            .whereIn("contract_line_id", detailIds)
        : [];
    const detailsByLineId = new Map(
      detailRows.map((row: any) => [row.contract_line_id, row]),
    );

    const planServicesQuery = db.table<any>("contract_line_services as cls");
    db.tenantJoin(
      planServicesQuery,
      "contract_line_service_configuration as clsc",
      "clsc.contract_line_id",
      "cls.contract_line_id",
      {
        on(join) {
          join.andOn("clsc.service_id", "=", "cls.service_id");
        },
      },
    );
    db.tenantJoin(
      planServicesQuery,
      "contract_line_service_fixed_config as clsfc",
      "clsfc.config_id",
      "clsc.config_id",
      { type: "left" },
    );
    db.tenantJoin(
      planServicesQuery,
      "service_catalog as sc",
      "sc.service_id",
      "cls.service_id",
    );
    joinEffectiveServicePrice({
      db,
      query: planServicesQuery,
      catalogExpression: "service_catalog as sc",
      catalogServiceColumn: "sc.service_id",
      asOf,
      currency: currency,
    });
    joinPriceBookCreatedCatalogItems(
      db,
      planServicesQuery,
      "sc.tenant",
      "sc.service_id",
    );

    const planServiceRows = this.billedConfigurationRows(await planServicesQuery
      .whereIn("cls.contract_line_id", serviceLineIds)
      .where({
        "cls.tenant": this.tenant,
        "clsc.configuration_type": "Fixed",
      })
      .whereNot("sc.item_kind", "product")
      .select(
        "cls.contract_line_id as batched_contract_line_id",
        "sc.service_id",
        "sc.service_name",
        this.knex.raw(
          "case when pb_created.target_entity_id is null and esp.rate is null and not coalesce(esp.is_retired, false) then sc.default_rate else null end as default_rate",
        ),
        this.knex.raw("case when esp.is_retired then null else esp.rate end as currency_rate"),
        this.knex.raw("(pb_created.target_entity_id is not null) as price_book_created_catalog_item"),
        "esp.is_retired as currency_price_retired",
        "sc.tax_rate_id",
        "cls.quantity as service_quantity",
        "cls.custom_rate as service_line_custom_rate",
        "clsc.quantity as configuration_quantity",
        "clsc.custom_rate as configuration_custom_rate",
        "clsc.config_id",
        "clsfc.base_rate as service_base_rate",
        "clsfc.base_rate_basis as base_rate_basis",
        "clsfc.pricing_basis as pricing_basis",
        "clsc.repair_effective_from",
      ), asOf);

    await this.suppressForeignOrNonDefaultFallbackRates(
      db,
      planServiceRows,
      currency,
      asOf,
    );

    const planServicesByLineId = new Map<string, any[]>();
    for (const row of planServiceRows) {
      const { batched_contract_line_id: lineId, ...planService } = row as any;
      const planServices = planServicesByLineId.get(lineId) ?? [];
      planServices.push(planService);
      planServicesByLineId.set(lineId, planServices);
    }

    const fallbackLineIds = serviceLineIds.filter(
      (lineId) => (planServicesByLineId.get(lineId) ?? []).length === 0,
    );
    const fallbackServiceByLineId = new Map<string, any>();
    const repairDeferredByLineId = new Map<string, string>();
    let productMemberLineIds = new Set<string>();
    if (fallbackLineIds.length > 0) {
      const fallbackServiceQuery = db.table<any>(
        "contract_line_services as cls_fallback",
      );
      db.tenantJoin(
        fallbackServiceQuery,
        "contract_line_service_configuration as clsc_fallback",
        "clsc_fallback.contract_line_id",
        "cls_fallback.contract_line_id",
        {
          on(join) {
            join.andOn(
              "clsc_fallback.service_id",
              "=",
              "cls_fallback.service_id",
            );
          },
        },
      );
      db.tenantJoin(
        fallbackServiceQuery,
        "service_catalog as sc",
        "sc.service_id",
        "cls_fallback.service_id",
      );

      const allFallbackRows = await fallbackServiceQuery
        .whereIn("cls_fallback.contract_line_id", fallbackLineIds)
        .where({ "cls_fallback.tenant": this.tenant })
        .whereNot("sc.item_kind", "product")
        .orderBy("sc.service_id", "asc")
        .select(
          "cls_fallback.contract_line_id as batched_contract_line_id",
          "sc.service_id",
          "sc.service_name",
          "sc.tax_rate_id",
          "clsc_fallback.config_id",
          "clsc_fallback.repair_effective_from",
        );
      const fallbackRows = this.billedConfigurationRows(allFallbackRows, asOf);
      const allRowsByLine = new Map<string, any[]>();
      for (const row of allFallbackRows as any[]) {
        const rows = allRowsByLine.get(row.batched_contract_line_id) ?? [];
        rows.push(row);
        allRowsByLine.set(row.batched_contract_line_id, rows);
      }
      for (const [lineId, rows] of allRowsByLine) {
        const deferredFrom = fixedLineRepairDeferral(rows, asOf);
        if (deferredFrom) repairDeferredByLineId.set(lineId, deferredFrom);
      }

      for (const row of fallbackRows) {
        const { batched_contract_line_id: lineId, ...fallbackService } =
          row as any;
        // Rows arrive ordered by service_id, so the first per line matches the
        // per-line query's `.orderBy(service_id).first()`.
        if (!fallbackServiceByLineId.has(lineId)) {
          fallbackServiceByLineId.set(lineId, fallbackService);
        }
      }
      productMemberLineIds = await this.loadProductMemberLineIds(
        fallbackLineIds.filter((lineId) => !fallbackServiceByLineId.has(lineId)),
      );
    }

    for (const line of pendingLines) {
      const contractLineDetails = line.contract_line_id
        ? detailsByLineId.get(line.contract_line_id)
        : undefined;
      const planServices =
        planServicesByLineId.get(line.client_contract_line_id) ?? [];
      const staticInputs: FixedChargeLineStaticInputs = {
        contractLineDetails,
        planServices,
        fallbackService:
          planServices.length === 0
            ? (fallbackServiceByLineId.get(line.client_contract_line_id) ??
              null)
            : null,
        hasProductMembers:
          planServices.length === 0 &&
          productMemberLineIds.has(line.client_contract_line_id),
        repairDeferredFrom:
          planServices.length === 0 &&
          !fallbackServiceByLineId.has(line.client_contract_line_id)
            ? (repairDeferredByLineId.get(line.client_contract_line_id) ?? null)
            : null,
        unpriceable: isFixedLineUnpriceable(
          line,
          contractLineDetails,
          planServices,
        ),
      };
      // A deferred line is skipped, not refused, so it is never unpriceable.
      if (staticInputs.repairDeferredFrom) staticInputs.unpriceable = false;
      staticInputsByLineId.set(line.client_contract_line_id, staticInputs);
      session?.set(sessionKey(line.client_contract_line_id), staticInputs);
    }

    return staticInputsByLineId;
  }

  /**
   * Which of these contract lines have at least one product/license member.
   * Those members bill through the product/license charge families, so a fixed
   * line made only of them has nothing to bill as a fixed fee (and must not be
   * reported as unpriceable). One batched query; empty input runs none.
   */
  private async loadProductMemberLineIds(
    contractLineIds: string[],
  ): Promise<Set<string>> {
    if (contractLineIds.length === 0) {
      return new Set();
    }
    const db = tenantDb(this.knex, this.tenant!);
    const query = db.table<any>("contract_line_services as cls_product");
    db.tenantJoin(
      query,
      "service_catalog as sc_product",
      "sc_product.service_id",
      "cls_product.service_id",
    );
    const rows = await query
      .whereIn("cls_product.contract_line_id", contractLineIds)
      .where({ "cls_product.tenant": this.tenant })
      .where("sc_product.item_kind", "product")
      .distinct("cls_product.contract_line_id as contract_line_id");
    return new Set(rows.map((row: any) => row.contract_line_id as string));
  }

  /** Per-line plan services (and product-only fallback) for the generation path. */
  private async queryFixedChargeLineServices(
    clientContractLine: IClientContractLine,
    asOf: string,
  ): Promise<{
    planServices: any[];
    fallbackService: any | null;
    hasProductMembers: boolean;
    repairDeferredFrom: string | null;
  }> {
    const db = tenantDb(this.knex, this.tenant!);
    const tenant = this.tenant;
    const contractCurrency =
      clientContractLine.currency_code || (await this.getTenantDefaultCurrency());

    // Query services from contract_line_services (the contract definition)
    // Note: client_contract_line_id is actually a contract_line_id value (see getClientContractLinesAndCycle)
    const planServicesQuery = db.table<any>("contract_line_services as cls");
    db.tenantJoin(
      planServicesQuery,
      "contract_line_service_configuration as clsc",
      "clsc.contract_line_id",
      "cls.contract_line_id",
      {
        on(join) {
          join.andOn("clsc.service_id", "=", "cls.service_id");
        },
      },
    );
    db.tenantJoin(
      planServicesQuery,
      "contract_line_service_fixed_config as clsfc",
      "clsfc.config_id",
      "clsc.config_id",
      { type: "left" },
    );
    db.tenantJoin(
      planServicesQuery,
      "service_catalog as sc",
      "sc.service_id",
      "cls.service_id",
    );
    joinEffectiveServicePrice({
      db,
      query: planServicesQuery,
      catalogExpression: "service_catalog as sc",
      catalogServiceColumn: "sc.service_id",
      asOf,
      currency: contractCurrency,
    });
    joinPriceBookCreatedCatalogItems(
      db,
      planServicesQuery,
      "sc.tenant",
      "sc.service_id",
    );

    const planServices = this.billedConfigurationRows(await planServicesQuery
      .where({
        "cls.contract_line_id": clientContractLine.client_contract_line_id,
        "cls.tenant": tenant,
        "clsc.configuration_type": "Fixed",
      })
      .whereNot("sc.item_kind", "product")
      .select(
        "sc.service_id",
        "sc.service_name",
        this.knex.raw(
          "case when pb_created.target_entity_id is null and esp.rate is null and not coalesce(esp.is_retired, false) then sc.default_rate else null end as default_rate",
        ),
        this.knex.raw("case when esp.is_retired then null else esp.rate end as currency_rate"),
        this.knex.raw("(pb_created.target_entity_id is not null) as price_book_created_catalog_item"),
        "esp.is_retired as currency_price_retired",
        "esp.price_id as currency_price_id",
        "esp.effective_date as currency_price_effective_date",
        "sc.tax_rate_id",
        "cls.quantity as service_quantity",
        "cls.custom_rate as service_line_custom_rate",
        "clsc.quantity as configuration_quantity",
        "clsc.custom_rate as configuration_custom_rate",
        "clsc.config_id",
        "clsfc.base_rate as service_base_rate",
        "clsfc.base_rate_basis as base_rate_basis",
        "clsfc.pricing_basis as pricing_basis",
        "clsc.repair_effective_from",
        // Note: enable_proration is on contract_lines, not service config
      ), asOf);

    await this.suppressForeignOrNonDefaultFallbackRates(
      db,
      planServices,
      contractCurrency,
      asOf,
    );

    let fallbackService: any = null;
    let repairDeferredFrom: string | null = null;
    if (planServices.length === 0) {
      // config_id lives on contract_line_service_configuration, not on
      // contract_line_services; selecting it from cls_fallback raised
      // "column cls_fallback.config_id does not exist" and aborted billing
      // for any fixed line whose catalog items are all products/licenses.
      const fallbackServiceQuery = db.table<any>(
        "contract_line_services as cls_fallback",
      );
      db.tenantJoin(
        fallbackServiceQuery,
        "contract_line_service_configuration as clsc_fallback",
        "clsc_fallback.contract_line_id",
        "cls_fallback.contract_line_id",
        {
          on(join) {
            join.andOn(
              "clsc_fallback.service_id",
              "=",
              "cls_fallback.service_id",
            );
          },
        },
      );
      db.tenantJoin(
        fallbackServiceQuery,
        "service_catalog as sc",
        "sc.service_id",
        "cls_fallback.service_id",
      );

      const allFallbackRows = await fallbackServiceQuery
        .where({
          "cls_fallback.contract_line_id":
            clientContractLine.client_contract_line_id,
          "cls_fallback.tenant": tenant,
        })
        .whereNot("sc.item_kind", "product")
        .orderBy("sc.service_id", "asc")
        .select(
          "sc.service_id",
          "sc.service_name",
          "sc.tax_rate_id",
          "clsc_fallback.config_id",
          "clsc_fallback.repair_effective_from",
        );
      fallbackService =
        this.billedConfigurationRows(allFallbackRows, asOf)[0] ?? null;
      if (fallbackService === null) {
        repairDeferredFrom = fixedLineRepairDeferral(allFallbackRows, asOf);
      }
    }

    const hasProductMembers =
      planServices.length === 0 &&
      fallbackService === null &&
      (
        await this.loadProductMemberLineIds([
          clientContractLine.client_contract_line_id,
        ])
      ).has(clientContractLine.client_contract_line_id);

    return { planServices, fallbackService, hasProductMembers, repairDeferredFrom };
  }

  /** Load every pricing schedule for the window's contracts in one query. */
  private async loadFixedChargePricingSchedules(
    clientContractLines: IClientContractLine[],
  ): Promise<Map<string, any[]>> {
    const schedulesByContractId = new Map<string, any[]>();
    const contractIds = [
      ...new Set(
        clientContractLines
          .map((line) => line.contract_id)
          .filter((contractId): contractId is string => Boolean(contractId)),
      ),
    ];
    if (contractIds.length === 0) {
      return schedulesByContractId;
    }

    try {
      const db = tenantDb(this.knex, this.tenant!);
      const scheduleRows = await db
        .table("contract_pricing_schedules")
        .where({ tenant: this.tenant })
        .whereIn("contract_id", contractIds)
        .orderBy("effective_date", "desc");
      for (const row of scheduleRows as any[]) {
        const schedules = schedulesByContractId.get(row.contract_id) ?? [];
        schedules.push(row);
        schedulesByContractId.set(row.contract_id, schedules);
      }
    } catch (error) {
      console.warn(
        `[PRICING_SCHEDULE] Error loading pricing schedules for contracts ${contractIds.join(", ")}:`,
        error,
      );
    }

    return schedulesByContractId;
  }

  private calculateResolvedContractObligation(
    charge: LoadedContractChargeObligation,
    clientId: string,
    billingPeriod: IBillingPeriod,
    currencyCode: string,
  ): { charges: IBillingCharge[] } {
    if (!this.tenant) throw new Error("tenant context not found");
    const result = calculateContractBilling({
      schemaVersion: 1,
      execution: {
        mode: "live",
        tenantId: this.tenant,
        calculationId: `preview:${clientId}:${billingPeriod.startDate}:${charge.kind}`,
        asOf: `${billingPeriod.endDate}T00:00:00Z`,
      },
      document: {
        clientId,
        currencyCode,
        invoiceWindow: {
          start: billingPeriod.startDate,
          endExclusive: billingPeriod.endDate,
        },
      },
      obligations: [
        normalizeResolvedContractCharge({
          obligationId: `preview:${charge.kind}`,
          tenantId: this.tenant,
          charge,
        }).obligation,
      ],
      taxContexts: {
        [`preview:${charge.kind}`]: charge.taxContext,
      },
    });
    return { charges: result.sourceCharges };
  }

  private addContractObligation(
    sink: ContractObligationSink,
    input: Parameters<typeof normalizeResolvedContractCharge>[0],
  ): void {
    const normalized = normalizeResolvedContractCharge(input);
    sink.obligations.push(normalized.obligation);
    sink.taxContexts[normalized.obligation.taxContextKey] =
      normalized.taxContext;
  }

  private calculateLoadedContractObligations(
    sink: ContractObligationSink,
    clientId: string,
    billingPeriod: IBillingPeriod,
    currencyCode: string,
  ): IBillingCharge[] {
    if (!this.tenant) throw new Error("tenant context not found");
    return calculateContractBilling({
      schemaVersion: 1,
      execution: {
        mode: "live",
        tenantId: this.tenant,
        calculationId: `compatibility:${clientId}:${billingPeriod.startDate}`,
        asOf: `${billingPeriod.endDate}T00:00:00Z`,
      },
      document: {
        clientId,
        currencyCode,
        invoiceWindow: {
          start: billingPeriod.startDate,
          endExclusive: billingPeriod.endDate,
        },
      },
      obligations: sink.obligations,
      taxContexts: sink.taxContexts,
    }).sourceCharges;
  }

  /** Compatibility preview/test adapter: load facts, then use shared pricing. */
  /**
   * Resolve one line's unpriced charges through the shared resolver, with this
   * engine's database source. Compatibility adapters and the main loop both go
   * through here.
   */
  private async resolveLineCharges(input: {
    clientId: string;
    billingPeriod: IBillingPeriod;
    line: IClientContractLine;
    cycle?: string;
    timings?: RecurringStreamTimings;
    timingSource?: CalculateBillingOptions["recurringTimingSelectionSource"];
    preloaded?: PreloadedFixedChargeInputs;
    projectContext?: ProjectBillingContext | null;
    projectTarget?: CalculateBillingOptions["projectTarget"];
    families: ReadonlySet<ChargeFamily>;
    pools?: "apply" | "ignore";
    untimedWithoutCadence?: boolean;
    configuredServices?: ConfiguredService[];
    /** Issuances to invoice; only the document-scope source is given them. */
    prepaidBlockIssuanceIds?: string[];
    /** Supplies hypothetical block cadence and disables invoice-only side effects. */
    periodValueProjection?: { cadenceBlock: CadencePrepaidBlockSupply | null };
  }): Promise<{
    charges: ResolvedLineCharge[];
    usageStatuses: IUsageServicePeriodStatus[];
  }> {
    await this.initKnex();
    if (!this.tenant) throw new Error("tenant context not found");
    const { clientId, billingPeriod, line, periodValueProjection } = input;
    const asRecurring = (timing: unknown) =>
      timing as ResolvedRecurringChargeTiming;
    const source = new DatabaseChargeSource(
      {
        knex: this.knex,
        tenant: this.tenant,
        getBillingCycle: (id, date) => this.getBillingCycle(id, date),
        buildRecurringChargeTimingSelection: (period, contractLine, cycle) =>
          this.buildRecurringChargeTimingSelection(period, contractLine, cycle),
        loadChargeProfileAssignments: (id, contractLine) =>
          periodValueProjection ? Promise.resolve(null) : this.loadChargeProfileAssignments(id, contractLine),
        loadChargeComputeTaxContext: (taxInput) =>
          periodValueProjection ? Promise.resolve(PERIOD_VALUE_TAX_CONTEXT) : this.loadChargeComputeTaxContext(taxInput),
      },
      {
        clientId,
        billingPeriod,
        clientContractLine: line,
        billingCycle: input.cycle,
        recurringTimingSelections: input.timings,
        recurringTimingSelectionSource: input.timingSource,
        projectTarget: Boolean(input.projectTarget),
        untimedWithoutCadence: input.untimedWithoutCadence,
        prepaidBlockIssuanceIds: input.prepaidBlockIssuanceIds,
        documentScope: input.prepaidBlockIssuanceIds !== undefined,
        configuredServices: input.configuredServices,
        loaders: {
          cadencePrepaidBlock: () => periodValueProjection
            ? Promise.resolve(periodValueProjection.cadenceBlock)
            : this.loadCadencePrepaidBlockSupply(clientId, line),
          prepaidBlockIssuances: (issuanceIds) =>
            this.loadPrepaidBlockIssuanceSupply(clientId, billingPeriod, issuanceIds),
          prepaidCoverage: (entryIds) =>
            this.loadPrepaidCoverageRows(line.contract_line_id, entryIds),
          hourBlockDraws: (timing) =>
            this.loadHourBlockDrawRows(clientId, line, asRecurring(timing)),
          fixed: (timing, sink) =>
            this.loadFixedPriceObligation(
              clientId,
              billingPeriod,
              line,
              input.cycle,
              asRecurring(timing),
              input.timingSource,
              input.preloaded,
              sink,
              Boolean(periodValueProjection),
            ),
          hourly: (timing, exclusion, sink) =>
            this.loadTimeBasedObligation(
              clientId,
              billingPeriod,
              line,
              input.cycle,
              asRecurring(timing),
              input.timingSource,
              input.projectContext,
              input.projectTarget,
              sink,
              exclusion,
            ),
          usage: (timing, pooledServiceIds, sink) =>
            this.loadUsageBasedObligation(
              clientId,
              billingPeriod,
              line,
              input.cycle,
              asRecurring(timing),
              input.timingSource,
              sink,
              pooledServiceIds,
            ),
          recurringQuantity: (kind, timing, sink) =>
            this.loadRecurringQuantityObligation(
              clientId,
              billingPeriod,
              line,
              input.cycle,
              kind,
              asRecurring(timing),
              input.timingSource,
              sink,
              Boolean(periodValueProjection),
            ),
        },
      },
    );
    const { charges, diagnostics } = await resolveContractLineChargesWithDiagnostics(source, {
      families: input.families,
      pools: input.pools,
    });
    if (diagnostics.unhandledLineType) {
      console.warn(
        `[BillingEngine] Contract line ${source.line.clientContractLineId} has configuration no charge family handles`,
        diagnostics,
      );
    }
    return {
      charges,
      usageStatuses: source.usageStatuses as IUsageServicePeriodStatus[],
    };
  }

  /** Compatibility adapter: resolve one family's facts, then use shared pricing. */
  private async calculateFamilyCharges<T extends IBillingCharge>(
    family: ChargeFamily,
    input: Omit<
      Parameters<BillingEngine["resolveLineCharges"]>[0],
      "families" | "timings"
    > & {
      /** The line stream's already selected timing (compatibility callers). */
      timing?: ResolvedRecurringChargeTiming;
    },
  ): Promise<T[]> {
    const { timing, ...rest } = input;
    const { charges } = await this.resolveLineCharges({
      ...rest,
      timings: timing ? { line: timing } : undefined,
      families: new Set([family]),
      pools: input.pools ?? (input.projectTarget ? "ignore" : "apply"),
    });
    const sink: ContractObligationSink = { obligations: [], taxContexts: {} };
    for (const charge of charges) {
      sink.obligations.push(charge.obligation);
      sink.taxContexts[charge.obligation.taxContextKey] = charge.taxContext;
    }
    return this.calculateLoadedContractObligations(
      sink,
      input.clientId,
      input.billingPeriod,
      input.line.currency_code || DEFAULT_BILLING_CURRENCY,
    ) as T[];
  }

  /**
   * Compatibility adapter (preview and tests): the charges the shared resolver
   * produces for the selected prepaid-block issuances, priced.
   */
  private async loadPrepaidBlockIssuanceCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    issuanceIds: string[],
  ): Promise<IBillingCharge[]> {
    return this.calculateFamilyCharges("prepaidBlock", {
      clientId,
      billingPeriod,
      line: this.documentScopeLine(clientId),
      pools: "ignore",
      prepaidBlockIssuanceIds: issuanceIds,
    });
  }

  /**
   * Compatibility adapter (preview and tests): one line's draw charges for an
   * already selected service period.
   */
  private async calculateContractLineHourBlockCharges(
    clientId: string,
    line: IClientContractLine,
    timing: ResolvedRecurringChargeTiming,
  ): Promise<IBillingCharge[]> {
    return this.calculateFamilyCharges("hourBlockDraw", {
      clientId,
      billingPeriod: {
        tenant: this.tenant as string,
        startDate: timing.servicePeriodStartExclusive ?? timing.servicePeriodStart,
        endDate: timing.servicePeriodEndExclusive ?? timing.servicePeriodEnd,
      } as IBillingPeriod,
      line,
      timing,
      timingSource: "persisted",
    });
  }

  private calculateFixedPriceCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
    cycle?: string,
    timing?: ResolvedRecurringChargeTiming,
    timingSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
    preloaded?: PreloadedFixedChargeInputs,
  ): Promise<IFixedPriceCharge[]> {
    return this.calculateFamilyCharges<IFixedPriceCharge>("fixed", {
      clientId, billingPeriod, line, cycle, timing, timingSource, preloaded,
    });
  }

  private calculateTimeBasedCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
    cycle?: string,
    timing?: ResolvedRecurringChargeTiming,
    timingSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
    projectContext?: ProjectBillingContext | null,
    projectTarget?: CalculateBillingOptions["projectTarget"],
  ): Promise<ITimeBasedCharge[]> {
    return this.calculateFamilyCharges<ITimeBasedCharge>("hourly", {
      clientId, billingPeriod, line, cycle, timing, timingSource, projectContext, projectTarget,
    });
  }

  private calculateUsageBasedCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
    cycle?: string,
    timing?: ResolvedRecurringChargeTiming,
    timingSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): Promise<IUsageBasedCharge[]> {
    return this.calculateFamilyCharges<IUsageBasedCharge>("usage", {
      clientId, billingPeriod, line, cycle, timing, timingSource,
    });
  }

  private calculateProductCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
    cycle?: string,
    timing?: ResolvedRecurringChargeTiming,
    timingSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): Promise<IProductCharge[]> {
    return this.calculateFamilyCharges<IProductCharge>("product", {
      clientId, billingPeriod, line, cycle, timing, timingSource,
    });
  }

  private calculateLicenseCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
    cycle?: string,
    timing?: ResolvedRecurringChargeTiming,
    timingSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): Promise<ILicenseCharge[]> {
    return this.calculateFamilyCharges<ILicenseCharge>("license", {
      clientId, billingPeriod, line, cycle, timing, timingSource,
    });
  }

  private async calculateBucketPlanCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
  ): Promise<IBucketCharge[]> {
    const sink: ContractObligationSink = { obligations: [], taxContexts: {} };
    await this.loadBucketObligation(clientId, billingPeriod, line, sink);
    return this.calculateLoadedContractObligations(
      sink,
      clientId,
      billingPeriod,
      line.currency_code || DEFAULT_BILLING_CURRENCY,
    ) as IBucketCharge[];
  }

  /**
   * Pool (bucket) charges for one line, left in `obligationSink`. Pool coverage
   * and charge identity come from the shared resolver; this only binds the
   * database source to the caller's cadence (none for legacy isolated callers).
   */
  private async loadBucketObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    line: IClientContractLine,
    obligationSink: ContractObligationSink,
    billingCycle?: string,
    recurringTimingSelection?: ResolvedRecurringChargeTiming,
    recurringTimingSelectionSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): Promise<void> {
    const { charges } = await this.resolveLineCharges({
      clientId,
      billingPeriod,
      line,
      cycle: billingCycle,
      timings: recurringTimingSelection ? { line: recurringTimingSelection } : undefined,
      timingSource: recurringTimingSelectionSource,
      families: new Set<ChargeFamily>(["bucket"]),
      untimedWithoutCadence: true,
    });
    for (const charge of charges) {
      obligationSink.obligations.push(charge.obligation);
      obligationSink.taxContexts[charge.obligation.taxContextKey] = charge.taxContext;
    }
  }

  // LEVERAGE: friction engine-owned-loaders — the per-family loaders still live in the engine and are reached through DatabaseChargeSource's host/loaders seam; they belong in the database source (the old unit-test seam stubs them on the engine)
  private async loadFixedPriceObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    recurringTimingSelection: ResolvedRecurringChargeTiming | undefined,
    recurringTimingSelectionSource: CalculateBillingOptions["recurringTimingSelectionSource"],
    /** Batched load-phase rows; when absent every row is queried per line. */
    preloaded: PreloadedFixedChargeInputs | undefined,
    obligationSink: ContractObligationSink,
    periodValueProjection = false,
  ): Promise<void> {
    // Note: Fixed plan rates are stored as dollars (decimal) in the database,
    // but need to be converted to cents (integer) for consistency with other monetary values in the system.
    // Custom contract-level rates are assumed to be in cents already.
    // Load phase only: gather the rows the pure compute layer needs, then
    // delegate the charge math to computeFixedCharges (lib/billing/compute/).
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    const db = tenantDb(this.knex, this.tenant);

    const resolvedBillingCycle =
      billingCycle ??
      (!recurringTimingSelection &&
      recurringTimingSelectionSource !== "persisted"
        ? await this.getBillingCycle(clientId, billingPeriod.startDate)
        : undefined);

    const timingResolution = this.resolveFixedRecurringChargeTiming(
      billingPeriod,
      clientContractLine,
      resolvedBillingCycle,
      recurringTimingSelection,
      recurringTimingSelectionSource,
    );
    if (!timingResolution) {
      return;
    }

    const {
      servicePeriodStart,
      servicePeriodEnd,
      servicePeriodStartExclusive,
      servicePeriodEndExclusive,
    } = timingResolution;

    // --- Custom Rate Check (Contracts & Pricing Schedules) ---
    // Check if a custom rate is defined for this plan assignment (provided via contract association)
    // or if an active pricing schedule overrides the rate for this billing period.
    // Pricing schedules take precedence over contract-level custom rates.
    // Ensure custom_rate is not null and not undefined before using it.

    let effectiveCustomRate = clientContractLine.custom_rate;
    let customRateSource: "pricing_schedule" | "assignment" | null =
      effectiveCustomRate !== null && effectiveCustomRate !== undefined
        ? "assignment"
        : null;

    // Check for an active pricing schedule that overlaps the due service period.
    if (clientContractLine.contract_id) {
      try {
        const activePricingSchedule = preloaded
          ? selectActivePricingSchedule(
              preloaded.pricingSchedules,
              servicePeriodStartExclusive,
              servicePeriodEndExclusive,
              clientContractLine.contract_line_id,
            )
          : await db
              .table("contract_pricing_schedules")
              .where({
                tenant: this.tenant,
                contract_id: clientContractLine.contract_id,
              })
              // A line-scoped schedule only applies to its line; NULL is
              // contract-wide. Most-specific scope wins, then newest.
              .where(function (builder) {
                builder.whereNull("contract_line_id");
                if (clientContractLine.contract_line_id) {
                  builder.orWhere(
                    "contract_line_id",
                    clientContractLine.contract_line_id,
                  );
                }
              })
              // [start, end) semantics: schedule starting exactly on service-period end does not apply.
              .where("effective_date", "<", servicePeriodEndExclusive)
              .where(function (builder) {
                builder
                  .whereNull("end_date")
                  .orWhere("end_date", ">", servicePeriodStartExclusive);
              })
              .orderByRaw(
                "CASE WHEN contract_line_id IS NULL THEN 1 ELSE 0 END",
              )
              .orderBy("effective_date", "desc")
              .first();

        if (
          activePricingSchedule &&
          activePricingSchedule.custom_rate !== null &&
          activePricingSchedule.custom_rate !== undefined
        ) {
          effectiveCustomRate = activePricingSchedule.custom_rate;
          customRateSource = "pricing_schedule";
          console.log(
            `[PRICING_SCHEDULE] Using pricing schedule rate ${activePricingSchedule.custom_rate} cents for contract ${clientContractLine.contract_id} during service period ${servicePeriodStart} to ${servicePeriodEnd}. Schedule ID: ${activePricingSchedule.schedule_id}`,
          );
        }
      } catch (error) {
        if (periodValueProjection) throw error;
        console.warn(
          `[PRICING_SCHEDULE] Error checking for active pricing schedule for contract ${clientContractLine.contract_id}:`,
          error,
        );
      }
    }

    const client =
      preloaded?.client ??
      ((await db
        .table("clients")
        .where({
          client_id: clientId,
          tenant: this.tenant,
        })
        .first()) as IClient);

    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    // Get the contract line details to determine if this is a fixed fee plan
    const contractLineDetails = preloaded
      ? preloaded.contractLineDetails
      : await db
          .table("contract_lines")
          .where({
            contract_line_id: clientContractLine.contract_line_id,
            tenant: client.tenant,
          })
          .first();

    const { planServices, fallbackService, hasProductMembers, repairDeferredFrom } =
      preloaded ??
      (await this.queryFixedChargeLineServices(
        clientContractLine,
        servicePeriodStart,
      ));

    // Recurring-seat (unit-priced Fixed) lines may carry prospective
    // quantity/rate revisions effective at a service-period boundary. The
    // covered period's start picks the latest revision effective on/before it;
    // earlier periods keep the configuration columns and are never rewritten.
    // The base columns are not mutated — the effective copy only feeds this
    // obligation's charge math.
    let effectivePlanServices = planServices;
    if (
      planServices.length > 0 &&
      hasUnitPricedFixedMembers(planServices)
    ) {
      const revisionRows = await this.loadMergedUnitPricingRevisions(
        db,
        this.tenant,
        clientContractLine.contract_line_id,
        servicePeriodStart,
        clientContractLine.client_contract_id ?? null,
      );
      if (revisionRows.length > 0) {
        const tenantDefaultCurrency = await this.getTenantDefaultCurrency();
        const contractCurrency = clientContractLine.currency_code || tenantDefaultCurrency;
        const revisionCandidates = revisionRows.map((revision) => ({
          revision_id: revision.revision_id,
          client_contract_id: revision.client_contract_id ?? null,
          service_id: revision.service_id,
          config_id: revision.config_id,
          effective_period_start: revision.effective_period_start,
          unit_rate_cents: revision.unit_rate_cents,
          price_policy: revision.price_policy,
          version: revision.version,
          created_at: revision.created_at ?? null,
        }));
        // Keyed on (service_id, config_id): a line may carry two configs of the
        // same service, each with its own prospective revision. Keying on
        // service_id alone silently dropped the second config's revision.
        const latestRevisionByConfig = new Map<string, (typeof revisionRows)[number]>();
        for (const revision of revisionRows) {
          const configKey = `${revision.service_id}::${revision.config_id}`;
          if (!latestRevisionByConfig.has(configKey)) {
            latestRevisionByConfig.set(configKey, revision);
          }
        }
        effectivePlanServices = planServices.map((service) => {
          const revision = latestRevisionByConfig.get(
            `${service.service_id}::${service.config_id}`,
          );
          if (!revision) {
            return service;
          }
          // Same shared resolver the product path uses: an override revision
          // carries its explicit rate, a catalog-policy revision resolves the
          // currency/period `service_prices` price. `Number(null)` must never
          // become a billed zero (the previous bug), so the legacy `default_rate`
          // is admitted only as the resolver's own last-resort fallback.
          // `default_rate` is currency-untagged legacy data. Only expose it as
          // a currency-scoped catalog candidate when the contract uses the
          // configured tenant default; otherwise an inherited foreign-currency
          // contract could bill the tenant's legacy amount as its own currency.
          const legacyRateForCurrency =
            !service.currency_price_retired &&
            !service.price_book_created_catalog_item &&
            tenantDefaultCurrency === contractCurrency
              ? service.default_rate
              : null;
          const catalogRate = service.currency_rate ?? legacyRateForCurrency ?? null;
          const resolved = resolveMemberRate(
            {
              period: { start: servicePeriodStart, end: servicePeriodEnd },
              currency: contractCurrency,
              revisions: revisionCandidates,
              tenantDefaultCurrency,
              clientContractId: clientContractLine.client_contract_id ?? null,
              catalogPrices:
                catalogRate === null
                  ? []
                  : [
                      {
                        service_id: service.service_id,
                        currency_code: contractCurrency,
                        rate: catalogRate,
                      },
                    ],
            },
            {
              service_id: service.service_id,
              config_id: service.config_id,
              configuration_quantity: service.configuration_quantity,
              configuration_custom_rate: service.configuration_custom_rate,
              service_base_rate: service.service_base_rate,
              base_rate_basis: service.base_rate_basis,
              service_line_custom_rate: service.service_line_custom_rate,
              default_rate: service.default_rate,
              legacy_catalog_rate_eligible: !service.price_book_created_catalog_item,
              pricing_basis: service.pricing_basis,
            },
          );
          const quantity = Number(revision.quantity);
          const resolvedRateCents = resolved.rateCents;
          if (!isScheduledUnitRateValid(quantity, resolvedRateCents)) {
            throw new Error(
              `Scheduled revision for unit-priced service "${service.service_name}" (${service.service_id}) has no ${contractCurrency} unit price. ` +
                `Add a ${contractCurrency} catalog price or set an explicit override on the scheduled change.`,
            );
          }
          return {
            ...service,
            configuration_quantity: quantity,
            // The resolver is authoritative: overwrite the rate and suppress the
            // other candidates so computeFixedCharges cannot fall back to a
            // stale configuration or catalog column.
            service_base_rate: resolvedRateCents,
            // The resolved unit price is per unit, whatever the baseline row said.
            base_rate_basis: "per_unit",
            configuration_custom_rate: null,
            currency_rate: catalogRate,
            default_rate: null,
            effective_pricing: {
              quantity,
              pricePolicy: revision.price_policy === "catalog" ? "catalog" : "override",
              unitRateCents: resolvedRateCents,
              revisionId: revision.revision_id,
              version: Number(revision.version ?? 1),
              effectivePeriodStart: normalizeRecurringBoundary(
                revision.effective_period_start,
              ),
              catalogPriceId:
                revision.price_policy === "catalog"
                  ? service.currency_price_id ?? null
                  : null,
              catalogEffectiveDate:
                revision.price_policy === "catalog" &&
                service.currency_price_effective_date != null
                  ? normalizeScheduleDate(service.currency_price_effective_date)
                  : null,
            },
          };
        });
      }
    }

    // Pricebook-created unit services have a provisional default_rate mirror,
    // so a missing period-effective CAD price must be validated while pricing
    // this selected fixed obligation. This is deliberately scoped to its
    // service period and line; scanning every active line here can reject an
    // invoice for an unrelated, unselected obligation.
    for (const service of effectivePlanServices) {
      if (
        service.price_book_created_catalog_item !== true ||
        service.pricing_basis !== "unit" ||
        service.effective_pricing
      ) continue;
      const quantity = Number(
        service.configuration_quantity ?? service.service_quantity ?? service.quantity ?? 0,
      );
      const rawUnitRate =
        service.service_base_rate ??
        (service.configuration_custom_rate != null
          ? Number(service.configuration_custom_rate)
          : undefined) ??
        service.currency_rate;
      const unitRate = rawUnitRate == null ? null : Number(rawUnitRate);
      if (isUnresolvedPriceBookUnitRate(quantity, unitRate, false)) {
        const contractCurrency = clientContractLine.currency_code || await this.getTenantDefaultCurrency();
        throw new Error(
          `Fixed fee line ${clientContractLine.contract_line_name || clientContractLine.contract_line_id} has no ${contractCurrency} unit price for ${service.service_name}. Add a catalog price or set an explicit override.`,
        );
      }
    }

    const obligation = {
      kind: "fixed",
      executionMode: "live",
      inputs: {
        clientId,
        billingPeriod,
        clientContractLine,
        timing: timingResolution,
        client,
        contractLineDetails,
        effectiveCustomRate,
        customRateSource,
        planServices: effectivePlanServices,
        fallbackService,
        hasProductMembers,
        repairDeferredFrom,
        billingProfile: periodValueProjection ? null : await this.loadChargeProfileAssignments(
          clientId,
          clientContractLine,
        ),
      },
      taxContext: periodValueProjection ? PERIOD_VALUE_TAX_CONTEXT :
        preloaded?.taxContext ??
        (await this.loadChargeComputeTaxContext({
          client,
          locationId: clientContractLine.location_id,
          services: fallbackService
            ? [...effectivePlanServices, fallbackService]
            : effectivePlanServices,
          billingProfileIds: [
            clientContractLine.billing_profile_id,
            clientContractLine.contract_billing_profile_id,
          ],
        })),
    } as const;
    if (!periodValueProjection && clientContractLine.billing_timing === "advance") {
      const previousClientContractId = this.activeFixedChargeClientContractId;
      this.activeFixedChargeClientContractId = clientContractLine.client_contract_id ?? null;
      let existingAdvance: boolean;
      try {
        existingAdvance = await this.hasExistingServicePeriodCharge(
          clientContractLine.client_contract_line_id,
          servicePeriodStart,
          servicePeriodEnd,
          "advance",
        );
      } finally {
        this.activeFixedChargeClientContractId = previousClientContractId;
      }
      if (existingAdvance) return;
    }
    this.addContractObligation(obligationSink, {
      obligationId: `fixed:${clientContractLine.client_contract_line_id}:${servicePeriodStart}`,
      tenantId: this.tenant,
      contractLineId: clientContractLine.client_contract_line_id,
      charge: obligation,
    });
    return;
  }

  private resolveFixedRecurringChargeTiming(
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle?: string,
    recurringTimingSelection?: ResolvedRecurringChargeTiming,
    recurringTimingSelectionSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): ResolvedRecurringChargeTiming | null {
    return this.resolveRecurringChargeTiming(
      billingPeriod,
      clientContractLine,
      billingCycle,
      recurringTimingSelection,
      recurringTimingSelectionSource,
    );
  }

  private resolveRecurringChargeTiming(
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle?: string,
    recurringTimingSelection?: ResolvedRecurringChargeTiming,
    recurringTimingSelectionSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): ResolvedRecurringChargeTiming | null {
    if (recurringTimingSelection) {
      return recurringTimingSelection;
    }
    if (recurringTimingSelectionSource === "persisted") {
      return null;
    }
    if (!billingCycle) {
      throw new Error(
        "Billing cycle source rule is required when deriving recurring timing outside persisted service periods",
      );
    }
    return this.buildRecurringChargeTimingSelection(
      billingPeriod,
      clientContractLine,
      billingCycle,
    );
  }

  private resolveServiceDrivenChargeTiming(
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    recurringTimingSelection?: ResolvedRecurringChargeTiming,
    recurringTimingSelectionSource?: CalculateBillingOptions["recurringTimingSelectionSource"],
  ): ResolvedRecurringChargeTiming | null {
    if (recurringTimingSelection) {
      return recurringTimingSelection;
    }
    if (recurringTimingSelectionSource === "persisted") {
      return null;
    }
    if (!billingCycle) {
      throw new Error(
        "Billing cycle source rule is required when deriving recurring timing outside persisted service periods",
      );
    }

    return this.buildRecurringChargeTimingSelection(
      billingPeriod,
      clientContractLine,
      billingCycle,
    );
  }

  private buildRecurringTimingSelections(
    billingPeriod: IBillingPeriod,
    clientContractLines: IClientContractLine[],
    billingCycle: string,
  ): RecurringChargeTimingSelections {
    const recurringTimingSelections: RecurringChargeTimingSelections = {};

    for (const clientContractLine of [...clientContractLines].sort(
      (left, right) =>
        left.client_contract_line_id.localeCompare(
          right.client_contract_line_id,
        ),
    )) {
      if (!this.isRecurringTimingEligibleContractLine(clientContractLine)) {
        continue;
      }
      const timingSelection = this.buildRecurringChargeTimingSelection(
        billingPeriod,
        clientContractLine,
        billingCycle,
      );
      if (!timingSelection) {
        continue;
      }
      recurringTimingSelections[clientContractLine.client_contract_line_id] = {
        line: timingSelection,
      };
    }

    return recurringTimingSelections;
  }

  private buildRecurringTimingSelectionsFromPersistedRecords(
    records: PersistedRecurringTimingSelectionRecord[],
  ): RecurringChargeTimingSelections {
    const recurringTimingSelections: RecurringChargeTimingSelections = {};

    for (const record of records) {
      const lineId = record.sourceObligation.obligationId;
      // Timing is selected per (line, stream); the guard is per stream.
      const stream = streamForChargeFamily(record.sourceObligation.chargeFamily);
      if (recurringTimingSelections[lineId]?.[stream]) {
        throw new Error(
          `${RECURRING_TIMING_ROLLOUT_GUARD_PREFIX}: ${lineId}${stream === "line" ? "" : ` (${stream})`}: multiple persisted due periods matched one runtime obligation`,
        );
      }

      const coveragePeriod =
        record.activityWindow?.start && record.activityWindow?.end
          ? {
              start: record.activityWindow.start,
              end: record.activityWindow.end,
            }
          : {
              start: record.servicePeriod.start,
              end: record.servicePeriod.end,
            };

      const coverage = calculateServicePeriodCoverage(
        {
          kind: "service_period",
          cadenceOwner: record.cadenceOwner,
          duePosition: record.duePosition,
          sourceObligation: record.sourceObligation,
          start: typeof record.timingMetadata?.renewal_proration_start === 'string'
            ? record.timingMetadata.renewal_proration_start : record.servicePeriod.start,
          end: typeof record.timingMetadata?.renewal_proration_end === 'string'
            ? record.timingMetadata.renewal_proration_end : record.servicePeriod.end,
          semantics: RECURRING_RANGE_SEMANTICS,
        },
        coveragePeriod,
      );

      const lineTimings = (recurringTimingSelections[lineId] ??= {});
      lineTimings[stream] = {
        servicePeriodRecordId: record.recordId,
        duePosition: record.duePosition,
        servicePeriodStart: toISODate(
          toPlainDate(coverage.coveredPeriod.start),
        ),
        servicePeriodEnd: toISODate(
          toPlainDate(coverage.coveredPeriod.end).subtract({ days: 1 }),
        ),
        servicePeriodStartExclusive: toISODate(
          toPlainDate(coverage.coveredPeriod.start),
        ),
        servicePeriodEndExclusive: toISODate(
          toPlainDate(coverage.coveredPeriod.end),
        ),
        coverageRatio: coverage.coverageRatio,
      };
    }

    return recurringTimingSelections;
  }

  private assertPersistedRecurringTimingSelectionsReferenceEligibleLines(
    clientContractLines: IClientContractLine[],
    providedSelections: RecurringChargeTimingSelections,
  ): RecurringChargeTimingSelections {
    const eligibleLineIds = new Set(
      clientContractLines.map((line) => line.client_contract_line_id),
    );
    const unexpectedSelections = Object.keys(providedSelections)
      .filter((lineId) => !eligibleLineIds.has(lineId))
      .sort();

    if (unexpectedSelections.length > 0) {
      throw new Error(
        `${RECURRING_TIMING_ROLLOUT_GUARD_PREFIX}: ${unexpectedSelections
          .map((lineId) => `${lineId}: unexpected persisted selection`)
          .join("; ")}`,
      );
    }

    return providedSelections;
  }

  private assertRecurringTimingSelectionsMatchCanonical(
    canonicalSelections: RecurringChargeTimingSelections,
    providedSelections: RecurringChargeTimingSelections,
  ): RecurringChargeTimingSelections {
    const mismatches: string[] = [];
    const lineIds = Array.from(
      new Set([
        ...Object.keys(canonicalSelections),
        ...Object.keys(providedSelections),
      ]),
    ).sort();

    for (const lineId of lineIds) {
      const streams = Array.from(
        new Set([
          ...(Object.keys(canonicalSelections[lineId] ?? {}) as RecurringChargeStream[]),
          ...(Object.keys(providedSelections[lineId] ?? {}) as RecurringChargeStream[]),
        ]),
      ).sort();

      for (const stream of streams) {
        const canonical = canonicalSelections[lineId]?.[stream];
        const provided = providedSelections[lineId]?.[stream];
        const label = stream === "line" ? lineId : `${lineId} (${stream})`;

        if (!canonical) {
          mismatches.push(`${label}: unexpected external selection`);
          continue;
        }

        if (!provided) {
          mismatches.push(`${label}: missing canonical selection`);
          continue;
        }

        if (!this.areRecurringChargeTimingsEquivalent(canonical, provided)) {
          mismatches.push(`${label}: selection diverged from canonical timing`);
        }
      }
    }

    if (mismatches.length > 0) {
      throw new Error(
        `${RECURRING_TIMING_ROLLOUT_GUARD_PREFIX}: ${mismatches.join("; ")}`,
      );
    }

    return providedSelections;
  }

  private areRecurringChargeTimingsEquivalent(
    left: ResolvedRecurringChargeTiming,
    right: ResolvedRecurringChargeTiming,
  ): boolean {
    return (
      left.duePosition === right.duePosition &&
      left.servicePeriodStart === right.servicePeriodStart &&
      left.servicePeriodEnd === right.servicePeriodEnd &&
      left.servicePeriodStartExclusive === right.servicePeriodStartExclusive &&
      left.servicePeriodEndExclusive === right.servicePeriodEndExclusive &&
      Math.abs(left.coverageRatio - right.coverageRatio) < 1e-9
    );
  }

  private isRecurringTimingEligibleContractLine(
    clientContractLine: IClientContractLine & {
      contract_line_type?: "Fixed" | "Hourly" | "Usage" | string | null;
    },
  ): boolean {
    return isAdvanceTimingAllowedForLineType(
      clientContractLine.contract_line_type,
    );
  }

  // LEVERAGE: pattern line-recurring-streams — derives the line stream's due position and a hardcoded "fixed" family by hand; belongs behind contractLineRecurringStreams (needs its inputs to be line rows with contract_line_type)
  private buildRecurringChargeTimingSelection(
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string,
  ): ResolvedRecurringChargeTiming | null {
    const duePosition = (clientContractLine.billing_timing ?? "arrears") as
      | "arrears"
      | "advance";
    const currentStart = toISODate(toPlainDate(billingPeriod.startDate));
    const currentEndExclusive = toISODate(toPlainDate(billingPeriod.endDate));
    const isSystemManagedDefault =
      (clientContractLine as { is_system_managed_default?: boolean | null })
        .is_system_managed_default === true;
    const cadenceOwner = isSystemManagedDefault
      ? "client"
      : resolveCadenceOwner(clientContractLine.cadence_owner);
    const sourceObligation = {
      obligationId: clientContractLine.client_contract_line_id,
      chargeFamily: "fixed" as const,
      ...(this.tenant ? { tenant: this.tenant } : {}),
    };
    // Coverage window: the effective (assignment ∩ authored line) window. The
    // start is the later of the two and the end is already half-open
    // (`coverage_end_date`), so an authored line end is never extended by a day.
    // Callers that do not populate the coverage fields (legacy direct callers)
    // fall back to the assignment window, preserving prior behavior.
    const coverageLine = clientContractLine as IClientContractLine & {
      coverage_start_date?: string | null;
      coverage_end_date?: string | null;
    };
    const activityWindow = {
      start: coverageLine.coverage_start_date
        ? toISODate(toPlainDate(coverageLine.coverage_start_date))
        : clientContractLine.start_date
          ? toISODate(toPlainDate(clientContractLine.start_date))
          : undefined,
      end: coverageLine.coverage_end_date
        ? toISODate(toPlainDate(coverageLine.coverage_end_date))
        : clientContractLine.end_date
          ? toISODate(toPlainDate(clientContractLine.end_date).add({ days: 1 }))
          : undefined,
      semantics: RECURRING_RANGE_SEMANTICS,
    };

    const settlements =
      cadenceOwner === "contract"
        ? this.resolveContractCadenceSettlementsForInvoiceWindow({
            billingPeriod,
            clientContractLine,
            duePosition,
            sourceObligation,
            activityWindow,
            invoiceWindow: {
              kind: "invoice_window",
              cadenceOwner: "contract",
              duePosition,
              start: currentStart,
              end: currentEndExclusive,
              semantics: RECURRING_RANGE_SEMANTICS,
            },
          })
        : resolveRecurringSettlementsForInvoiceWindow({
            servicePeriods: [
              {
                kind: "service_period",
                cadenceOwner,
                duePosition,
                sourceObligation,
                start: this.getPreviousRecurringBoundaryStart(
                  currentStart,
                  currentEndExclusive,
                  billingCycle,
                ),
                end: currentStart,
                semantics: RECURRING_RANGE_SEMANTICS,
              },
              {
                kind: "service_period",
                cadenceOwner,
                duePosition,
                sourceObligation,
                start: currentStart,
                end: currentEndExclusive,
                semantics: RECURRING_RANGE_SEMANTICS,
              },
            ],
            invoiceWindow: {
              kind: "invoice_window",
              cadenceOwner,
              duePosition,
              start: currentStart,
              end: currentEndExclusive,
              semantics: RECURRING_RANGE_SEMANTICS,
            },
            activityWindow,
            duePosition,
          });

    const settlement = settlements[0];
    if (!settlement) {
      return null;
    }

    return {
      servicePeriodRecordId: null,
      duePosition,
      servicePeriodStart: toISODate(
        toPlainDate(settlement.coveredServicePeriod.start),
      ),
      servicePeriodEnd: toISODate(
        toPlainDate(settlement.coveredServicePeriod.end).subtract({ days: 1 }),
      ),
      servicePeriodStartExclusive: toISODate(
        toPlainDate(settlement.coveredServicePeriod.start),
      ),
      servicePeriodEndExclusive: toISODate(
        toPlainDate(settlement.coveredServicePeriod.end),
      ),
      coverageRatio: settlement.coverage.coverageRatio,
    };
  }

  private getPreviousRecurringBoundaryStart(
    currentStart: ISO8601String,
    currentEndExclusive: ISO8601String,
    billingCycle: string,
  ): ISO8601String {
    const currentStartDate = toPlainDate(currentStart);

    switch (billingCycle) {
      case "weekly":
        return toISODate(currentStartDate.subtract({ days: 7 }));
      case "bi-weekly":
        return toISODate(currentStartDate.subtract({ days: 14 }));
      case "monthly":
        return toISODate(currentStartDate.subtract({ months: 1 }));
      case "quarterly":
        return toISODate(currentStartDate.subtract({ months: 3 }));
      case "semi-annually":
        return toISODate(currentStartDate.subtract({ months: 6 }));
      case "annually":
        return toISODate(currentStartDate.subtract({ years: 1 }));
      default:
        return toISODate(
          currentStartDate.subtract({
            days: Math.max(
              toPlainDate(currentStart).until(
                toPlainDate(currentEndExclusive),
                { largestUnit: "days" },
              ).days,
              1,
            ),
          }),
        );
    }
  }

  private resolveContractCadenceSettlementsForInvoiceWindow(input: {
    billingPeriod: IBillingPeriod;
    clientContractLine: IClientContractLine;
    duePosition: "arrears" | "advance";
    sourceObligation: IRecurringObligationRef;
    activityWindow: {
      start?: ISO8601String;
      end?: ISO8601String;
      semantics: typeof RECURRING_RANGE_SEMANTICS;
    };
    invoiceWindow: {
      kind: "invoice_window";
      cadenceOwner: "contract";
      duePosition: "arrears" | "advance";
      start: ISO8601String;
      end: ISO8601String;
      semantics: typeof RECURRING_RANGE_SEMANTICS;
    };
  }) {
    const contractCadence = this.getContractCadenceDefinition(
      input.clientContractLine.billing_frequency,
    );

    if (!contractCadence) {
      throw new Error(
        `Unsupported contract cadence frequency "${input.clientContractLine.billing_frequency ?? "unknown"}" for contract line ${input.clientContractLine.client_contract_line_id}`,
      );
    }

    const anchorDate = resolveContractCadenceAnchorDate({
      assignmentStartDate: toISOTimestamp(
        toPlainDate(input.clientContractLine.start_date),
      ),
    });
    const rangeStart = toISOTimestamp(
      toPlainDate(input.billingPeriod.startDate).subtract({
        months: contractCadence.monthsPerPeriod,
      }),
    );
    const rangeEnd = toISOTimestamp(
      toPlainDate(input.billingPeriod.endDate).add({
        months: contractCadence.monthsPerPeriod,
      }),
    );
    const servicePeriods = contractCadence
      .generator({
        rangeStart,
        rangeEnd,
        sourceObligation: input.sourceObligation,
        duePosition: input.duePosition,
        anchorDate,
      })
      .filter((servicePeriod: IRecurringServicePeriod) => {
        const contractInvoiceWindow =
          resolveContractCadenceInvoiceWindowForServicePeriod({
            servicePeriod,
            anchorDate,
            monthsPerPeriod: contractCadence.monthsPerPeriod,
          });

        return (
          toISODate(toPlainDate(contractInvoiceWindow.start)) ===
            input.invoiceWindow.start &&
          toISODate(toPlainDate(contractInvoiceWindow.end)) ===
            input.invoiceWindow.end
        );
      });

    if (servicePeriods.length > 1) {
      throw new Error(
        `Contract cadence produced multiple due service periods for one invoice window on contract line ${input.clientContractLine.client_contract_line_id}`,
      );
    }

    return resolveRecurringSettlementsForInvoiceWindow({
      servicePeriods,
      invoiceWindow: input.invoiceWindow,
      activityWindow: input.activityWindow,
      duePosition: input.duePosition,
    });
  }

  private getContractCadenceDefinition(
    billingFrequency?: string | null,
  ): { monthsPerPeriod: number; generator: ContractCadenceGenerator } | null {
    switch (billingFrequency) {
      case "monthly":
        return {
          monthsPerPeriod: 1,
          generator: generateMonthlyContractCadenceServicePeriods,
        };
      case "quarterly":
        return {
          monthsPerPeriod: 3,
          generator: generateQuarterlyContractCadenceServicePeriods,
        };
      case "semi-annually":
        return {
          monthsPerPeriod: 6,
          generator: generateSemiAnnualContractCadenceServicePeriods,
        };
      case "annually":
        return {
          monthsPerPeriod: 12,
          generator: generateAnnualContractCadenceServicePeriods,
        };
      default:
        return null;
    }
  }

  private async loadTimeBasedObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    recurringTimingSelection: ResolvedRecurringChargeTiming | undefined,
    recurringTimingSelectionSource: CalculateBillingOptions["recurringTimingSelectionSource"],
    projectBillingContext: ProjectBillingContext | null | undefined,
    projectTarget: CalculateBillingOptions["projectTarget"] | undefined,
    obligationSink: ContractObligationSink,
    /** Time a pool prices instead (resolver-supplied); null when none. */
    pooledTimeExclusion: PooledTimeExclusion | null = null,
  ): Promise<void> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    // Fetch the contract line details to get plan-wide settings
    const plan = await db
      .table("contract_lines")
      .where({
        contract_line_id: clientContractLine.contract_line_id,
        tenant: this.tenant,
      })
      .first();

    if (!plan) {
      throw new Error(
        `Contract Line ${clientContractLine.contract_line_id} not found for client ${clientId}`,
      );
    }

    const tenant = this.tenant; // Capture tenant value for joins
    const contractCurrency = clientContractLine.currency_code || await this.getTenantDefaultCurrency();
    const clientConfigService = new ClientContractServiceConfigurationService(
      this.knex,
      tenant,
    );

    const resolvedBillingCycle =
      billingCycle ??
      (!projectTarget &&
      !recurringTimingSelection &&
      recurringTimingSelectionSource !== "persisted"
        ? await this.getBillingCycle(clientId, billingPeriod.startDate)
        : undefined);

    const timingResolution: ResolvedRecurringChargeTiming | null = projectTarget
      ? {
          // Project-driven billing is not cadence-driven: there is no persisted
          // recurring service period record backing these charges.
          servicePeriodRecordId: null,
          duePosition: "arrears",
          servicePeriodStart: billingPeriod.startDate,
          servicePeriodEnd: billingPeriod.endDate,
          servicePeriodStartExclusive: billingPeriod.startDate,
          servicePeriodEndExclusive: billingPeriod.endDate,
          coverageRatio: 1,
        }
      : this.resolveServiceDrivenChargeTiming(
          billingPeriod,
          clientContractLine,
          resolvedBillingCycle,
          recurringTimingSelection,
          recurringTimingSelectionSource,
        );
    if (!timingResolution) {
      return;
    }

    // A configuration the contract line service repair created counts only from
    // its start date, judged by the service period these charges cover.
    const clientServiceConfigs =
      await clientConfigService.getConfigurationsForClientContractLine(
        clientContractLine.client_contract_line_id,
        { periodStart: timingResolution.servicePeriodStart },
      );

    const servicePeriodStartExclusive =
      timingResolution.servicePeriodStartExclusive;
    const servicePeriodEndExclusive =
      timingResolution.servicePeriodEndExclusive;

    // Create a map of service IDs to their hourly configurations
    const serviceConfigMap = new Map<string, HourlyServiceConfigEntry>();

    for (const configDetails of clientServiceConfigs) {
      if (configDetails.baseConfig.configuration_type !== "Hourly" || serviceConfigMap.has(configDetails.serviceId)) {
        continue;
      }
      const hourlyDetails = configDetails.typeConfig as
        | (IContractLineServiceHourlyConfig & {
            hourly_rate?: number | null;
            enable_after_hours_rate?: boolean | null;
            after_hours_multiplier?: number | null;
          })
        | null;
      if (!hourlyDetails) {
        continue;
      }

      const userTypeRates = configDetails.userTypeRates ?? [];
      const userRateMap = new Map<string, number>();
      for (const rate of userTypeRates) {
        userRateMap.set(rate.user_type, rate.rate);
      }

      const afterHours = resolveAfterHoursTerms(hourlyDetails, plan);
      const combinedConfig = {
        config_id: configDetails.baseConfig.config_id,
        custom_rate: configDetails.baseConfig.custom_rate ?? null,
        hourly_rate: hourlyDetails.hourly_rate ?? null,
        minimum_billable_time: hourlyDetails.minimum_billable_time ?? 0,
        round_up_to_nearest: hourlyDetails.round_up_to_nearest ?? 0,
        enable_after_hours_rate: afterHours.enabled,
        after_hours_multiplier: afterHours.multiplier,
      } as const;

      serviceConfigMap.set(configDetails.serviceId, {
        config: combinedConfig,
        userTypeRates: userRateMap,
      });
    }
    const memberServiceIds = await this.getServiceIdsForContractLine(
      clientContractLine.contract_line_id,
    );
    const configuredServiceIds = selectHourlyMemberIds(memberServiceIds, clientServiceConfigs);
    if (configuredServiceIds.length === 0) {
      return;
    }
    const uniquelyAssignableServiceIds =
      await this.getUniquelyAssignableServiceIdsForLine({
        clientId,
        serviceIds: configuredServiceIds,
        contractLineId: clientContractLine.contract_line_id,
        servicePeriodStartExclusive,
        servicePeriodEndExclusive,
      });

    // Approved time dated inside an earlier window that an invoice already
    // claimed can never join that invoice and falls outside every later
    // window, so it would never bill. It rides this line's next invoice instead
    // (exactly once, via the invoiced flag); see lateHourlyTime.ts.
    const carriedWindows = projectTarget
      ? []
      : await this.loadCarriedWindowsForLine(
          clientContractLine,
          servicePeriodStartExclusive,
          servicePeriodEndExclusive,
        );

    // L6a1/T0-2 seam stand-in: [] unless a contributor is registered and serves this tenant (SQL then unchanged).
    const contributors = await activeTimeEntryWorkContributors(client.tenant);
    const query = db.table<any>("time_entries");
    db.tenantJoin(query, "users", "time_entries.user_id", "users.user_id");
    db.tenantJoin(
      query,
      "service_catalog",
      "service_catalog.service_id",
      "time_entries.service_id",
      { type: "left" },
    );
    joinEffectiveServicePrice({
      db,
      query,
      catalogExpression: "service_catalog",
      catalogServiceColumn: "service_catalog.service_id",
      asOf: timingResolution.servicePeriodStart,
      currency: contractCurrency,
      alias: "sp",
    });
    // Same attribution as the non-contract loader: a flagged ticket link makes
    // the ticket's time reachable through its project.
    query.joinRaw(ticketProjectAttributionJoin("time_entries"));
    db.tenantJoin(
      query,
      "project_tasks",
      "time_entries.work_item_id",
      "project_tasks.task_id",
      { type: "left" },
    );
    db.tenantJoin(
      query,
      "project_phases",
      "project_tasks.phase_id",
      "project_phases.phase_id",
      { type: "left" },
    );
    db.tenantJoin(
      query,
      "projects",
      this.knex.raw(
        ticketProjectIdExpression("project_phases"),
      ) as unknown as string,
      "projects.project_id",
      { type: "left", rootTenantColumn: "time_entries.tenant" },
    );
    db.tenantJoin(
      query,
      "tickets",
      "time_entries.work_item_id",
      "tickets.ticket_id",
      { type: "left" },
    );

    const contributed = joinContributedTimeEntryWork(
      this.knex, client.tenant, query, contributors,
    );
    query
      .where({
        "time_entries.tenant": client.tenant,
      })
      .where("time_entries.invoiced", false)
      .whereRaw(commercialTimeEntrySql("time_entries"))
      .whereIn("time_entries.service_id", configuredServiceIds)
      .where("time_entries.billable_duration", ">", 0)
      .where(function (this: Knex.QueryBuilder) {
        // Either the time entry has the specific contract line ID (use contract_line_id for contract associations)
        this.where(
          "time_entries.contract_line_id",
          clientContractLine.contract_line_id,
        );
        if (uniquelyAssignableServiceIds.length > 0) {
          // Unassigned time is allocatable only when service-to-line matching is unique.
          this.orWhere(function (this: Knex.QueryBuilder) {
            this.whereNull("time_entries.contract_line_id").whereIn(
              "time_entries.service_id",
              uniquelyAssignableServiceIds,
            );
          });
        }
      })
      .where(function (this: Knex.QueryBuilder) {
        this.where(function (this: Knex.QueryBuilder) {
          this.where(
            "time_entries.work_item_type",
            "=",
            "project_task",
          ).whereNotNull("project_tasks.task_id");
        }).orWhere(function (this: Knex.QueryBuilder) {
          this.where("time_entries.work_item_type", "=", "ticket").whereNotNull(
            "tickets.ticket_id",
          );
        });
        // L6a1/T0-2 seam stand-in: work owned by a serving contributor.
        if (contributed) {
          this.orWhere(function (this: Knex.QueryBuilder) {
            this.whereIn(
              "time_entries.work_item_type",
              contributors.flatMap((c) => [...c.workItemTypes]),
            ).whereNotNull(`${CONTRIBUTED_WORK_ALIAS}.entry_id`);
          });
        }
      })
      .where(function (this: Knex.QueryBuilder) {
        this.where("projects.client_id", clientId).orWhere(
          "tickets.client_id",
          clientId,
        );
        // L6a1/T0-2 seam stand-in
        if (contributed) this.orWhere(`${CONTRIBUTED_WORK_ALIAS}.client_id`, clientId);
      })
      .where("time_entries.approval_status", "APPROVED");

    if (pooledTimeExclusion && pooledTimeExclusion.serviceIds.length > 0) {
      // Explicitly attributed pooled work is priced once by the pool's
      // overage obligation. Unassigned rows have not drawn from that pool;
      // retain their existing attribution path instead of hiding them.
      // Which services a pool absorbs is decided by the shared resolver
      // (chargeResolution), not here.
      query.where(function (this: Knex.QueryBuilder) {
        this.whereNull("time_entries.contract_line_id")
          .orWhereNotIn("time_entries.service_id", pooledTimeExclusion.serviceIds);
      });
    }

    if (projectTarget) {
      query.where("projects.project_id", projectTarget.projectId);
    } else {
      query.where(function (this: Knex.QueryBuilder) {
        this.where(function (this: Knex.QueryBuilder) {
          this.where(
            "time_entries.start_time",
            ">=",
            servicePeriodStartExclusive,
          ).where("time_entries.end_time", "<", servicePeriodEndExclusive);
        });
        for (const window of carriedWindows) {
          // Carried time is only the line's own assigned time.
          this.orWhere(function (this: Knex.QueryBuilder) {
            this.where(
              "time_entries.contract_line_id",
              clientContractLine.contract_line_id,
            )
              .where("time_entries.start_time", ">=", window.startInclusive)
              .where("time_entries.start_time", "<", window.endExclusive);
          });
        }
      });
    }

    const repairFloors = projectTarget
      ? new Map<string, string>()
      : await this.repairedWorkFloors(
          clientContractLine,
          clientServiceConfigs,
          timingResolution.servicePeriodStart,
        );
    for (const floor of new Set(repairFloors.values())) {
      const serviceIds = [...repairFloors].filter(([, start]) => start === floor).map(([id]) => id);
      query.where(function (this: Knex.QueryBuilder) {
        this.whereNotIn("time_entries.service_id", serviceIds).orWhere("time_entries.start_time", ">=", floor);
      });
    }

    const fixedPriceProjectIds =
      projectBillingContext?.configs
        .filter((config) => config.billing_model === "fixed_price")
        .map((config) => config.project_id) ?? [];
    if (fixedPriceProjectIds.length > 0) {
      query.where(function (this: Knex.QueryBuilder) {
        this.whereNull("projects.project_id").orWhereNotIn(
          "projects.project_id",
          fixedPriceProjectIds,
        );
      });
    }

    query.select(
      "time_entries.*",
      "service_catalog.service_name",
      "service_catalog.default_rate",
      "service_catalog.tax_rate_id",
      this.knex.raw("case when sp.is_retired then null else sp.rate end as currency_rate"),
      this.knex.raw(
        contributed
          ? `COALESCE(project_tasks.task_name, tickets.title, ${CONTRIBUTED_WORK_ALIAS}.work_item_name) as work_item_name`
          : "COALESCE(project_tasks.task_name, tickets.title) as work_item_name",
      ),
      // Work-item identity + customer-visible fields for the immutable
      // invoice snapshot. Same joins as work_item_name; internal comments and
      // time-entry notes are deliberately excluded.
      // L6a1/T0-2 seam stand-in: COALESCE with contributed work only when a contributor serves the tenant.
      ...(contributed
        ? [
            this.knex.raw(`COALESCE(tickets.ticket_number, ${CONTRIBUTED_WORK_ALIAS}.ticket_number) as ticket_number`),
            this.knex.raw(`COALESCE(tickets.title, ${CONTRIBUTED_WORK_ALIAS}.ticket_title) as ticket_title`),
          ]
        : ["tickets.ticket_number as ticket_number", "tickets.title as ticket_title"]),
      this.knex.raw(
        "tickets.attributes->>'description' as ticket_description",
      ),
      ...(contributed
        ? [this.knex.raw(`COALESCE(project_tasks.task_name, ${CONTRIBUTED_WORK_ALIAS}.project_task_name) as project_task_name`)]
        : ["project_tasks.task_name as project_task_name"]),
      "project_phases.phase_id as project_phase_id",
      "projects.project_id as project_id",
      // Step 4 of the billing-profile resolution chain. The ticket and project
      // joins already exist for work-item naming; this is the whole cost of
      // making the work-item step reachable for time charges.
      this.knex.raw(
        contributed
          ? `COALESCE(tickets.billing_profile_id, projects.billing_profile_id, ${CONTRIBUTED_WORK_ALIAS}.billing_profile_id) as work_item_billing_profile_id`
          : "COALESCE(tickets.billing_profile_id, projects.billing_profile_id) as work_item_billing_profile_id",
      ),
      ...(contributed ? contributedSourceSelects(this.knex) : []),
    );

    const loadedTimeEntries = await query;
    // Only a window an issued invoice closed makes the time "late". Voided,
    // cancelled and draft windows carry the same way but as ordinary time.
    for (const entry of loadedTimeEntries) {
      const window = findWindow(carriedWindows, entry.start_time);
      if (window?.closed) {
        entry.late_for_service_period = window.source;
      }
    }
    // Prepaid Block coverage (minutes already drawn, entries held by a pending
    // block, the block valid on a late entry's work date) is decided by the
    // charge resolver from loadPrepaidCoverageRows, never here.
    const timeEntries = loadedTimeEntries;
    const afterHoursSchedule = !clientContractLine.is_system_managed_default &&
      timeEntries.some((entry) => serviceConfigMap.get(entry.service_id)?.config.enable_after_hours_rate)
      ? await loadClientBillingBusinessHoursSchedule(this.knex, tenant, client)
      : null;

    const obligation = {
      kind: "hourly",
      executionMode: "live",
      inputs: {
        billingPeriod,
        clientContractLine,
        timing: timingResolution,
        client,
        plan: {
          enable_overtime: plan.enable_overtime,
          overtime_threshold: plan.overtime_threshold,
          overtime_rate: plan.overtime_rate,
          minimum_billable_time: plan.minimum_billable_time,
          round_up_to_nearest: plan.round_up_to_nearest,
        },
        serviceConfigMap,
        afterHoursSchedule,
        timeEntries,
        contractCurrency,
        billingProfile: await this.loadChargeProfileAssignments(
          clientId,
          clientContractLine,
        ),
        resolvePhaseRateOverride: (
          phaseId: string | null | undefined,
          serviceId: string,
        ) =>
          this.resolveProjectPhaseRateOverride(
            projectBillingContext ?? null,
            phaseId,
            serviceId,
          ),
        getProjectChargeConfig: (projectId: string) =>
          projectBillingContext?.configsByProjectId.get(projectId),
      },
      taxContext: await this.loadChargeComputeTaxContext({
        client,
        locationId: clientContractLine.location_id,
        services: timeEntries.map(
          (entry: { tax_rate_id?: string | null }) => entry,
        ),
        // Time is the one recurring path where charges on one contract line can
        // land on different profiles, so every entry's work-item profile has to
        // be in the context.
        billingProfileIds: [
          clientContractLine.billing_profile_id,
          clientContractLine.contract_billing_profile_id,
          ...timeEntries.map(
            (entry: { work_item_billing_profile_id?: string | null }) =>
              entry.work_item_billing_profile_id,
          ),
        ],
      }),
    } as const;
    this.addContractObligation(obligationSink, {
      obligationId: `hourly:${clientContractLine.client_contract_line_id}:${timingResolution.servicePeriodStart}`,
      tenantId: this.tenant,
      contractLineId: clientContractLine.client_contract_line_id,
      charge: obligation,
    });
    return;
  }

  /**
   * Data supply for the resolver's prepaid coverage (see applyPrepaidCoverage
   * in chargeResolution/prepaidBlockRules.ts): the allocations of the given
   * time entries to blocks owned by this contract line on the work date, with the block status.
   * Ad-hoc blocks are untouched. Lines without blocks pay one indexed lookup.
   */
  private async loadPrepaidCoverageRows(
    contractLineId: string,
    entryIds: string[],
  ): Promise<PrepaidCoverageRow[]> {
    if (entryIds.length === 0) return [];
    const db = tenantDb(this.knex, this.tenant as string);
    const query = db.table("hour_block_time_allocations as hba");
    db.tenantJoin(query, "hour_blocks as hb", "hba.block_id", "hb.block_id");
    db.tenantJoin(query, "time_entries as te", "hba.time_entry_id", "te.entry_id");
    const rows: Array<{
      time_entry_id: string;
      status: string;
      minutes: string | number;
      work_date: unknown;
      start_time: unknown;
      valid_from: unknown;
      expiration_date: unknown;
    }> = await query
      .whereRaw("? = ?", [
        blockOwnerAtDate(this.knex, this.tenant as string,
          this.knex.raw("COALESCE(te.work_date::text, to_char(te.start_time AT TIME ZONE 'UTC', 'YYYY-MM-DD'))"),
          "contract_line_id"),
        contractLineId,
      ])
      .whereIn("hba.time_entry_id", entryIds)
      .whereRaw(commercialTimeEntrySql("te"))
      .select(
        "hba.time_entry_id",
        "hb.status",
        "hba.minutes",
        "te.work_date",
        "te.start_time",
        "hb.valid_from",
        "hb.expiration_date",
      );
    return rows.map((row) => ({
      entryId: row.time_entry_id,
      blockStatus: row.status,
      minutes: Number(row.minutes),
      // Same work date the draw used (hourBlockService.selectEligibleBlocks).
      workDate:
        toPrepaidBlockDateOnly(row.work_date) ?? toPrepaidBlockDateOnly(row.start_time),
      blockValidFrom: toPrepaidBlockDateOnly(row.valid_from),
      blockExpirationDate: toPrepaidBlockDateOnly(row.expiration_date),
    }));
  }

  /** Resolve entry eligibility with the same timing/coverage rules used to bill it. */
  public async isCanonicalUsagePeriod(clientId: string, lineId: string, start: string, end: string): Promise<boolean> {
    await this.initKnex();
    const db = tenantDb(this.knex, this.tenant!);
    const periods = await db.table('recurring_service_periods')
      .where('obligation_id', lineId).whereNotIn('lifecycle_state', ['superseded', 'archived'])
      .select('*');
    for (const period of periods) {
      const billingPeriod = { tenant: this.tenant!, startDate: toISODate(toPlainDate(period.invoice_window_start)), endDate: toISODate(toPlainDate(period.invoice_window_end)) };
      const lines = await this.getClientContractLinesForBillingPeriod(clientId, billingPeriod);
      if (!lines.some(line => line.contract_line_id === lineId && line.is_active)) continue;
      const coveredStart = toISODate(toPlainDate(period.activity_window_start ?? period.service_period_start));
      const coveredEnd = toISODate(toPlainDate(period.activity_window_end ?? period.service_period_end).subtract({days: 1}));
      if (start === coveredStart && end === coveredEnd) return true;
    }
    // Client-cadence windows may not yet have per-line materializations. Derive
    // their service coverage (including advance/arrears) from persisted cycles.
    const cycles = await db.table('client_billing_cycles').where({ client_id: clientId })
      .whereNotNull('period_start_date').whereNotNull('period_end_date').select('*');
    for (const cycle of cycles) {
      const billingPeriod = { tenant: this.tenant!, startDate: toISODate(toPlainDate(cycle.period_start_date)), endDate: toISODate(toPlainDate(cycle.period_end_date)) };
      const lines = await this.getClientContractLinesForBillingPeriod(clientId, billingPeriod);
      const line = lines.find(candidate => candidate.contract_line_id === lineId && candidate.is_active);
      if (!line) continue;
      const timing = this.resolveServiceDrivenChargeTiming(billingPeriod, line, cycle.billing_cycle);
      if (timing?.servicePeriodStart === start && timing.servicePeriodEnd === end) return true;
    }
    return false;
  }

  private async loadUsageBasedObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    recurringTimingSelection: ResolvedRecurringChargeTiming | undefined,
    recurringTimingSelectionSource: CalculateBillingOptions["recurringTimingSelectionSource"],
    obligationSink: ContractObligationSink,
    pooledServiceIds: readonly string[],
  ): Promise<void> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    const tenant = this.tenant; // Capture tenant value for joins
    const contractCurrency = clientContractLine.currency_code || await this.getTenantDefaultCurrency();
    const clientConfigService = new ClientContractServiceConfigurationService(
      this.knex,
      tenant,
    );

    const resolvedBillingCycle =
      billingCycle ??
      (!recurringTimingSelection &&
      recurringTimingSelectionSource !== "persisted"
        ? await this.getBillingCycle(clientId, billingPeriod.startDate)
        : undefined);

    const timingResolution = this.resolveServiceDrivenChargeTiming(
      billingPeriod,
      clientContractLine,
      resolvedBillingCycle,
      recurringTimingSelection,
      recurringTimingSelectionSource,
    );
    if (!timingResolution) {
      return;
    }

    // A configuration the contract line service repair created counts only from
    // its start date, judged by the service period these charges cover.
    const clientServiceConfigs =
      await clientConfigService.getConfigurationsForClientContractLine(
        clientContractLine.client_contract_line_id,
        { periodStart: timingResolution.servicePeriodStart },
      );

    const servicePeriodStartExclusive =
      timingResolution.servicePeriodStartExclusive;
    const servicePeriodEndExclusive =
      timingResolution.servicePeriodEndExclusive;
    const servicePeriodStart = timingResolution.servicePeriodStart;
    const servicePeriodEnd = timingResolution.servicePeriodEnd;

    // Create a map of service IDs to their usage configurations and rate tiers
    const serviceConfigMap = new Map<
      string,
      {
        config: IContractLineServiceConfiguration &
          IContractLineServiceUsageConfig;
        rateTiers: IContractLineServiceRateTier[];
      }
    >();

    const selectedUsage = selectUsageConfigurations(clientServiceConfigs);
    for (const configDetails of selectedUsage.values()) {
      const usageDetails = configDetails.typeConfig as IContractLineServiceUsageConfig;
      const rateTiers = configDetails.rateTiers ?? [];
      const normalizedConfig = {
        config_id: configDetails.baseConfig.config_id,
        contract_line_id: clientContractLine.contract_line_id,
        service_id: configDetails.serviceId,
        configuration_type: "Usage",
        quantity: configDetails.baseConfig.quantity ?? null,
        custom_rate:
          configDetails.baseConfig.custom_rate != null
            ? Number(configDetails.baseConfig.custom_rate)
            : null,
        unit_of_measure: usageDetails.unit_of_measure,
        enable_tiered_pricing: Boolean(usageDetails.enable_tiered_pricing),
        minimum_usage: usageDetails.minimum_usage ?? 0,
        measurement_mode: usageDetails.measurement_mode ?? "additive",
        base_rate:
          usageDetails.base_rate != null
            ? Number(usageDetails.base_rate)
            : null,
      } as IContractLineServiceConfiguration & IContractLineServiceUsageConfig;

      const measurementRevision = await resolveUsageMeasurementRevision(this.knex, tenant, normalizedConfig.config_id, servicePeriodStart);
      if (measurementRevision) {
        Object.assign(normalizedConfig, measurementRevision.pricing?.typeConfig ?? {}, {
          measurement_mode: measurementRevision.measurement_mode,
          ...(measurementRevision.pricing?.baseConfig ?? {}),
        });
      }
      serviceConfigMap.set(configDetails.serviceId, {
        config: normalizedConfig,
        rateTiers: measurementRevision?.pricing?.rateTiers ?? rateTiers,
      });
    }
    if (clientContractLine.is_system_managed_default === true) return;

    const memberIds = await this.getServiceIdsForContractLine(clientContractLine.contract_line_id);
    const eligibleIds = clientContractLine.contract_line_type === "Usage"
      ? selectMeteredMemberIds("Usage", memberIds, clientServiceConfigs.filter((config) =>
          config.baseConfig.configuration_type !== "Usage" || selectedUsage.get(config.serviceId) === config,
        ))
      : memberIds.filter((id) => serviceConfigMap.has(id));
    const pooled = new Set(pooledServiceIds);
    const usageBilledServiceIds = eligibleIds.filter((id) => {
      const config = selectedUsage.get(id);
      return billsOrdinaryUsage(Boolean(config && !isUsagePoolOnly(config.baseConfig)), pooled.has(id));
    });
    if (usageBilledServiceIds.length === 0) return;

    const uniquelyAssignableServiceIds =
      await this.getUniquelyAssignableServiceIdsForLine({
        clientId,
        serviceIds: usageBilledServiceIds,
        contractLineId: clientContractLine.contract_line_id,
        servicePeriodStartExclusive,
        servicePeriodEndExclusive,
      });

    // Split usage-billed services by measurement mode. The mode is an explicit
    // property of each service configuration (legacy rows resolve to
    // 'additive'); it is never inferred from a service name, unit of measure,
    // or a legacy configured quantity. Additive services bill dated entries;
    // period-total services bill exactly one replaceable usage_period_totals
    // row per canonical service-period boundary.
    const modeForService = new Map<string, "additive" | "period_total">();
    for (const serviceId of usageBilledServiceIds) {
      const configMode = serviceConfigMap.get(serviceId)?.config
        .measurement_mode;
      modeForService.set(
        serviceId,
        configMode === "period_total" ? "period_total" : "additive",
      );
    }
    const additiveServiceIds = usageBilledServiceIds.filter(
      (serviceId) => modeForService.get(serviceId) !== "period_total",
    );
    const periodTotalServiceIds = usageBilledServiceIds.filter(
      (serviceId) => modeForService.get(serviceId) === "period_total",
    );

    const periodTotalRows: Array<
      Record<string, unknown> & {
        service_id: string;
        service_name?: string | null;
        quantity?: number | string | null;
        tax_rate_id?: string | null;
        currency_rate?: number | string | null;
      }
    > = [];
    if (periodTotalServiceIds.length > 0) {
      // Load the single recorded total for this service period boundary. The
      // boundary is stored as dates (never a recurring_service_periods record
      // id), so a regenerated period row cannot fork the total into a second
      // billable report. Billed totals are consumed state, not a new charge.
      const totalQuery = db.table<any>("usage_period_totals as upt");
      db.tenantJoin(
        totalQuery,
        "service_catalog",
        "service_catalog.service_id",
        "upt.service_id",
        { type: "left" },
      );
      joinEffectiveServicePrice({
        db,
        query: totalQuery,
        catalogExpression: "service_catalog",
        catalogServiceColumn: "service_catalog.service_id",
        asOf: servicePeriodStart,
        currency: contractCurrency,
        alias: "sp",
      });
      const fetchedTotals = await totalQuery
        .where({
          "upt.tenant": this.tenant,
          "upt.client_id": clientId,
          "upt.client_contract_line_id":
            clientContractLine.contract_line_id,
          "upt.lifecycle_state": "recorded",
        })
        .whereIn("upt.service_id", periodTotalServiceIds)
        .where("upt.period_start", "=", servicePeriodStart)
        .where("upt.period_end", "=", servicePeriodEnd)
        .select(
          "upt.*",
          "service_catalog.service_name",
          "service_catalog.default_rate",
          "service_catalog.tax_rate_id",
          this.knex.raw("case when sp.is_retired then null else sp.rate end as currency_rate"),
        );
      periodTotalRows.push(...fetchedTotals);
    }

    // Present a recorded period total to the shared charge math exactly like a
    // single usage entry: one charge, minimum/tier pricing applied once to the
    // effective total. The row carries its own identity + revision so invoice
    // persistence consumes the total (not usage_tracking) and locks the exact
    // revision previewed.
    const periodTotalChargeRows = periodTotalRows.map((total) => ({
      usage_id: total.period_total_id,
      period_total_id: total.period_total_id,
      period_total_revision: Number(total.revision ?? 1),
      service_id: total.service_id,
      service_name: total.service_name ?? null,
      quantity: total.quantity ?? 0,
      tax_rate_id: total.tax_rate_id ?? null,
      currency_rate: total.currency_rate ?? null,
    }));

    const usageRecordQuery = db.table<any>("usage_tracking");
    db.tenantJoin(
      usageRecordQuery,
      "service_catalog",
      "service_catalog.service_id",
      "usage_tracking.service_id",
      { type: "left" },
    );
    joinEffectiveServicePrice({
      db,
      query: usageRecordQuery,
      catalogExpression: "service_catalog",
      catalogServiceColumn: "service_catalog.service_id",
      asOf: servicePeriodStart,
      currency: contractCurrency,
      alias: "sp",
    });

    usageRecordQuery
      .where({
        "usage_tracking.client_id": clientId,
        "usage_tracking.tenant": this.tenant,
        "usage_tracking.invoiced": false,
      })
      .whereIn("usage_tracking.service_id", additiveServiceIds)
      .where("usage_tracking.usage_date", ">=", servicePeriodStartExclusive)
      .where("usage_tracking.usage_date", "<", servicePeriodEndExclusive)
      .where(function (this: Knex.QueryBuilder) {
        // Either the usage record has the specific contract line ID (use contract_line_id for contract associations)
        this.where(
          "usage_tracking.contract_line_id",
          clientContractLine.contract_line_id,
        );
        if (uniquelyAssignableServiceIds.length > 0) {
          // Unassigned usage is allocatable only when service-to-line matching is unique.
          this.orWhere(function (this: Knex.QueryBuilder) {
            this.whereNull("usage_tracking.contract_line_id").whereIn(
              "usage_tracking.service_id",
              uniquelyAssignableServiceIds,
            );
          });
        }
      })
      .select(
        "usage_tracking.*",
        "service_catalog.service_name",
        "service_catalog.default_rate",
        "service_catalog.tax_rate_id",
        this.knex.raw("case when sp.is_retired then null else sp.rate end as currency_rate"),
      ); // Fetch tax_rate_id

    const fetchedUsageRecords: any[] = [
      ...((await usageRecordQuery) as Array<Record<string, unknown>>),
      ...periodTotalChargeRows,
    ];

    // Per-service pricing pre-validation, mirroring the shared usage charge
    // math exactly (contract-line custom rate, else the contract-currency
    // catalog price, else enabled rate tiers). A recorded report that cannot
    // be priced is a calculation error — a typed diagnostic, never
    // "unreported": the loader withholds the unpriceable rows so the rest of
    // the document still computes and preview can name the broken service,
    // while invoice generation refuses the window rather than silently
    // omitting a recorded charge.
    const calculationErrorServiceIds = new Set<string>();
    for (const record of fetchedUsageRecords) {
      const recordServiceId = record.service_id as string;
      if (!modeForService.has(recordServiceId)) {
        continue;
      }
      const entry = serviceConfigMap.get(recordServiceId);
      const hasCustomRate = Boolean(entry?.config.custom_rate);
      const hasCurrencyRate = record.currency_rate != null;
      const tiered = Boolean(
        entry?.config.enable_tiered_pricing &&
          (entry?.rateTiers.length ?? 0) > 0,
      );
      if (!hasCustomRate && !hasCurrencyRate && !tiered) {
        calculationErrorServiceIds.add(recordServiceId);
      }
    }
    const usageRecords: any[] =
      calculationErrorServiceIds.size > 0
        ? fetchedUsageRecords.filter(
            (record) => !calculationErrorServiceIds.has(record.service_id),
          )
        : fetchedUsageRecords;

    // Usage billing is record-driven: a configured service with no eligible
    // report in the due period produces no charge. Report those services
    // explicitly so preview can distinguish "unreported" from a valid explicit
    // zero and from already-invoiced evidence. In additive mode a positive
    // minimum_usage is a floor applied only when a dated entry exists; in
    // period-total mode the same floor applies once to the reported total.
    // Neither ever turns an absent report into a charge.
    //
    // This loader runs for every contract line, and the configuredServiceIds
    // fallback lists all line services regardless of billing method. Only
    // services that are genuinely usage-billed — explicit Usage configs, or
    // any service on a Usage-type line — may be reported at all.
    const serviceIdsWithChargeableReports = new Set<string>(
      usageRecords.map(
        (record: { service_id: string; period_total_id?: string }) =>
          record.service_id,
      ),
    );
    const servicesWithoutReports = usageBilledServiceIds.filter(
      (serviceId) =>
        !serviceIdsWithChargeableReports.has(serviceId) &&
        !calculationErrorServiceIds.has(serviceId),
    );

    // LEVERAGE: pattern usage-status-row — six near-identical status literals
    // (line/service/period identity + typed state) are assembled by hand in
    // this loader; a small builder seeded with the line/period identity would
    // leave only the per-state fields at each site.
    const statusRows: IUsageServicePeriodStatus[] = [];

    // Calculation-error services carry reports the engine withheld from
    // pricing; report the typed state (with the recorded quantity) so the
    // failure never masquerades as "unreported" and never advises recording
    // more usage.
    for (const serviceId of calculationErrorServiceIds) {
      const configForService = serviceConfigMap.get(serviceId);
      const withheldRows = fetchedUsageRecords.filter(
        (record) => record.service_id === serviceId,
      );
      const reportedQuantity = withheldRows.reduce(
        (sum, record) => sum + Number(record.quantity ?? 0),
        0,
      );
      const periodTotalRow = withheldRows.find(
        (record) => record.period_total_id,
      );
      statusRows.push({
        client_contract_line_id: clientContractLine.client_contract_line_id,
        contract_line_name: clientContractLine.contract_line_name,
        service_id: serviceId,
        service_name:
          (withheldRows[0]?.service_name as string | null) ?? null,
        config_id: configForService?.config.config_id ?? null,
        service_period_start: servicePeriodStart,
        service_period_end: servicePeriodEnd,
        status: "calculation_error",
        minimum_usage: Number(configForService?.config.minimum_usage ?? 0),
        measurement_mode:
          modeForService.get(serviceId) === "period_total"
            ? "period_total"
            : "additive",
        quantity: reportedQuantity,
        ...(periodTotalRow
          ? { revision: Number(periodTotalRow.period_total_revision ?? 1) }
          : {}),
      });
    }
    if (servicesWithoutReports.length > 0) {
      const reportedNames = (await db
        .table("service_catalog")
        .where({ tenant: this.tenant })
        .whereIn("service_id", servicesWithoutReports)
        .select("service_id", "service_name")) as Array<{
        service_id: string;
        service_name: string | null;
      }>;
      const nameByServiceId = new Map(
        reportedNames.map((row) => [row.service_id, row.service_name]),
      );

      // Additive services with only invoiced entries still carry evidence of
      // reporting; they must not be re-presented as "record usage".
      const additiveNoReportIds = servicesWithoutReports.filter(
        (serviceId) => modeForService.get(serviceId) !== "period_total",
      );
      const periodTotalNoReportIds = servicesWithoutReports.filter(
        (serviceId) => modeForService.get(serviceId) === "period_total",
      );

      const additiveInvoicedServiceIds = new Set<string>();
      if (additiveNoReportIds.length > 0) {
        const invoicedQuery = db.table<any>("usage_tracking")
          .where({
            "usage_tracking.client_id": clientId,
            "usage_tracking.tenant": this.tenant,
            "usage_tracking.invoiced": true,
          })
          .whereIn("usage_tracking.service_id", additiveNoReportIds)
          .where(
            "usage_tracking.usage_date",
            ">=",
            servicePeriodStartExclusive,
          )
          .where("usage_tracking.usage_date", "<", servicePeriodEndExclusive)
          .where(function (this: Knex.QueryBuilder) {
            this.where(
              "usage_tracking.contract_line_id",
              clientContractLine.contract_line_id,
            );
            if (uniquelyAssignableServiceIds.length > 0) {
              this.orWhere(function (this: Knex.QueryBuilder) {
                this.whereNull("usage_tracking.contract_line_id").whereIn(
                  "usage_tracking.service_id",
                  uniquelyAssignableServiceIds,
                );
              });
            }
          });
        const invoicedRows = await invoicedQuery.select(
          "usage_tracking.service_id",
        );
        for (const row of invoicedRows) {
          additiveInvoicedServiceIds.add(row.service_id);
        }
      }

      // Usage that exists in-period but is excluded from this line's charges
      // by unresolved attribution: entries with no contract line whose service
      // more than one line covers cannot be deterministically assigned, so the
      // engine defers them to the unresolved-charge review instead of charging
      // them here. Report that state distinctly — the fix is to resolve
      // attribution, never to record more usage.
      const attributionExcludedServiceIds = new Set<string>();
      const ambiguousCandidateIds = additiveNoReportIds.filter(
        (serviceId) => !uniquelyAssignableServiceIds.includes(serviceId),
      );
      if (ambiguousCandidateIds.length > 0) {
        const excludedRows = await db
          .table("usage_tracking")
          .where({
            client_id: clientId,
            tenant: this.tenant,
            invoiced: false,
          })
          .whereNull("contract_line_id")
          .whereIn("service_id", ambiguousCandidateIds)
          .where("usage_date", ">=", servicePeriodStartExclusive)
          .where("usage_date", "<", servicePeriodEndExclusive)
          .select("service_id");
        for (const row of excludedRows) {
          attributionExcludedServiceIds.add(row.service_id);
        }
      }

      const periodTotalBilledServiceIds = new Set<string>();
      if (periodTotalNoReportIds.length > 0) {
        const billedRows = await db
          .table("usage_period_totals")
          .where({
            tenant: this.tenant,
            client_id: clientId,
            client_contract_line_id: clientContractLine.contract_line_id,
            lifecycle_state: "billed",
          })
          .whereIn("service_id", periodTotalNoReportIds)
          .where("period_start", "=", servicePeriodStart)
          .where("period_end", "=", servicePeriodEnd)
          .select("service_id", "quantity", "revision");
        for (const row of billedRows) {
          periodTotalBilledServiceIds.add(row.service_id);
        }
      }

      obligationSink.usageStatuses = obligationSink.usageStatuses ?? [];
      for (const serviceId of servicesWithoutReports) {
        const configForService = serviceConfigMap.get(serviceId);
        const mode =
          modeForService.get(serviceId) === "period_total"
            ? ("period_total" as const)
            : ("additive" as const);
        const minimumUsage = Number(
          configForService?.config.minimum_usage ?? 0,
        );
        if (mode === "period_total" && periodTotalBilledServiceIds.has(serviceId)) {
          const billedRow = await db
            .table("usage_period_totals")
            .where({
              tenant: this.tenant,
              client_id: clientId,
              client_contract_line_id: clientContractLine.contract_line_id,
              service_id: serviceId,
              lifecycle_state: "billed",
            })
            .where("period_start", "=", servicePeriodStart)
            .where("period_end", "=", servicePeriodEnd)
            .first("quantity", "revision");
          statusRows.push({
            client_contract_line_id:
              clientContractLine.client_contract_line_id,
            contract_line_name: clientContractLine.contract_line_name,
            service_id: serviceId,
            service_name: nameByServiceId.get(serviceId) ?? null,
            config_id: configForService?.config.config_id ?? null,
            service_period_start: servicePeriodStart,
            service_period_end: servicePeriodEnd,
            status: "already_invoiced",
            minimum_usage: minimumUsage,
            measurement_mode: mode,
            quantity: Number(billedRow?.quantity ?? 0),
            revision: Number(billedRow?.revision ?? 1),
          });
        } else if (
          mode === "additive" &&
          attributionExcludedServiceIds.has(serviceId)
        ) {
          statusRows.push({
            client_contract_line_id:
              clientContractLine.client_contract_line_id,
            contract_line_name: clientContractLine.contract_line_name,
            service_id: serviceId,
            service_name: nameByServiceId.get(serviceId) ?? null,
            config_id: configForService?.config.config_id ?? null,
            service_period_start: servicePeriodStart,
            service_period_end: servicePeriodEnd,
            status: "attribution_excluded",
            minimum_usage: minimumUsage,
            measurement_mode: mode,
          });
        } else if (
          mode === "additive" &&
          additiveInvoicedServiceIds.has(serviceId)
        ) {
          statusRows.push({
            client_contract_line_id:
              clientContractLine.client_contract_line_id,
            contract_line_name: clientContractLine.contract_line_name,
            service_id: serviceId,
            service_name: nameByServiceId.get(serviceId) ?? null,
            config_id: configForService?.config.config_id ?? null,
            service_period_start: servicePeriodStart,
            service_period_end: servicePeriodEnd,
            status: "already_invoiced",
            minimum_usage: minimumUsage,
            measurement_mode: mode,
          });
        } else {
          statusRows.push({
            client_contract_line_id:
              clientContractLine.client_contract_line_id,
            contract_line_name: clientContractLine.contract_line_name,
            service_id: serviceId,
            service_name: nameByServiceId.get(serviceId) ?? null,
            config_id: configForService?.config.config_id ?? null,
            service_period_start: servicePeriodStart,
            service_period_end: servicePeriodEnd,
            status:
              mode === "period_total" ? "unreported" : "missing_usage",
            minimum_usage: minimumUsage,
            measurement_mode: mode,
          });
        }
      }
    }

    // Explicit diagnostics for every recorded period total. A zero report is
    // an explicit zero (or a report a positive minimum raises to billable); a
    // positive report is billable. Every status carries the total's stored
    // revision so preview exposes exactly which report revision it priced —
    // finalization consumes that same revision or refuses (stale preview).
    for (const total of periodTotalRows) {
      if (calculationErrorServiceIds.has(total.service_id as string)) {
        continue;
      }
      const serviceConfig = serviceConfigMap.get(total.service_id);
      const minimumUsage = Number(
        serviceConfig?.config.minimum_usage ?? 0,
      );
      const reportedQuantity = Number(total.quantity ?? 0);
      if (reportedQuantity > 0) {
        statusRows.push({
          client_contract_line_id: clientContractLine.client_contract_line_id,
          contract_line_name: clientContractLine.contract_line_name,
          service_id: total.service_id,
          service_name: (total.service_name as string | null) ?? null,
          config_id: serviceConfig?.config.config_id ?? null,
          service_period_start: servicePeriodStart,
          service_period_end: servicePeriodEnd,
          status: "billable",
          minimum_usage: minimumUsage,
          measurement_mode: "period_total",
          quantity: reportedQuantity,
          billable_quantity: Math.max(reportedQuantity, minimumUsage),
          revision: Number(total.revision ?? 1),
          minimum_applied: minimumUsage > reportedQuantity,
        });
      } else {
        statusRows.push({
          client_contract_line_id: clientContractLine.client_contract_line_id,
          contract_line_name: clientContractLine.contract_line_name,
          service_id: total.service_id,
          service_name:
            (total.service_name as string | null) ??
            serviceConfig?.config.service_id ??
            null,
          config_id: serviceConfig?.config.config_id ?? null,
          service_period_start: servicePeriodStart,
          service_period_end: servicePeriodEnd,
          status:
            minimumUsage > 0 ? "minimum_raised_zero" : "explicit_zero",
          minimum_usage: minimumUsage,
          measurement_mode: "period_total",
          quantity: 0,
          billable_quantity: minimumUsage > 0 ? minimumUsage : 0,
          revision: Number(total.revision ?? 1),
          minimum_applied: minimumUsage > 0,
        });
      }
    }
    obligationSink.usageStatuses = obligationSink.usageStatuses ?? [];
    obligationSink.usageStatuses.push(...statusRows);

    const obligation = {
      kind: "usage",
      executionMode: "live",
      inputs: {
        billingPeriod,
        clientContractLine,
        timing: timingResolution,
        client,
        serviceConfigMap: serviceConfigMap as Map<
          string,
          UsageServiceConfigEntry
        >,
        usageRecords,
        contractCurrency,
        billingProfile: await this.loadChargeProfileAssignments(
          clientId,
          clientContractLine,
        ),
      },
      taxContext: await this.loadChargeComputeTaxContext({
        client,
        locationId: clientContractLine.location_id,
        services: usageRecords,
        billingProfileIds: [
          clientContractLine.billing_profile_id,
          clientContractLine.contract_billing_profile_id,
        ],
      }),
    } as const;
    this.addContractObligation(obligationSink, {
      obligationId: `usage:${clientContractLine.client_contract_line_id}:${servicePeriodStart}`,
      tenantId: this.tenant,
      contractLineId: clientContractLine.client_contract_line_id,
      charge: obligation,
    });
    return;
  }

  private async getUniquelyAssignableServiceIdsForLine(input: {
    clientId: string;
    serviceIds: string[];
    contractLineId: string;
    servicePeriodStartExclusive: ISO8601String;
    servicePeriodEndExclusive: ISO8601String;
  }): Promise<string[]> {
    if (!this.tenant || input.serviceIds.length === 0) {
      return [];
    }

    const db = tenantDb(this.knex, this.tenant);
    const uniqueAssignmentQuery = db.table("client_contracts as cc");
    db.tenantJoin(
      uniqueAssignmentQuery,
      "contracts as c",
      "c.contract_id",
      "cc.contract_id",
    );
    db.tenantJoin(
      uniqueAssignmentQuery,
      "contract_lines as cl",
      "cl.contract_id",
      "c.contract_id",
    );
    db.tenantJoin(
      uniqueAssignmentQuery,
      "contract_line_services as cls",
      "cls.contract_line_id",
      "cl.contract_line_id",
    );

    const rows = await uniqueAssignmentQuery
      .where({
        "cc.tenant": this.tenant,
        "cc.client_id": input.clientId,
        "cl.is_active": true,
      })
      .whereIn("cls.service_id", input.serviceIds)
      .where("cc.start_date", "<", input.servicePeriodEndExclusive)
      .where(function (this: Knex.QueryBuilder) {
        this.whereNull("cc.end_date").orWhere(
          "cc.end_date",
          ">=",
          input.servicePeriodStartExclusive,
        );
      })
      .groupBy("cls.service_id")
      .select(
        "cls.service_id",
        this.knex.raw("COUNT(DISTINCT cl.contract_line_id) as line_count"),
        this.knex.raw("MIN(cl.contract_line_id::text) as only_line_id"),
      );

    return rows
      .filter(
        (row: any) =>
          Number(row.line_count) === 1 &&
          row.only_line_id === input.contractLineId,
      )
      .map((row: any) => row.service_id);
  }

  private async getServiceIdsForContractLine(
    contractLineId: string,
  ): Promise<string[]> {
    if (!this.tenant) {
      return [];
    }

    const db = tenantDb(this.knex, this.tenant);
    const rows = await db
      .table("contract_line_services")
      .where({
        tenant: this.tenant,
        contract_line_id: contractLineId,
      })
      .select("service_id");

    return rows
      .map((row: any) => row.service_id)
      .filter(
        (serviceId: unknown): serviceId is string =>
          typeof serviceId === "string" && serviceId.length > 0,
      );
  }

  private async loadRecurringQuantityObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    chargeType: "product" | "license",
    recurringTimingSelection: ResolvedRecurringChargeTiming | undefined,
    recurringTimingSelectionSource: CalculateBillingOptions["recurringTimingSelectionSource"],
    obligationSink: ContractObligationSink,
    periodValueProjection = false,
  ): Promise<void> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const isLicenseCharge = chargeType === "license";

    const resolvedBillingCycle =
      billingCycle ??
      (!recurringTimingSelection &&
      recurringTimingSelectionSource !== "persisted"
        ? await this.getBillingCycle(clientId, billingPeriod.startDate)
        : undefined);

    const timingResolution = this.resolveRecurringChargeTiming(
      billingPeriod,
      clientContractLine,
      resolvedBillingCycle,
      recurringTimingSelection,
      recurringTimingSelectionSource,
    );
    if (!timingResolution) {
      return;
    }

    const db = tenantDb(this.knex, this.tenant);
    const contractCurrency =
      clientContractLine.currency_code || (await this.getTenantDefaultCurrency());
    const client = (await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first()) as IClient;

    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    const tenant = this.tenant; // Capture tenant value for joins
    let planServicesQuery = db.table<any>("contract_line_services as cls");
    db.tenantJoin(
      planServicesQuery,
      "contract_line_service_configuration as clsc",
      "clsc.contract_line_id",
      "cls.contract_line_id",
      {
        on(join) {
          join.andOn("clsc.service_id", "=", "cls.service_id");
        },
      },
    );
    db.tenantJoin(
      planServicesQuery,
      "service_catalog as sc",
      "sc.service_id",
      "cls.service_id",
    );
    joinEffectiveServicePrice({
      db,
      query: planServicesQuery,
      catalogExpression: "service_catalog as sc",
      catalogServiceColumn: "sc.service_id",
      asOf: timingResolution.servicePeriodStart,
      currency: contractCurrency,
      alias: "sp",
    });
    joinPriceBookCreatedCatalogItems(
      db,
      planServicesQuery,
      "sc.tenant",
      "sc.service_id",
    );

    planServicesQuery
      .where({
        "cls.contract_line_id": clientContractLine.client_contract_line_id,
        "cls.tenant": tenant,
      })
      .andWhere("sc.item_kind", "=", "product");

    if (isLicenseCharge) {
      planServicesQuery = planServicesQuery.andWhere("sc.is_license", true);
    } else {
      planServicesQuery = planServicesQuery.andWhere(function () {
        this.where("sc.is_license", false).orWhereNull("sc.is_license");
      });
    }

    const planServices = this.billedConfigurationRows(await planServicesQuery.select(
      "sc.service_id",
      "sc.service_name",
      this.knex.raw(
        "case when pb_created.target_entity_id is null and sp.rate is null and not coalesce(sp.is_retired, false) then sc.default_rate else null end as default_rate",
      ),
      "sc.tax_rate_id",
      "clsc.config_id",
      "cls.quantity as service_quantity",
      "cls.custom_rate as service_line_custom_rate",
      "clsc.quantity as configuration_quantity",
      "clsc.custom_rate as configuration_custom_rate",
      this.knex.raw("case when sp.is_retired then null else sp.rate end as price_rate"),
      "sp.is_retired as price_retired",
      "sp.price_id as price_id",
      "sp.effective_date as price_effective_date",
      "clsc.repair_effective_from",
    ), timingResolution.servicePeriodStart);

    if (planServices.length === 0) {
      return;
    }
    await this.suppressForeignOrNonDefaultFallbackRates(
      db,
      planServices,
      contractCurrency,
      timingResolution.servicePeriodStart,
    );

    // Recurring product/license quantity & price scheduling shares the
    // unit-pricing revision store with unit-priced Fixed services. The covered
    // service-period start picks the latest revision effective on/before it;
    // with no applicable revision the untouched legacy product path runs
    // (including its historical zero/null quantity coercion). The configuration
    // columns are never rewritten here — the effective copy only feeds this
    // obligation's charge math, so earlier periods stay historical.
    const recurringUnitRevisionRows = await this.loadMergedUnitPricingRevisions(
      db,
      tenant,
      clientContractLine.client_contract_line_id,
      timingResolution.servicePeriodStart,
      clientContractLine.client_contract_id ?? null,
    );

    const revisionsByConfig = new Map<
      string,
      ReturnType<typeof toRecurringUnitRevisionCandidate>[]
    >();
    for (const row of recurringUnitRevisionRows) {
      const key = `${row.service_id}::${row.config_id}`;
      const existing = revisionsByConfig.get(key);
      const candidate = toRecurringUnitRevisionCandidate(row);
      if (existing) {
        existing.push(candidate);
      } else {
        revisionsByConfig.set(key, [candidate]);
      }
    }

    const effectivePlanServices =
      revisionsByConfig.size === 0
        ? planServices
        : planServices.map((service: any) => {
            const candidates = revisionsByConfig.get(
              `${service.service_id}::${service.config_id}`,
            );
            if (!candidates || candidates.length === 0) {
              return service;
            }
            const baseline = resolveRecurringUnitBaseline({
              kind: "product",
              quantity:
                service.configuration_quantity ?? service.service_quantity,
              configurationCustomRate: service.configuration_custom_rate,
              serviceLineCustomRate: service.service_line_custom_rate,
            });
            const effective = selectEffectiveRecurringUnitPricing({
              boundary: timingResolution.servicePeriodStart,
              baseline,
              revisions: candidates,
              clientContractId: clientContractLine.client_contract_id ?? null,
            });
            if (
              effective.source !== "revision" ||
              effective.revisionId === null ||
              effective.version === null ||
              effective.effectivePeriodStart === null
            ) {
              return service;
            }
            return {
              ...service,
              effective_pricing: {
                quantity: effective.quantity,
                pricePolicy: effective.pricePolicy,
                unitRateCents: effective.unitRateCents,
                revisionId: effective.revisionId,
                version: effective.version,
                effectivePeriodStart: effective.effectivePeriodStart,
                catalogPriceId:
                  effective.pricePolicy === "catalog"
                    ? service.price_id ?? null
                    : null,
                catalogEffectiveDate:
                  effective.pricePolicy === "catalog" &&
                  service.price_effective_date != null
                    ? normalizeScheduleDate(service.price_effective_date)
                    : null,
              },
            };
          });

    const obligation = {
      kind: chargeType,
      executionMode: "live",
      inputs: {
        clientContractLine,
        client,
        timing: timingResolution,
        chargeType,
        services: effectivePlanServices,
        contractCurrency,
        billingProfile: periodValueProjection ? null : await this.loadChargeProfileAssignments(
          clientId,
          clientContractLine,
        ),
      },
      taxContext: periodValueProjection ? PERIOD_VALUE_TAX_CONTEXT : await this.loadChargeComputeTaxContext({
        client,
        locationId: clientContractLine.location_id,
        services: planServices,
        billingProfileIds: [
          clientContractLine.billing_profile_id,
          clientContractLine.contract_billing_profile_id,
        ],
      }),
    } as const;
    this.addContractObligation(obligationSink, {
      obligationId: `${chargeType}:${clientContractLine.client_contract_line_id}:${timingResolution.servicePeriodStart}`,
      tenantId: this.tenant,
      contractLineId: clientContractLine.client_contract_line_id,
      charge: obligation,
    });
    return;
  }

  private async loadProductObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    recurringTimingSelection: ResolvedRecurringChargeTiming | undefined,
    recurringTimingSelectionSource: CalculateBillingOptions["recurringTimingSelectionSource"],
    obligationSink: ContractObligationSink,
  ): Promise<void> {
    await this.loadRecurringQuantityObligation(
      clientId,
      billingPeriod,
      clientContractLine,
      billingCycle,
      "product",
      recurringTimingSelection,
      recurringTimingSelectionSource,
      obligationSink,
    );
  }

  private async loadLicenseObligation(
    clientId: string,
    billingPeriod: IBillingPeriod,
    clientContractLine: IClientContractLine,
    billingCycle: string | undefined,
    recurringTimingSelection: ResolvedRecurringChargeTiming | undefined,
    recurringTimingSelectionSource: CalculateBillingOptions["recurringTimingSelectionSource"],
    obligationSink: ContractObligationSink,
  ): Promise<void> {
    await this.loadRecurringQuantityObligation(
      clientId,
      billingPeriod,
      clientContractLine,
      billingCycle,
      "license",
      recurringTimingSelection,
      recurringTimingSelectionSource,
      obligationSink,
    );
  }

  private async calculateTicketFixedFeeCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    currencyCode: string,
  ): Promise<IFixedPriceCharge[]> {
    await this.initKnex();
    if (!this.tenant) throw new Error("Tenant context is required for ticket fixed-fee billing.");
    const db = tenantDb(this.knex, this.tenant);
    const query = db.table("ticket_fixed_fee_services as f");
    db.tenantJoin(query, "service_catalog as sc", "sc.service_id", "f.service_id");
    const rows = await query.where({
      "f.client_id": clientId, "f.is_billed": false, "f.currency_code": currencyCode,
    })
      .where("f.created_at", "<", billingPeriod.endDate)
      .orderBy("f.entry_id")
      .select("f.*", "sc.service_name", "sc.tax_rate_id",
        this.knex.raw("f.updated_at::text as source_updated_at"));
    if (rows.length === 0) return [];
    const client = await db.table("clients").where("client_id", clientId).first();
    if (!client) throw new Error(`Client ${clientId} not found for ticket fixed-fee billing.`);
    // Many entries share a service, so resolve each service's tax info and the
    // client default region once rather than per entry.
    const taxInfoByService = new Map<string, Promise<{ taxRegion: string | null; isTaxable: boolean }>>();
    let clientDefaultRegion: Promise<string | null> | undefined;
    return Promise.all(rows.map(async (row): Promise<IFixedPriceCharge> => {
      const quantity = Number(row.quantity);
      const rate = Number(row.rate);
      const total = quantity * rate;
      if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(rate) || rate < 0 ||
          !Number.isSafeInteger(total)) {
        throw new Error(`Ticket fixed-fee entry ${row.entry_id} has an invalid quantity or rate.`);
      }
      const taxInfoKey = `${row.service_id}|${row.tax_rate_id ?? ""}`;
      let taxInfo = taxInfoByService.get(taxInfoKey);
      if (!taxInfo) {
        taxInfo = this.getTaxInfoFromService({ service_id: row.service_id, tax_rate_id: row.tax_rate_id });
        taxInfoByService.set(taxInfoKey, taxInfo);
      }
      const { taxRegion, isTaxable } = await taxInfo;
      if (taxRegion == null && !clientDefaultRegion) {
        clientDefaultRegion = this.getClientDefaultTaxRegionCode(clientId);
      }
      const region = taxRegion ?? await clientDefaultRegion ?? undefined;
      const tax = !client.is_tax_exempt && isTaxable && region
        ? await new TaxService().calculateTax(clientId, total, billingPeriod.endDate, region, true, currencyCode)
        : { taxAmount: 0, taxRate: 0 };
      return {
        type: "fixed", ticket_fixed_fee_id: row.entry_id,
        ticket_fixed_fee_updated_at: row.source_updated_at,
        serviceId: row.service_id, serviceName: row.description || row.service_name,
        quantity, rate, total, is_taxable: isTaxable, tax_region: region,
        tax_amount: tax.taxAmount, tax_rate: tax.taxRate,
      };
    }));
  }

  private async calculateMaterialCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    currencyCode: string,
    projectId?: string,
    projectBillingContext?: ProjectBillingContext,
    projectTarget?: CalculateBillingOptions["projectTarget"],
  ): Promise<IProductCharge[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const tenant = this.tenant;
    const db = tenantDb(this.knex, tenant);
    const client = (await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant,
      })
      .first()) as IClient;

    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    let materialRows: any[] = [];

    try {
      if (projectId) {
        const projectMaterialsQuery = db
          .table("project_materials as pm")
          .select([
            this.knex.raw(`'project' as source_type`),
            "pm.project_material_id as source_id",
            "pm.project_id",
            "pm.service_id",
            "pm.quantity",
            "pm.rate",
            "pm.currency_code",
            "pm.description",
            "pm.created_at",
            "pm.billing_destination",
            "pm.billing_schedule_entry_id",
            "sc.service_name",
            "sc.tax_rate_id",
          ]);
        db.tenantJoin(
          projectMaterialsQuery,
          "service_catalog as sc",
          "pm.service_id",
          "sc.service_id",
        );
        materialRows = await projectMaterialsQuery.where({
          "pm.tenant": tenant,
          "pm.client_id": clientId,
          "pm.project_id": projectId,
          "pm.is_billed": false,
        });
        const selectedScheduleEntryIds = new Set(projectTarget?.entryIds ?? []);
        const selectedMaterialIds = projectTarget?.selectedMaterialIds
          ? new Set(projectTarget.selectedMaterialIds)
          : null;
        materialRows = materialRows.filter((row) => {
          if (selectedMaterialIds && !selectedMaterialIds.has(row.source_id)) {
            return false;
          }
          const eligible = isProjectMaterialEligible(row, {
            mode: projectTarget?.materialMode ?? "project_invoice",
            selectedScheduleEntryIds,
            projectClosed: projectTarget?.projectClosed === true,
          });
          if (eligible && row.currency_code !== currencyCode) {
            throw new Error(
              `Project product ${row.source_id} is routed to this project invoice in ${row.currency_code}, ` +
                `but the project bills in ${currencyCode}. Change it to Separate product invoice.`,
            );
          }
          return eligible;
        });
      } else {
        const ticketMaterialsQuery = db
          .table("ticket_materials as tm")
          .select([
            this.knex.raw(`'ticket' as source_type`),
            "tm.ticket_material_id as source_id",
            this.knex.raw("NULL as project_id"),
            "tm.service_id",
            "tm.quantity",
            "tm.rate",
            "tm.currency_code",
            "tm.description",
            "tm.created_at",
            this.knex.raw("tm.updated_at::text as source_updated_at"),
            "sc.service_name",
            "sc.tax_rate_id",
          ]);
        db.tenantJoin(
          ticketMaterialsQuery,
          "service_catalog as sc",
          "tm.service_id",
          "sc.service_id",
        );
        materialRows = await ticketMaterialsQuery
          .where({
            "tm.tenant": tenant,
            "tm.client_id": clientId,
            "tm.is_billed": false,
            "tm.billing_mode": BILLABLE_TICKET_MATERIAL_MODE,
            "tm.currency_code": currencyCode,
          })
          .where("tm.created_at", "<", billingPeriod.endDate);
      }
    } catch (err: any) {
      if (err?.code === "42P01") {
        return [];
      }
      throw err;
    }

    const chargesPromises = (materialRows as any[]).map(
      async (row): Promise<IProductCharge> => {
        const quantity = Math.max(1, Number(row.quantity || 1));
        const rate = Math.round(Number(row.rate || 0));
        const total = rate * quantity;

        const { taxRegion: serviceTaxRegion, isTaxable } =
          await this.getTaxInfoFromService({
            service_id: row.service_id,
            tax_rate_id: row.tax_rate_id,
          });

        let taxAmount = 0;
        let taxRate = 0;
        const effectiveTaxRegion =
          serviceTaxRegion ??
          (await this.getClientDefaultTaxRegionCode(client.client_id)) ??
          undefined;

        if (!client.is_tax_exempt && isTaxable && effectiveTaxRegion) {
          try {
            const taxServiceInstance = new TaxService();
            const taxResult = await taxServiceInstance.calculateTax(
              client.client_id,
              total,
              billingPeriod.endDate,
              effectiveTaxRegion,
              true,
              currencyCode || await this.getTenantDefaultCurrency(),
            );
            taxRate = taxResult.taxRate;
            taxAmount = taxResult.taxAmount;
          } catch (error) {
            console.error(
              `Error calculating initial tax for material ${row.source_type} ${row.source_id}:`,
              error,
            );
          }
        }

        const description = row.description || row.service_name || "Material";
        const projectConfig =
          row.source_type === "project" && row.project_id
            ? projectBillingContext?.configsByProjectId.get(row.project_id)
            : undefined;

        return {
          type: "product",
          serviceId: row.service_id,
          serviceName: description,
          quantity,
          rate,
          total,
          tax_amount: taxAmount,
          tax_rate: taxRate,
          tax_region: effectiveTaxRegion,
          is_taxable: isTaxable,
          servicePeriodStart: billingPeriod.startDate,
          servicePeriodEnd: billingPeriod.endDate,
          billingTiming: "arrears",
          ...(projectConfig?.billing_model === "time_and_materials"
            ? {
                project_id: projectConfig.project_id,
                project_name: projectConfig.project_name,
                project_number: projectConfig.project_number,
                project_billing_config_id: projectConfig.config_id,
              }
            : {}),
          material_source_type: row.source_type,
          material_source_id: row.source_id,
          ...(row.source_type === "ticket"
            ? { material_source_updated_at: row.source_updated_at }
            : {}),
        };
      },
    );

    return Promise.all(chargesPromises);
  }

  /**
   * Pending one-time mid-period quantity true-ups for contracts on this
   * invoice, shaped as supplemental charges so the shared discount pipeline
   * resolves applicable fixed/percentage discounts once and preview ==
   * generation. Each charge carries its companion provenance contract so
   * generation can persist a source-linked row and reconcile (never duplicate)
   * on regeneration. Credits stay out of any positive discount base because the
   * compute pipeline only discounts positive eligible lines.
   */
  private async loadPendingContractChangeCharges(
    clientId: string,
    billingPeriod: IBillingPeriod,
    client: IClient | undefined,
    billingCurrency: string,
    clientContractLines: IClientContractLine[],
  ): Promise<IBillingCharge[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }
    // No initialized connection (e.g. a pure unit fixture): nothing to read.
    if (!this.knex || typeof this.knex !== "function") return [];
    const lineIds = [
      ...new Set(
        clientContractLines
          .map((line) => line.client_contract_line_id)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (lineIds.length === 0) return [];

    const db = tenantDb(this.knex, this.tenant);
    let adjustments: ContractChangeLedgerRow[];
    try {
      // One authoritative target selector, shared with reconciliation: an
      // adjustment is priced here only when this billing window is its target,
      // never when an earlier editable draft already owns it.
      adjustments = await resolveContractChangeChargesForWindow({
        conn: this.knex,
        tenant: this.tenant,
        clientId,
        currencyCode: billingCurrency,
        window: {
          start: contractAdjustmentDateOnly(billingPeriod.startDate),
          end: contractAdjustmentDateOnly(billingPeriod.endDate),
        },
        lineIds,
        clientContractIds: [
          ...new Set(
            clientContractLines
              .map((line) => line.client_contract_id)
              .filter((id): id is string => Boolean(id)),
          ),
        ],
      });
    } catch (error) {
      // Additive migration: a schema that predates the ledger bills exactly as
      // before rather than failing the whole invoice.
      if ((error as { code?: string })?.code === "42P01") return [];
      throw error;
    }
    if (adjustments.length === 0) return [];

    const lineById = new Map(
      clientContractLines.map((line) => [line.client_contract_line_id, line]),
    );
    const serviceIds = [...new Set(adjustments.map((row) => String(row.service_id)))];
    const services = (await db
      .table("service_catalog")
      .where({ tenant: this.tenant })
      .whereIn("service_id", serviceIds)
      .select("service_id", "service_name", "tax_rate_id")) as Array<{
      service_id: string;
      service_name: string | null;
      tax_rate_id: string | null;
    }>;
    const serviceById = new Map(services.map((service) => [service.service_id, service]));

    const charges: IBillingCharge[] = [];
    for (const row of adjustments) {
      const serviceId = String(row.service_id);
      const contractLineId = String(row.contract_line_id);
      const line = lineById.get(contractLineId);
      const service = serviceById.get(serviceId);
      const total = Number(row.amount_cents);

      const { taxRegion: serviceTaxRegion, isTaxable } =
        await this.getTaxInfoFromService({
          service_id: serviceId,
          tax_rate_id: service?.tax_rate_id ?? null,
        });
      const effectiveTaxRegion =
        serviceTaxRegion ??
        (client ? await this.getClientDefaultTaxRegionCode(client.client_id) : undefined) ??
        undefined;

      let taxAmount = 0;
      let taxRate = 0;
      // Credits are not taxed, mirroring how the engine treats other credit
      // lines; a positive true-up is taxed through the same tax service as a
      // recurring charge so preview and generation agree.
      if (!client?.is_tax_exempt && isTaxable && effectiveTaxRegion && total > 0) {
        try {
          const taxServiceInstance = new TaxService();
          const taxResult = await taxServiceInstance.calculateTax(
            client!.client_id,
            total,
            billingPeriod.endDate,
            effectiveTaxRegion,
            true,
            billingCurrency || await this.getTenantDefaultCurrency(),
          );
          taxRate = taxResult.taxRate;
          taxAmount = taxResult.taxAmount;
        } catch (error) {
          console.error(
            `Error calculating tax for mid-period adjustment ${String(row.adjustment_id)}:`,
            error,
          );
        }
      }

      const profile = line
        ? resolveChargeProfile(await this.loadChargeProfileAssignments(clientId, line))
        : null;
      charges.push({
        type: "fixed",
        serviceId,
        billing_profile_id: profile?.billingProfileId,
        billing_profile_source: profile?.source,
        config_id: String(row.config_id),
        client_contract_line_id: contractLineId,
        serviceName: describeContractChange(service?.service_name ?? "recurring item", {
          adjustment_period_start: row.adjustment_period_start,
          adjustment_period_end: row.adjustment_period_end,
          mid_period_effective_date: row.mid_period_effective_date,
          segment_end_date: row.segment_end_date ?? null,
          quantity_delta: row.quantity_delta,
          unit_rate_cents: row.unit_rate_cents,
          covered_days: row.covered_days,
          full_period_days: row.full_period_days,
          amount_cents: row.amount_cents,
        }, billingCurrency),
        quantity: Math.abs(Number(row.quantity_delta)),
        rate: Number(row.unit_rate_cents),
        total,
        tax_amount: taxAmount,
        tax_rate: taxRate,
        tax_region: effectiveTaxRegion,
        is_taxable: Boolean(isTaxable),
        client_contract_id: row.client_contract_id ?? line?.client_contract_id ?? undefined,
        contract_name: line?.contract_name || undefined,
        servicePeriodStart: normalizeRecurringBoundary(row.adjustment_period_start),
        servicePeriodEnd: Temporal.PlainDate.from(normalizeRecurringBoundary(row.adjustment_period_end)).subtract({ days: 1 }).toString(),
        billingTiming: line?.billing_timing ?? "arrears",
        contractChangeAdjustment: {
          adjustmentId: String(row.adjustment_id),
          sourceKind: "contract_change",
          revisionId: String(row.revision_id),
          revisionVersion: Number(row.revision_version),
          periodStart: normalizeRecurringBoundary(row.adjustment_period_start),
          periodEnd: normalizeRecurringBoundary(row.adjustment_period_end),
          amountCents: total,
          reason: String(row.reason),
          newQuantity: Number(row.new_quantity),
          previousQuantity: Number(row.previous_quantity),
          quantityDelta: Number(row.quantity_delta),
          unitRateCents: Number(row.unit_rate_cents),
          coveredDays: Number(row.covered_days),
          fullPeriodDays: Number(row.full_period_days),
        },
      });
    }
    return charges;
  }

  private activeFixedChargeClientContractId: string | null = null;

  private async loadMergedUnitPricingRevisions(
    db: ReturnType<typeof tenantDb>,
    tenant: string,
    contractLineId: string,
    effectiveOnOrBefore: string,
    clientContractId: string | null,
  ): Promise<
    Array<{
      revision_id: string;
      client_contract_id: string | null;
      service_id: string;
      config_id: string;
      quantity: number | string;
      unit_rate_cents: number | string | null;
      price_policy: string | null;
      version: number | string | null;
      effective_period_start: string | Date;
      created_at?: string | Date | null;
      updated_at?: string | Date | null;
    }>
  > {
    const baseRowsRaw = await db
      .table("contract_line_unit_pricing_revisions")
      .where({
        tenant,
        contract_line_id: contractLineId,
      })
      .where("effective_period_start", "<=", effectiveOnOrBefore)
      .orderBy("effective_period_start", "desc")
      .orderBy("created_at", "desc");
    const baseRows = Array.isArray(baseRowsRaw)
      ? baseRowsRaw.map((row: any) => ({
          ...row,
          client_contract_id: null as string | null,
        }))
      : [];

    let assignmentRows: any[] = [];
    if (
      clientContractId &&
      this.knex &&
      typeof this.knex.schema?.hasTable === "function" &&
      (await this.knex.schema.hasTable("contract_assignment_unit_pricing_revisions"))
    ) {
      const assignmentRowsRaw = await db
        .table("contract_assignment_unit_pricing_revisions")
        .where({
          tenant,
          client_contract_id: clientContractId,
          contract_line_id: contractLineId,
        })
        .where("effective_period_start", "<=", effectiveOnOrBefore)
        .orderBy("effective_period_start", "desc")
        .orderBy("version", "desc")
        .orderBy("created_at", "desc");
      if (Array.isArray(assignmentRowsRaw)) {
        assignmentRows = assignmentRowsRaw;
      }
    }

    if (assignmentRows.length === 0) {
      return baseRows;
    }

    const toTimestampMs = (value: unknown): number => {
      if (value instanceof Date) return value.getTime();
      if (typeof value === "string" && value.length > 0) {
        const parsed = Date.parse(value);
        return Number.isNaN(parsed) ? 0 : parsed;
      }
      return 0;
    };

    return [...baseRows, ...assignmentRows].sort((a, b) => {
      const startA = normalizeRecurringBoundary(a.effective_period_start);
      const startB = normalizeRecurringBoundary(b.effective_period_start);
      if (startA !== startB) return startA > startB ? -1 : 1;
      const scopeA = a.client_contract_id ? 0 : 1;
      const scopeB = b.client_contract_id ? 0 : 1;
      if (scopeA !== scopeB) return scopeA - scopeB;
      const verA = Number(a.version ?? 1);
      const verB = Number(b.version ?? 1);
      if (verA !== verB) return verB - verA;
      return toTimestampMs(b.created_at) - toTimestampMs(a.created_at);
    });
  }

  private async hasExistingServicePeriodCharge(
    clientContractLineId: string,
    servicePeriodStart: ISO8601String,
    servicePeriodEnd: ISO8601String,
    billingTiming: "arrears" | "advance",
    clientContractId?: string | null,
  ): Promise<boolean> {
    const effectiveClientContractId = clientContractId ?? this.activeFixedChargeClientContractId;
    await this.initKnex();
    if (!this.knex || !this.tenant) {
      throw new Error("Database connection not initialized");
    }

    // Note: client_contract_line_id is actually a contract_line_id value (see getClientContractLinesAndCycle)
    const db = tenantDb(this.knex, this.tenant);
    const existingChargeQuery = db.table("invoice_charge_details as iid");
    db.tenantJoin(
      existingChargeQuery,
      "contract_line_service_configuration as clsc",
      "iid.config_id",
      "clsc.config_id",
    );
    if (effectiveClientContractId) {
      db.tenantJoin(
        existingChargeQuery,
        "invoice_charges as ic",
        "ic.item_id",
        "iid.item_id",
      );
      existingChargeQuery.where((qb) => {
        qb.where("ic.client_contract_id", effectiveClientContractId).orWhereNull("ic.client_contract_id");
      });
    }

    const existing = await existingChargeQuery
      .where("clsc.contract_line_id", clientContractLineId)
      .andWhere("iid.service_period_start", servicePeriodStart)
      .andWhere("iid.service_period_end", servicePeriodEnd)
      .andWhere("iid.billing_timing", billingTiming)
      .first();

    if (existing) {
      return true;
    }

    const servicePeriodEndExclusive = toISODate(
      toPlainDate(servicePeriodEnd).add({ days: 1 }),
    );
    const recurringQuery = db
      .table("recurring_service_periods as rsp")
      // A cadence prepaid block fee is the other advance stream a line can bill.
      .whereIn("rsp.charge_family", ["fixed", "prepaid_block"])
      .where("rsp.due_position", billingTiming)
      .whereNotNull("rsp.invoice_id")
      .where("rsp.obligation_id", clientContractLineId)
      .where("rsp.service_period_start", servicePeriodStart)
      .where((qb) => {
        qb.where("rsp.service_period_end", servicePeriodEnd).orWhere(
          "rsp.service_period_end",
          servicePeriodEndExclusive,
        );
      });
    if (effectiveClientContractId) {
      const assignment = await db
        .table("client_contracts")
        .where({ client_contract_id: effectiveClientContractId })
        .first<{ client_id: string } | undefined>("client_id");
      if (assignment?.client_id) {
        db.tenantJoin(recurringQuery, "invoices as inv", "inv.invoice_id", "rsp.invoice_id");
        recurringQuery.where("inv.client_id", assignment.client_id);
      }
    }
    const recurringLinkedCharge = await recurringQuery.first("rsp.record_id");

    return Boolean(recurringLinkedCharge);
  }

  private calculatePeriodDaysExclusive(
    start: ISO8601String,
    end: ISO8601String,
  ): number {
    const startPlain = toPlainDate(start);
    const endPlain = toPlainDate(end);
    if (Temporal.PlainDate.compare(endPlain, startPlain) <= 0) {
      return 0;
    }
    return startPlain.until(endPlain, { largestUnit: "days" }).days;
  }

  private async fetchDiscounts(
    clientId: string,
    billingPeriod: IBillingPeriod,
    charges: IBillingCharge[] = [],
  ): Promise<IDiscount[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    return resolveInvoiceDiscounts(this.knex, this.tenant, clientId, billingPeriod, charges);
  }

  private async fetchAdjustments(clientId: string): Promise<IAdjustment[]> {
    await this.initKnex();
    if (!this.tenant) {
      throw new Error("tenant context not found");
    }

    const db = tenantDb(this.knex, this.tenant);
    const client = await db
      .table("clients")
      .where({
        client_id: clientId,
        tenant: this.tenant,
      })
      .first();
    if (!client) {
      throw new Error(`Client ${clientId} not found in tenant ${this.tenant}`);
    }

    const adjustments = await db
      .unscoped<any>(
        "adjustments",
        "legacy adjustments table is not schema-backed; scoped manually by validated client tenant",
      )
      .where({
        client_id: clientId,
        tenant: client.tenant,
      });
    return Array.isArray(adjustments) ? (adjustments as IAdjustment[]) : [];
  }

  /**
   * Recalculates an entire invoice, including tax amounts and totals.
   * This is used when updating manual items to ensure all calculations are consistent.
   */
  async recalculateInvoice(
    invoiceId: string,
    existingTransaction?: Knex.Transaction,
    existingTenant?: string,
  ): Promise<void> {
    if (!existingTransaction || (!this.tenant && !existingTenant)) {
      await this.initKnex();
    }

    const tenant = existingTenant ?? this.tenant;
    if (!tenant) {
      throw new Error("tenant context not found");
    }

    const recalculate = async (trx: Knex.Transaction) => {
      const db = tenantDb(trx, tenant);

      console.log(`Recalculating invoice ${invoiceId}`);

      // Consistent lock order across billing mutations: acquire tenant billing
      // lock before taking row locks on `invoices` or adjustment ledgers.
      const hasRealSqlTrx = typeof trx.raw === "function";
      if (hasRealSqlTrx) {
        await lockTenantBilling(trx, tenant);
      }

      const invoice = await db
        .table("invoices")
        .where({
          invoice_id: invoiceId,
          tenant,
        })
        .forUpdate()
        .first();

      if (!invoice) {
        throw new Error(`Invoice ${invoiceId} not found in tenant ${tenant}`);
      }

      // Protected-snapshot immutability: finalized, paid, cancelled, exporting,
      // or exported invoices must never be recalculated or mutated under races.
      const normalizedStatus =
        typeof invoice.status === "string" ? invoice.status.trim().toLowerCase() : "";
      if (
        invoice.finalized_at != null ||
        (normalizedStatus.length > 0 && normalizedStatus !== "draft")
      ) {
        return;
      }
      if (hasRealSqlTrx) {
        if (
          (await findInvoiceExportInProgress(trx as unknown as Knex, tenant, invoiceId)) ||
          (await findInvoiceAccountingMapping(trx as unknown as Knex, tenant, invoiceId))
        ) {
          return;
        }
      }

      const client = await db
        .table("clients")
        .where({
          client_id: invoice.client_id,
          tenant,
        })
        .first();

      if (!client) {
        throw new Error(
          `Client ${invoice.client_id} not found in tenant ${tenant}`,
        );
      }

      // Removed direct use of TaxService here.
      // Removed subtotal and totalTax accumulation logic.

      console.log("Starting invoice recalculation:", {
        invoiceId,
        client: {
          id: client.client_id,
          name: client.client_name,
          isTaxExempt: client.is_tax_exempt,
          // region_code is still on client table for default fallback, but not primary source for service tax
        },
      });

      // Draft reconciliation: converge any pending/edited/cancelled mid-period
      // true-up onto this editable draft, then re-derive automatic discounts
      // from the reconciled rows through the shared evaluator, before tax.
      await releaseOrphanedContractAdjustments({ trx, tenant });
      await reconcileContractChangeAdjustmentsForInvoice({
        trx,
        tenant,
        invoiceId,
        billingLockHeld: hasRealSqlTrx,
      });
      await reconcileAutomaticInvoiceAdjustments({ trx, tenant, invoiceId });
      // Step 1: Recalculate and distribute tax across all items using the service function
      console.log(
        `[recalculateInvoice] Calling calculateAndDistributeTax for invoice ${invoiceId}`,
      );
      const taxService = new TaxService(); // Instantiate TaxService here
      await calculateAndDistributeTax(
        trx,
        invoiceId,
        client,
        taxService,
        tenant,
      ); // Pass client object and taxService instance
      // Deferred to whichever transaction owns `trx`.
      await calculateTaxAfterCommit(trx, tenant, invoiceId);
      console.log(
        `[recalculateInvoice] Finished calculateAndDistributeTax for invoice ${invoiceId}`,
      );

      // Canonical detail periods remain untouched. Reconcile the principal
      // already posted at generation, rather than posting the full total again.
      const finalItems = await tenantDb(trx, tenant)
        .table("invoice_charges")
        .where({ invoice_id: invoiceId })
        .select("net_amount", "tax_amount");
      const subtotal = finalItems.reduce(
        (sum: number, item: { net_amount: unknown }) => sum + Number(item.net_amount ?? 0),
        0,
      );
      const tax = finalItems.reduce(
        (sum: number, item: { tax_amount: unknown }) => sum + Number(item.tax_amount ?? 0),
        0,
      );
      await tenantDb(trx, tenant)
        .table("invoices")
        .where({ invoice_id: invoiceId })
        .update({
          subtotal: Math.round(subtotal),
          tax: Math.round(tax),
          total_amount: Math.round(subtotal + tax),
        });

      await reconcileInvoiceAdjustmentTransaction(trx, tenant, invoice, Math.round(subtotal + tax));

      // Refresh draft marketplace licence evidence snapshot while this invoice
      // remains an editable draft (zero queries/locks on CE or unbound invoices;
      // finalized/protected snapshots are never mutated).
      await captureDraftInvoiceMarketplaceEvidenceSnapshotBridge(trx, tenant, {
        invoiceId,
        invoice: {
          ...invoice,
          subtotal: Math.round(subtotal),
          tax: Math.round(tax),
          total_amount: Math.round(subtotal + tax),
        },
      });
    };

    if (existingTransaction) {
      await recalculate(existingTransaction);
    } else {
      await withTransaction(this.knex, recalculate);
    }

    // Removed console log referencing deleted variables subtotal/totalTax

    // Event emission removed - moved back to invoiceModification.ts
  }
}
