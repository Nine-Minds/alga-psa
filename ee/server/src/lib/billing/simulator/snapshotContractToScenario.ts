import { fixedLineRepairDeferral, inEffectBefore, repairBoundaries, repairDayBefore } from "@alga-psa/shared/billingClients/repairCutover";
import { getEffectiveTenantDefaultCurrency } from "@alga-psa/billing/lib/catalog/tenantDefaultCurrency";
import { priceBookCreatedCatalogItemIds, publishedServicePriceRows } from "@alga-psa/billing/lib/catalog/publishedPriceBookRows";
import { isUsagePoolOnly, readStoredHourlyRate, selectHourlyMemberIds, selectMeteredMemberIds, selectUsageConfigurations } from "@alga-psa/shared/billingClients/contractLineServiceConfigPolicy";
/**
 * Loads a live contract's full billing configuration into an in-memory
 * ContractScenario the simulator workspace can mutate freely. Strictly
 * read-only: only SELECTs, no writes of any kind.
 */

import { unsupportedServiceConfigurationMessage } from "@alga-psa/billing/lib/billing/chargeResolution";
import type { Knex } from "knex";
import { v4 as uuidv4 } from "uuid";
import { resolveUnitOfMeasure } from "@alga-psa/core/unitOfMeasure";
import { Temporal } from "@js-temporal/polyfill";
import type {
  ContractScenario,
  BillingCycleType,
  ISO8601String,
  ScenarioClientBinding,
  ScenarioDiscount,
  ScenarioAssumption,
  ScenarioLine,
  ScenarioLineService,
  ScenarioPricingSchedule,
  ScenarioBillingSchedule,
  ScenarioServiceConfig,
  ScenarioPool,
  ScenarioPoolRef,
  ScenarioPrepaidBlockConfig,
} from "@alga-psa/types";
import { loadScenarioUnitPricing } from "./loadScenarioUnitPricing";
import { loadScenarioPrepaidBlockCatalog } from "./loadScenarioPrepaidBlockCatalog";
import { toCalendarDateString, toISODate, toPlainDate } from "@alga-psa/core";
import { tenantDb } from "@alga-psa/db";
import { resolveCadenceOwner } from "@alga-psa/shared/billingClients/recurringTiming";
import { resolveEffectiveBillingTiming } from "@alga-psa/shared/billingClients/contractLineTimingRule";
import { loadClientInvoiceSchedule, loadLineInvoiceSchedules } from "./clientInvoiceSchedule";
import { simulationRefusal } from "./simulationRefusal";
import { normalizeAnchorSettingsForCycle } from "@alga-psa/shared/billingClients/billingCycleAnchors";
import {
  ClientContractServiceConfigurationService,
  type ClientContractServiceConfigDetails,
} from "@alga-psa/billing/services/clientContractServiceConfigurationService";
import { templateMemberRateCents } from "@alga-psa/shared/billingClients/templateAmounts";
import {
  normalizeProvenance,
  type RateProvenance,
} from "@alga-psa/shared/billingClients/resolveFixedLineRate";
import { loadContractBillingTrace } from "@alga-psa/shared/billingClients/contractBillingTrace";
import { resolveAfterHoursTerms } from "@alga-psa/billing/lib/billing/compute/computeTimeBasedCharges";
import { hourlyMinutesOrNull } from "@alga-psa/billing/lib/billing/compute/hourlyTerms";
import { storedDiscountValueToPolicyValue } from "@alga-psa/billing/lib/billing/compute/contractInvoiceAdjustments";
import {
  resolveRecurringDiscountScope,
} from "@alga-psa/shared/billingClients/contractMonthlyValue";
import { assumptionKey } from "./syntheticActivity";

import { scenarioCatalogQuery } from "./effectiveScenarioCatalogPrices";

const DEFAULT_HORIZON_PERIOD_COUNT = 6;

export interface SnapshotContractToScenarioParams {
  contractId: string;
  clientContractId: string | null;
  clientId?: string | null;
  forceProfile?: boolean;
}

interface ContractRow {
  contract_id: string;
  contract_name: string;
  owner_client_id: string | null;
  billing_frequency: string;
  currency_code: string | null;
  is_system_managed_default: boolean | null;
}

interface ContractLineRow {
  enable_after_hours_rate: boolean | null;
  after_hours_multiplier: number | string | null;
  /** Saved contract lines only; template lines have no dates. */
  start_date?: string | Date | null;
  end_date?: string | Date | null;
  contract_line_id: string;
  is_active: boolean;
  contract_line_name: string;
  contract_line_type: string;
  billing_frequency: string | null;
  billing_timing: "arrears" | "advance" | null;
  cadence_owner: string | null;
  custom_rate: number | string | null;
  enable_proration: boolean | null;
  location_id: string | null;
  enable_overtime: boolean | null;
  overtime_threshold: number | string | null;
  overtime_rate: number | string | null;
  /** The line's own hourly terms; null = the per-service copy applies. */
  minimum_billable_time: number | string | null;
  round_up_to_nearest: number | string | null;
}

interface CatalogRateRow {
  service_id: string;
  service_name: string;
  default_rate: number | string | null;
  tax_rate_id: string | null;
  currency_rate: number | string | null;
  price_retired?: boolean;
  item_kind: string | null;
  is_license: boolean | null;
  unit_code: string | null;
  unit_of_measure: string | null;
}

interface ContractLineServiceRow {
  contract_line_id: string;
  service_id: string;
  quantity: number | string | null;
  custom_rate: number | string | null;
}

interface TemplateServiceConfigRow {
  usage_pool_only?: boolean;
  bucket_membership_only?: boolean;
  config_id: string;
  template_line_id: string;
  service_id: string;
  configuration_type: "Fixed" | "Hourly" | "Usage" | "Bucket";
  quantity: number | string | null;
  custom_rate: number | string | null;
}

interface TemplateFixedConfigRow {
  config_id: string;
  base_rate: number | string | null;
  pricing_basis: string | null;
}

interface TemplateHourlyConfigRow {
  enable_after_hours_rate: boolean | null;
  after_hours_multiplier: number | string | null;
  config_id: string;
  hourly_rate: number | string | null;
  hourly_rate_explicit_zero: boolean;
  minimum_billable_time: number | string | null;
  round_up_to_nearest: number | string | null;
}

interface TemplateUsageConfigRow {
  config_id: string;
  unit_of_measure: string | null;
  enable_tiered_pricing: boolean | null;
  minimum_usage: number | string | null;
  base_rate: number | string | null;
}

interface TemplateBucketConfigRow {
  config_id: string;
  total_minutes: number | string | null;
  billing_period: string | null;
  overage_rate: number | string | null;
  allow_rollover: boolean | null;
}

/** A live or template pool row (weighted-burn model). */
interface PoolRow {
  bucket_id: string;
  template_line_id?: string | null;
  contract_line_id?: string | null;
  bucket_name: string | null;
  total_minutes: number | string | null;
  overage_rate: number | string | null;
  allow_rollover: boolean | null;
  billing_period: string | null;
  after_hours_multiplier: number | string | null;
  business_hours_schedule_id: string | null;
  covers_all_services: boolean | null;
}

function toCents(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : null;
}

/**
 * The line's own minimum/rounding, carried onto the scenario line unchanged so
 * the simulator bills them under the engine's precedence (line wins, an
 * explicit 0 included; per-service only when the line carries none). Never
 * coerced to 0: that would silence the per-service copy.
 */
function lineHourlyTerms(
  lineRow: Pick<ContractLineRow, "minimum_billable_time" | "round_up_to_nearest">,
): Pick<ScenarioLine, "minimum_billable_time" | "round_up_to_nearest"> {
  return {
    minimum_billable_time: hourlyMinutesOrNull(lineRow.minimum_billable_time),
    round_up_to_nearest: hourlyMinutesOrNull(lineRow.round_up_to_nearest),
  };
}

interface PrepaidBlockRow {
  contract_line_id?: string | null;
  template_line_id?: string | null;
  block_minutes: number | string;
  block_price: number | string | null;
  block_price_provenance?: string | null;
  sold_as_service_id: string | null;
  expiry_months: number | string | null;
  trigger_on_exhaustion: boolean | null;
  trigger_threshold_percent: number | string | null;
  trigger_on_expiry: boolean | null;
  trigger_on_renewal: boolean | null;
  replenishment_tier: string | null;
  issue_mode?: string | null;
  rollover_periods?: number | string | null;
}

/**
 * Prepaid Block overlay (contract_line_prepaid_blocks / template twin) as a
 * scenario config. The line itself stays a plain Hourly line, so snapshotting
 * never hits the unsupported-contract_line_type error.
 */
function toScenarioPrepaidBlock(row: PrepaidBlockRow | undefined): ScenarioPrepaidBlockConfig | null {
  if (!row) return null;
  const blockPrice = toCents(row.block_price);
  return {
    block_minutes: Number(row.block_minutes),
    // Null follows the catalog; the catalog terms are attached once the lines exist.
    block_price: blockPrice,
    block_price_provenance: normalizeProvenance(
      row.block_price_provenance as RateProvenance | null | undefined,
      blockPrice,
    ),
    sold_as_service_id: row.sold_as_service_id ?? null,
    expiry_months: row.expiry_months != null ? Number(row.expiry_months) : null,
    trigger_on_exhaustion: Boolean(row.trigger_on_exhaustion),
    trigger_threshold_percent:
      row.trigger_threshold_percent != null ? Number(row.trigger_threshold_percent) : null,
    trigger_on_expiry: Boolean(row.trigger_on_expiry),
    trigger_on_renewal: Boolean(row.trigger_on_renewal),
    replenishment_tier: row.replenishment_tier === "auto_issue" ? "auto_issue" : "draft",
    issue_mode: row.issue_mode === "cadence" ? "cadence" : "consumption",
    rollover_periods: row.rollover_periods != null ? Number(row.rollover_periods) : 0,
  };
}

function toMidnightIso(value: unknown): ISO8601String {
  return `${toISODate(toPlainDate(value as string | Date))}T00:00:00Z`;
}

export async function snapshotContractToScenario(
  knex: Knex,
  tenant: string,
  params: SnapshotContractToScenarioParams,
): Promise<ContractScenario> {
  if (!tenant) {
    throw new Error(
      "Tenant context is required to snapshot a contract scenario",
    );
  }
  if (!params?.contractId) {
    throw new Error("contractId is required to snapshot a contract scenario");
  }

  const db = tenantDb(knex, tenant);

  let contract = (await db
    .table("contracts")
    .where({ contract_id: params.contractId })
    .first(
      "contract_id",
      "contract_name",
      "owner_client_id",
      "billing_frequency",
      "currency_code",
      "is_system_managed_default",
    )) as ContractRow | undefined;

  let isTemplate = false;
  if (!contract) {
    const template = await db
      .table("contract_templates")
      .where({ template_id: params.contractId })
      .first(
        "template_id",
        "template_name",
        "default_billing_frequency",
        "currency_code",
      );
    if (template) {
      isTemplate = true;
      contract = {
        contract_id: template.template_id,
        contract_name: template.template_name,
        owner_client_id: null,
        billing_frequency: template.default_billing_frequency || "monthly",
        currency_code: template.currency_code,
        is_system_managed_default: false,
      };
    }
  }

  if (!contract) {
    throw simulationRefusal(
      "CONTRACT_SIMULATION_CONTRACT_NOT_FOUND",
      "This contract is not available. It may have been deleted; reload the page.",
    );
  }

  const currencyCode = contract.currency_code || await getEffectiveTenantDefaultCurrency(knex, tenant);

  let lineRows: ContractLineRow[];
  if (isTemplate) {
    const query = db.table("contract_template_lines as lines");
    db.tenantJoin(
      query,
      "contract_template_line_fixed_config as fixed",
      "fixed.template_line_id",
      "lines.template_line_id",
      { type: "left" },
    );
    const rows = await query
      .where({ "lines.template_id": params.contractId })
      .orderBy("lines.display_order", "asc")
      .orderBy("lines.template_line_name", "asc")
      .select(
        "lines.template_line_id",
        "lines.template_line_name",
        "lines.line_type",
        "lines.billing_frequency",
        "lines.billing_timing",
        "lines.cadence_owner",
        "lines.custom_rate",
        "fixed.base_rate",
        "fixed.enable_proration",
        "lines.enable_overtime",
        "lines.overtime_threshold",
        "lines.overtime_rate",
        "lines.enable_after_hours_rate",
        "lines.after_hours_multiplier",
        "lines.minimum_billable_time",
        "lines.round_up_to_nearest",
      );
    lineRows = rows.map((row) => ({
      contract_line_id: row.template_line_id,
      is_active: true,
      contract_line_name: row.template_line_name,
      contract_line_type: row.line_type || "Fixed",
      billing_frequency: row.billing_frequency,
      billing_timing: resolveEffectiveBillingTiming(row.line_type, row.billing_timing),
      cadence_owner: row.cadence_owner,
      custom_rate: row.custom_rate ?? row.base_rate,
      enable_proration: row.enable_proration,
      location_id: null,
      enable_overtime: row.enable_overtime,
      overtime_threshold: row.overtime_threshold,
      overtime_rate: row.overtime_rate,
      enable_after_hours_rate: row.enable_after_hours_rate,
      after_hours_multiplier: row.after_hours_multiplier,
      minimum_billable_time: row.minimum_billable_time ?? null,
      round_up_to_nearest: row.round_up_to_nearest ?? null,
    }));
  } else {
    lineRows = (await db
      .table("contract_lines")
      .where({ contract_id: params.contractId })
      .orderBy("display_order", "asc")
      .orderBy("contract_line_name", "asc")
      .select(
        "contract_line_id",
        "is_active",
        "contract_line_name",
        "contract_line_type",
        "billing_frequency",
        "billing_timing",
        "cadence_owner",
        "custom_rate",
        "enable_proration",
        "location_id",
        "enable_overtime",
        "overtime_threshold",
        "overtime_rate",
        "enable_after_hours_rate",
        "after_hours_multiplier",
        "minimum_billable_time",
        "round_up_to_nearest",
        "start_date",
        "end_date",
      )) as ContractLineRow[];
  }

  const configsByLine = new Map<string, ClientContractServiceConfigDetails[]>();
  if (!isTemplate) {
    const configService = new ClientContractServiceConfigurationService(
      knex,
      tenant,
    );
    for (const lineRow of lineRows) {
      configsByLine.set(
        lineRow.contract_line_id,
        await configService.getConfigurationsForClientContractLine(
          lineRow.contract_line_id,
        ),
      );
    }
  }

  const contractLineServiceRows =
    lineRows.length > 0
      ? ((await db
          .table(
            isTemplate
              ? "contract_template_line_services"
              : "contract_line_services",
          )
          .whereIn(
            isTemplate ? "template_line_id" : "contract_line_id",
            lineRows.map((line) => line.contract_line_id),
          )
          .select(
            isTemplate
              ? "template_line_id as contract_line_id"
              : "contract_line_id",
            "service_id",
            "quantity",
            "custom_rate",
          )) as ContractLineServiceRow[])
      : [];
  const contractLineServiceByKey = new Map(
    contractLineServiceRows.map((row) => [
      `${row.contract_line_id}:${row.service_id}`,
      row,
    ]),
  );

  // Weighted-burn pool preservation: load the line's pools (with members) so
  // the scenario snapshot carries scope, membership, multipliers, schedule,
  // and after-hours settings instead of dropping them. Live contracts read
  // contract_line_buckets; template contracts read the template pool tables.
  const poolRows = lineRows.length > 0
    ? ((await db
        .table(isTemplate ? "contract_template_line_buckets" : "contract_line_buckets")
        .whereIn(
          isTemplate ? "template_line_id" : "contract_line_id",
          lineRows.map((line) => line.contract_line_id),
        )
        .select("*")) as PoolRow[])
    : [];
  const poolLineById = new Map<string, string>();
  const poolRowsByLine = new Map<string, PoolRow[]>();
  for (const row of poolRows) {
    const lineId = String(row.template_line_id ?? row.contract_line_id ?? "");
    poolLineById.set(row.bucket_id, lineId);
    const existing = poolRowsByLine.get(lineId) ?? [];
    existing.push(row);
    poolRowsByLine.set(lineId, existing);
  }
  const poolMemberRows = poolRows.length > 0
    ? ((await db
        .table(isTemplate ? "contract_template_line_bucket_services" : "contract_line_bucket_services")
        .whereIn(
          "bucket_id",
          poolRows.map((row) => row.bucket_id),
        )
        .select(
          "bucket_id",
          "service_id",
          "burn_multiplier",
          isTemplate ? "template_line_id as contract_line_id" : "contract_line_id",
        )) as Array<{ bucket_id: string; service_id: string; burn_multiplier: number | string | null; contract_line_id: string | null }>)
    : [];
  const poolMembersByBucket = new Map<string, Array<{ service_id: string; burn_multiplier: number }>>();
  for (const member of poolMemberRows) {
    if (!isTemplate && member.contract_line_id !== poolLineById.get(member.bucket_id)) continue;
    const existing = poolMembersByBucket.get(member.bucket_id) ?? [];
    existing.push({
      service_id: member.service_id,
      burn_multiplier: Number(member.burn_multiplier) || 1,
    });
    poolMembersByBucket.set(member.bucket_id, existing);
  }
  const prepaidBlockRows = lineRows.length > 0
    ? ((await db
        .table(isTemplate ? "contract_template_line_prepaid_blocks" : "contract_line_prepaid_blocks")
        .whereIn(
          isTemplate ? "template_line_id" : "contract_line_id",
          lineRows.map((line) => line.contract_line_id),
        )
        .select("*")) as PrepaidBlockRow[])
    : [];
  const prepaidBlockByLine = new Map<string, PrepaidBlockRow>(
    prepaidBlockRows.map((row) => [String(row.template_line_id ?? row.contract_line_id ?? ""), row]),
  );
  const templatePoolRowsByLine = isTemplate ? poolRowsByLine : new Map<string, PoolRow[]>();

  const templateConfigs = isTemplate
    ? ((await db
        .table("contract_template_line_service_configuration")
        .whereIn(
          "template_line_id",
          lineRows.map((line) => line.contract_line_id),
        )
        .select(
          "config_id",
          "template_line_id",
          "service_id",
          "configuration_type",
          "usage_pool_only",
          "bucket_membership_only",
          "quantity",
          "custom_rate",
        )) as TemplateServiceConfigRow[])
    : [];
  const templateConfigIds = templateConfigs.map((config) => config.config_id);
  const [templateFixedConfigs, templateHourlyConfigs, templateUsageConfigs, templateBucketConfigs] =
    templateConfigIds.length > 0
      ? await Promise.all([
          db
            .table("contract_template_line_service_fixed_config")
            .whereIn("config_id", templateConfigIds)
            .select("config_id", "base_rate", "pricing_basis") as Promise<TemplateFixedConfigRow[]>,
          db
            .table("contract_template_line_service_hourly_config")
            .whereIn("config_id", templateConfigIds)
            .select(
              "config_id",
              "hourly_rate",
              "hourly_rate_explicit_zero",
              "enable_after_hours_rate",
              "after_hours_multiplier",
              "minimum_billable_time",
              "round_up_to_nearest",
            ) as Promise<TemplateHourlyConfigRow[]>,
          db
            .table("contract_template_line_service_usage_config")
            .whereIn("config_id", templateConfigIds)
            .select(
              "config_id",
              "unit_of_measure",
              "enable_tiered_pricing",
              "minimum_usage",
              "base_rate",
            ) as Promise<TemplateUsageConfigRow[]>,
          db
            .table("contract_template_line_service_bucket_config")
            .whereIn("config_id", templateConfigIds)
            .select(
              "config_id",
              "total_minutes",
              "billing_period",
              "overage_rate",
              "allow_rollover",
            ) as Promise<TemplateBucketConfigRow[]>,
        ])
      : [[], [], [], []];

  // Catalog names/rates for every referenced service, with the contract
  // currency's service_prices row preferred over the currency-untagged legacy
  // service_catalog.default_rate — the same resolution production time-based
  // and usage rate lookups use.
  const catalogByServiceId = new Map<string, CatalogRateRow>();
  const today = Temporal.Now.plainDateISO("UTC");
  const catalogQuery = scenarioCatalogQuery(db, currencyCode, toISODate(today));
  const catalogRows = (await catalogQuery.select(
    "sc.service_id",
    "sc.service_name",
    "sc.default_rate",
    "sc.tax_rate_id",
    "esp.rate as currency_rate",
    "esp.is_retired as price_retired",
    "sc.item_kind",
    "sc.is_license",
    "sc.unit_code",
    "sc.unit_of_measure",
  )) as CatalogRateRow[];
  for (const row of catalogRows) {
    catalogByServiceId.set(row.service_id, row);
  }

  const meteredLineIds = new Set(lineRows.filter((line) => ["Hourly", "Usage"].includes(line.contract_line_type))
    .map((line) => line.contract_line_id));
  const meteredMemberIds = [...new Set([
    ...contractLineServiceRows.filter((row) => meteredLineIds.has(row.contract_line_id)).map((row) => row.service_id),
    ...Array.from(configsByLine.values()).flat()
      .filter(({ baseConfig }) => ["Hourly", "Usage"].includes(baseConfig.configuration_type))
      .map(({ serviceId }) => serviceId),
  ])];
  const meteredPrices = isTemplate || meteredMemberIds.length === 0 ? [] : await publishedServicePriceRows(knex, tenant)
    .where("currency_code", currencyCode)
    .whereIn("service_id", meteredMemberIds)
    .orderBy("effective_date", "desc")
    .select("service_id", "rate", "effective_date", "is_retired");
  const historyByService = new Map<string, NonNullable<ScenarioLineService["hourly_catalog_prices"]>>();
  for (const price of meteredPrices) {
    const effectiveDate = toCalendarDateString(price.effective_date);
    if (effectiveDate == null) continue;
    const history = historyByService.get(price.service_id) ?? [];
    history.push({
      effective_date: effectiveDate,
      rate: price.is_retired ? null : toCents(price.rate),
    });
    historyByService.set(price.service_id, history);
  }

  const lines: ScenarioLine[] = await Promise.all(
    lineRows.map(async (lineRow) =>
      isTemplate
        ? buildTemplateScenarioLine(
            lineRow,
            contract,
            templateConfigs.filter(
              (config) => config.template_line_id === lineRow.contract_line_id,
            ),
            catalogByServiceId,
            contractLineServiceByKey,
            new Map(templateFixedConfigs.map((row) => [row.config_id, row])),
            new Map(templateHourlyConfigs.map((row) => [row.config_id, row])),
            new Map(templateUsageConfigs.map((row) => [row.config_id, row])),
            new Map(templateBucketConfigs.map((row) => [row.config_id, row])),
            templatePoolRowsByLine.get(lineRow.contract_line_id) ?? [],
            db,
            tenant,
            poolMembersByBucket,
            toScenarioPrepaidBlock(prepaidBlockByLine.get(lineRow.contract_line_id)),
          )
        : buildScenarioLineWithRepairViews(
            lineRow,
            contract,
            configsByLine.get(lineRow.contract_line_id) ?? [],
            catalogByServiceId,
            contractLineServiceByKey,
            db,
            tenant,
            poolRowsByLine,
            poolMembersByBucket,
            toScenarioPrepaidBlock(prepaidBlockByLine.get(lineRow.contract_line_id)),
          ),
    ),
  );
  if (!isTemplate) {
    for (const line of lines) {
      const viewServices = (line.repair_views ?? []).flatMap((entry) => entry.view.services);
      for (const service of new Set([...line.services, ...viewServices])) {
        const history = historyByService.get(service.service_id) ?? [];
        if (service.configuration.configuration_type === "Hourly") {
          service.hourly_catalog_prices = history;
        } else if (service.configuration.configuration_type === "Usage") {
          service.usage_catalog_prices = history;
        }
      }
    }
  }


  const pricingSchedules = await loadPricingSchedules(
    db,
    params.contractId,
    isTemplate,
  );
  // The assignment this scenario is priced for. Everything that hangs off an
  // assignment (dates, schedules, billing identity, discounts, unit pricing)
  // reads this one id, whether or not the link that opened the simulator had it.
  const clientContractId =
    params.clientContractId ||
    (isTemplate ? null : await findAssignmentId(db, params, contract));

  // Recurring discounts hang off a client-contract assignment. A template has no
  // assignment and no discount rows of its own.
  const boundClientId =
    params.clientId ?? (params.forceProfile ? null : contract.owner_client_id);
  const discounts = isTemplate
    ? []
    : await loadScenarioDiscounts(db, params.contractId, clientContractId, {
        // A client without an assignment must not inherit another client's.
        excludeAssigned: !clientContractId && Boolean(boundClientId),
      });

  const { clientBinding, contractStartDate, contractEndDate, invoiceSchedule, lineSchedules, billingIdentitySource } =
    await resolveClientBinding(
      knex,
      db,
      tenant,
      { ...params, clientContractId },
      contract,
      currencyCode,
    );

  for (const line of lines) {
    const lineSchedule = line.origin_contract_line_id && lineSchedules?.get(line.origin_contract_line_id);
    if (lineSchedule) line.billing_schedule = lineSchedule;
  }

  if (!isTemplate) {
    await Promise.all([
      loadScenarioUnitPricing(knex, tenant, {
        lines,
        clientContractId,
        contractStartDate,
      }),
      snapshotUsagePricing(knex, tenant, lines),
    ]);
  }
  await loadScenarioPrepaidBlockCatalog(knex, tenant, lines);

  // Line dates bound coverage inside a real assignment only.
  if (clientContractId) {
    const rowsById = new Map(lineRows.map((row) => [row.contract_line_id, row]));
    for (const line of lines) {
      const row = rowsById.get(line.key);
      if (row?.start_date) line.start_date = toMidnightIso(toCalendarDateString(row.start_date));
      if (row?.end_date) line.end_date = toMidnightIso(toCalendarDateString(row.end_date));
    }
  }

  const assumptions: Record<string, ScenarioAssumption> = {};
  for (const line of lines) {
    for (const service of line.services) {
      const configType = service.configuration.configuration_type;
      if (
        configType === "Hourly" ||
        configType === "Usage" ||
        configType === "Bucket"
      ) {
        assumptions[assumptionKey(line.key, service.service_id)] = { flat: 0 };
      }
    }
  }

  return {
    scenario_id: uuidv4(),
    name: `${contract.contract_name} scenario`,
    contract_id: contract.contract_id,
    is_system_managed_default: Boolean(contract.is_system_managed_default),
    client_binding: clientBinding,
    // Display only: names the profile and terms the live binding resolves to.
    // Pricing below does not read it.
    billing_identity: billingIdentitySource
      ? await loadContractBillingTrace(knex, tenant, {
          contractId: params.contractId,
          clientContractId: billingIdentitySource.clientContractId,
        })
      : null,
    invoice_schedule: invoiceSchedule,
    billing_frequency: contract.billing_frequency,
    contract_start_date: contractStartDate,
    contract_end_date: contractEndDate,
    currency_code: currencyCode,
    available_services: catalogRows.map((catalog) => ({
      service_id: catalog.service_id,
      service_name: catalog.service_name,
      currency_rate: catalog.price_retired ? null : toCents(catalog.currency_rate),
      legacy_default_rate: toCents(catalog.default_rate),
      tax_rate_id: catalog.tax_rate_id ?? null,
      item_kind: catalog.item_kind ?? null,
      is_license: Boolean(catalog.is_license),
      unit_code: catalog.unit_code ?? null,
      unit_of_measure: catalog.unit_of_measure ?? null,
    })),
    lines,
    pricing_schedules: pricingSchedules,
    discounts,
    // Production invoice generation intentionally does not consume the
    // legacy client adjustments table. Draft scenarios can add explicit
    // adjustments in memory without changing that production behavior.
    adjustments: [],
    assumptions,
    horizon: {
      start_date: `${toISODate(today)}T00:00:00Z`,
      period_count: DEFAULT_HORIZON_PERIOD_COUNT,
    },
  };
}

async function snapshotUsagePricing(knex: Knex, tenant: string, lines: ScenarioLine[]): Promise<void> {
  const configs = new Map(lines.flatMap((line) => line.services).flatMap((service) =>
    service.configuration.configuration_type === "Usage" && service.configuration_id
      ? [[service.configuration_id, service.configuration] as const]
      : [],
  ));
  if (configs.size === 0) return;
  const rows = await tenantDb(knex, tenant).table("usage_measurement_revisions")
    .whereIn("config_id", [...configs.keys()]).whereNotNull("pricing")
    .orderBy("effective_period_start", "desc").select("config_id", "effective_period_start", "pricing");
  for (const row of rows) {
    const config = configs.get(row.config_id);
    const effective_date = toCalendarDateString(row.effective_period_start);
    if (!config || !effective_date) continue;
    const { baseConfig, typeConfig, rateTiers } = row.pricing;
    const customRate = baseConfig?.custom_rate;
    const terms = typeConfig ?? {};
    (config.pricing_revisions ??= []).push({
      effective_date,
      ...(customRate !== undefined ? { custom_rate: customRate === null ? null : Number(customRate) } : {}),
      terms: {
        ...(terms.unit_of_measure != null ? { unit_of_measure: terms.unit_of_measure } : {}),
        ...(terms.minimum_usage !== undefined ? { minimum_usage: terms.minimum_usage === null ? null : Number(terms.minimum_usage) } : {}),
        ...(terms.enable_tiered_pricing !== undefined ? { enable_tiered_pricing: Boolean(terms.enable_tiered_pricing) } : {}),
        ...(terms.base_rate !== undefined ? { base_rate: toCents(terms.base_rate) } : {}),
        ...(rateTiers ? { tiers: rateTiers.map((tier: { min_quantity: number; max_quantity: number | null; rate: number }) => ({
          min_quantity: Number(tier.min_quantity),
          max_quantity: tier.max_quantity == null ? null : Number(tier.max_quantity),
          rate: Number(tier.rate),
        })) } : {}),
      },
    });
  }
}

/**
 * A repaired configuration bills only from its start day. The line as billing
 * saw it before each start day is built from the configurations in effect then,
 * by the same builder, so an earlier period simulates exactly as it billed.
 */
async function buildScenarioLineWithRepairViews(
  lineRow: ContractLineRow,
  contract: ContractRow,
  configs: ClientContractServiceConfigDetails[],
  ...rest: [
    catalogByServiceId: Map<string, CatalogRateRow>,
    contractLineServiceByKey: Map<string, ContractLineServiceRow>,
    db: ReturnType<typeof tenantDb>,
    tenant: string,
    poolRowsByLine: Map<string, PoolRow[]>,
    poolMembersByBucket: Map<string, Array<{ service_id: string; burn_multiplier: number }>>,
    prepaidBlock: ScenarioPrepaidBlockConfig | null,
  ]
): Promise<ScenarioLine> {
  const line = await buildScenarioLine(lineRow, contract, configs, ...rest);
  const anchored = configs.map((config) => ({
    config,
    repair_effective_from: config.baseConfig.repair_effective_from ?? null,
  }));
  const boundaries = repairBoundaries(anchored);
  if (boundaries.length === 0) return line;

  const mainByConfiguration = new Map(
    line.services.flatMap((service) => service.configuration_id ? [[service.configuration_id, service] as const] : []),
  );
  const repair_views: NonNullable<ScenarioLine["repair_views"]> = [];
  for (const before of boundaries) {
    const earlier = await buildScenarioLine(
      lineRow,
      contract,
      inEffectBefore(anchored, before).map(({ config }) => config),
      ...rest,
    );
    // Nothing billable in the earlier view, only because repaired rows start
    // later: the same decision the billing engine makes (`fixedLineRepairDeferral`).
    const catalogByServiceId = rest[0];
    const earlierHasMembers = earlier.services.some((service) => service.item_kind !== "product");
    const repairDeferredFrom = earlierHasMembers
      ? null
      : fixedLineRepairDeferral(
          anchored.filter(({ config }) => catalogByServiceId.get(config.serviceId)?.item_kind !== "product"),
          repairDayBefore(before),
        );
    repair_views.push({
      before,
      view: {
        ...(repairDeferredFrom ? { repair_deferred_from: repairDeferredFrom } : {}),
        // Unchanged configurations are the same objects as on the line, so
        // every later decoration of the line reaches the views too.
        services: earlier.services.map((service) =>
          (service.configuration_id && mainByConfiguration.get(service.configuration_id)) || service,
        ),
        ...(earlier.pools ? { pools: earlier.pools } : {}),
      },
    });
  }
  return { ...line, repair_views };
}

async function buildScenarioLine(
  lineRow: ContractLineRow,
  contract: ContractRow,
  configs: ClientContractServiceConfigDetails[],
  catalogByServiceId: Map<string, CatalogRateRow>,
  contractLineServiceByKey: Map<string, ContractLineServiceRow>,
  db: ReturnType<typeof tenantDb>,
  tenant: string,
  poolRowsByLine: Map<string, PoolRow[]>,
  poolMembersByBucket: Map<string, Array<{ service_id: string; burn_multiplier: number }>>,
  prepaidBlock: ScenarioPrepaidBlockConfig | null,
): Promise<ScenarioLine> {
  const contractLineType = lineRow.contract_line_type;
  if (
    contractLineType !== "Fixed" &&
    contractLineType !== "Hourly" &&
    contractLineType !== "Usage" &&
    contractLineType !== "Bucket"
  ) {
    throw simulationRefusal(
      "CONTRACT_SIMULATION_UNSUPPORTED_LINE_TYPE",
      `Contract line "${lineRow.contract_line_name}" has the line type "${contractLineType}", which the simulator can't price. ` +
        "Change the line to Fixed, Hourly, Usage or Bucket, then simulate again.",
      { lineName: lineRow.contract_line_name, lineType: String(contractLineType) },
    );
  }

  const members = [...contractLineServiceByKey.values()]
    .filter((row) => row.contract_line_id === lineRow.contract_line_id);
  const memberIds = new Set(members.map((member) => member.service_id));
  const hourlyIds = new Set(contractLineType === "Hourly"
    ? selectHourlyMemberIds([...memberIds], configs)
    : []);
  const selectedUsage = selectUsageConfigurations(configs);
  const usageConfigs = configs.filter((config) =>
    config.baseConfig.configuration_type !== "Usage" || selectedUsage.get(config.serviceId) === config,
  );
  const usageIds = contractLineType === "Usage" && !contract.is_system_managed_default
    ? selectMeteredMemberIds("Usage", [...memberIds], usageConfigs)
    : [];
  const configuredHourlyIds = new Set<string>();
  const effectiveConfigs = usageConfigs.filter(({ serviceId, baseConfig }) => {
    if (baseConfig.configuration_type === "Usage") {
      return !contract.is_system_managed_default && memberIds.has(serviceId);
    }
    if (baseConfig.configuration_type === "Hourly") {
      if (configuredHourlyIds.has(serviceId)) return false;
      configuredHourlyIds.add(serviceId);
    }
    return true;
  });

  const services: ScenarioLineService[] = await Promise.all(
    effectiveConfigs.map(async (configDetails) => {
      const catalog = catalogByServiceId.get(configDetails.serviceId);
      if (!catalog) {
        throw simulationRefusal(
          "CONTRACT_SIMULATION_SERVICE_NOT_IN_CATALOG",
          `Contract line "${lineRow.contract_line_name}" uses a service that is no longer in the service catalog (${configDetails.serviceId}). ` +
            "Remove it from the line or restore the service, then simulate again.",
          { lineName: lineRow.contract_line_name, serviceId: configDetails.serviceId },
        );
      }

      const serviceRow = contractLineServiceByKey.get(
        `${lineRow.contract_line_id}:${configDetails.serviceId}`,
      );
      const configurationQuantity =
        configDetails.baseConfig.quantity != null
          ? Number(configDetails.baseConfig.quantity)
          : null;
      const serviceQuantity =
        serviceRow?.quantity != null ? Number(serviceRow.quantity) : null;
      const storedCustomRate = configDetails.baseConfig.custom_rate;
      // Usage compute rounds the applied override up to a minor unit.
      const configurationCustomRate = configDetails.baseConfig.configuration_type === "Usage"
        ? storedCustomRate != null ? Number(storedCustomRate) : null
        : toCents(storedCustomRate);
      const serviceCustomRate = toCents(serviceRow?.custom_rate ?? null);

      return {
        configuration_id: configDetails.baseConfig.config_id,
        ...(isUsagePoolOnly(configDetails.baseConfig) ? { usage_membership_fallback: true } : {}),
        ...(configDetails.baseConfig.bucket_membership_only ? { bucket_membership_only: true } : {}),
        service_id: configDetails.serviceId,
        service_name: catalog.service_name,
        quantity: Math.max(
          1,
          Math.round(configurationQuantity ?? serviceQuantity ?? 1),
        ),
        custom_rate: configDetails.baseConfig.configuration_type === "Hourly"
          ? readStoredHourlyRate(configurationCustomRate)
          : configDetails.baseConfig.configuration_type === "Usage"
            ? configurationCustomRate
            : configurationCustomRate ?? serviceCustomRate,
        default_rate: catalog.price_retired ? null : toCents(catalog.currency_rate),
        legacy_default_rate: toCents(catalog.default_rate),
        service_quantity: serviceQuantity,
        service_custom_rate: serviceCustomRate,
        configuration_quantity: configurationQuantity,
        configuration_custom_rate: configurationCustomRate,
        tax_rate_id: catalog.tax_rate_id ?? null,
        item_kind: catalog.item_kind ?? null,
        is_license: Boolean(catalog.is_license),
        unit_code: catalog.unit_code ?? null,
        unit_of_measure: catalog.unit_of_measure ?? null,
        configuration: await buildScenarioServiceConfig(configDetails, {
          db,
          tenant,
          contractLineId: lineRow.contract_line_id,
          useLineOwnedBucketPools: contractLineType === "Bucket",
          contractLineName: lineRow.contract_line_name,
          lineAfterHours: lineRow,
          serviceName: catalog.service_name,
          poolRowsByLine,
          poolMembersByBucket,
        }),
      };
    }),
  );

  if (contractLineType === "Bucket") {
    const configuredMembers = new Set(configs.map(({ serviceId }) => serviceId));
    for (const member of members) {
      if (configuredMembers.has(member.service_id)) continue;
      const catalog = catalogByServiceId.get(member.service_id);
      if (!catalog) continue;
      services.push({
        service_id: member.service_id,
        service_name: catalog.service_name,
        quantity: Number(member.quantity ?? 1),
        custom_rate: toCents(member.custom_rate),
        default_rate: catalog.price_retired ? null : toCents(catalog.currency_rate),
        tax_rate_id: catalog.tax_rate_id,
        item_kind: catalog.item_kind,
        is_license: Boolean(catalog.is_license),
        bucket_membership_only: true,
        configuration: bucketMembershipConfig(),
      });
    }
  }

  const linePools = poolRowsByLine.get(lineRow.contract_line_id) ?? [];
  const pools = toScenarioPools(linePools, poolMembersByBucket);
  const configuredIds = new Set(configs.map(({ serviceId }) => serviceId));
  // A standalone pool needs its members in the snapshot even when a different
  // service's Usage configuration has closed the ordinary membership fallback.
  const poolUsageIds = contractLineType === "Usage" && !contract.is_system_managed_default
    ? pools.flatMap((pool) => pool.members.map((member) => member.service_id))
      .filter((id) => memberIds.has(id) && !configuredIds.has(id))
    : [];
  const fallbackServiceIds = contractLineType === "Usage"
    ? [...new Set([...usageIds, ...poolUsageIds])].filter((id) => !selectedUsage.has(id))
    : [...hourlyIds].filter((id) => !configuredHourlyIds.has(id));
  for (const serviceId of fallbackServiceIds) {
    const catalog = catalogByServiceId.get(serviceId);
    if (!catalog) continue;
    services.push({
      service_id: serviceId,
      service_name: catalog.service_name,
      quantity: 1,
      custom_rate: null,
      default_rate: catalog.price_retired ? null : toCents(catalog.currency_rate),
      tax_rate_id: catalog.tax_rate_id ?? null,
      item_kind: catalog.item_kind ?? null,
      is_license: Boolean(catalog.is_license),
      ...(contractLineType === "Usage"
        ? { usage_membership_fallback: true }
        : { hourly_membership_fallback: true }),
      configuration: contractLineType === "Usage" ? {
        configuration_type: "Usage",
        unit_of_measure: catalog.unit_of_measure || resolveUnitOfMeasure({ fallback: "C62" }).label,
        enable_tiered_pricing: false,
        minimum_usage: null,
        base_rate: null,
        tiers: [],
        ...resolveScenarioPoolRef(
          linePools,
          poolMembersByBucket,
          serviceId,
          configuredIds.has(serviceId),
        ),
      } : {
        configuration_type: "Hourly",
        hourly_rate: null,
        minimum_billable_time: 0,
        round_up_to_nearest: 0,
        user_type_rates: [],
      },
    });
  }

  return {
    key: lineRow.contract_line_id,
    origin_contract_line_id: lineRow.contract_line_id,
    // Nullable column; billing requires true.
    is_active: Boolean(lineRow.is_active),
    contract_line_name: lineRow.contract_line_name,
    contract_line_type: contractLineType,
    billing_frequency: lineRow.billing_frequency || contract.billing_frequency,
    billing_timing: resolveEffectiveBillingTiming(lineRow.contract_line_type, lineRow.billing_timing),
    cadence_owner: resolveCadenceOwner(
      (lineRow.cadence_owner as "client" | "contract" | null) ?? null,
    ),
    custom_rate: toCents(lineRow.custom_rate),
    enable_proration: Boolean(lineRow.enable_proration),
    location_id: lineRow.location_id ?? null,
    enable_overtime: Boolean(lineRow.enable_overtime),
    overtime_threshold:
      lineRow.overtime_threshold != null
        ? Number(lineRow.overtime_threshold)
        : null,
    overtime_rate: toCents(lineRow.overtime_rate),
    ...lineHourlyTerms(lineRow),
    ...(prepaidBlock ? { prepaid_block: prepaidBlock } : {}),
    services,
    ...(contractLineType === "Bucket" ? { pools } : withPools(pools, services)),
  };
}

function buildTemplateScenarioLine(
  lineRow: ContractLineRow,
  contract: ContractRow,
  configs: TemplateServiceConfigRow[],
  catalogByServiceId: Map<string, CatalogRateRow>,
  serviceByKey: Map<string, ContractLineServiceRow>,
  fixedByConfigId: Map<string, TemplateFixedConfigRow>,
  hourlyByConfigId: Map<string, TemplateHourlyConfigRow>,
  usageByConfigId: Map<string, TemplateUsageConfigRow>,
  bucketByConfigId: Map<string, TemplateBucketConfigRow>,
  templatePoolRows: PoolRow[],
  db: ReturnType<typeof tenantDb>,
  tenant: string,
  poolMembersByBucket: Map<string, Array<{ service_id: string; burn_multiplier: number }>>,
  prepaidBlock: ScenarioPrepaidBlockConfig | null,
): ScenarioLine {
  const lineType = lineRow.contract_line_type;
  if (lineType !== "Fixed" && lineType !== "Hourly" && lineType !== "Usage" && lineType !== "Bucket") {
    throw simulationRefusal(
      "CONTRACT_SIMULATION_UNSUPPORTED_LINE_TYPE",
      `Contract line "${lineRow.contract_line_name}" has the line type "${lineType}", which the simulator can't price. ` +
        "Change the line to Fixed, Hourly, Usage or Bucket, then simulate again.",
      { lineName: lineRow.contract_line_name, lineType: String(lineType) },
    );
  }

  const memberships = Array.from(serviceByKey.values()).filter(
    (service) => service.contract_line_id === lineRow.contract_line_id,
  );
  const services = memberships.flatMap((membership): ScenarioLineService[] => {
    const catalog = catalogByServiceId.get(membership.service_id);
    if (!catalog) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_SERVICE_NOT_IN_CATALOG",
        `Contract line "${lineRow.contract_line_name}" uses a service that is no longer in the service catalog (${membership.service_id}). ` +
          "Remove it from the line or restore the service, then simulate again.",
        { lineName: lineRow.contract_line_name, serviceId: membership.service_id },
      );
    }

    const config =
      configs.find((candidate) => candidate.service_id === membership.service_id) ??
      null;
    const configurationType = config ? config.configuration_type : lineType;
    const poolOnlyUsage = config && isUsagePoolOnly(config);
    const bucketMembershipOnly = config?.bucket_membership_only || (!config && lineType === "Bucket");
    const configurationId =
      config?.config_id ??
      `template-${lineRow.contract_line_id}-${membership.service_id}-${configurationType}`;
    const serviceQuantity =
      membership.quantity != null ? Number(membership.quantity) : null;
    const configurationQuantity =
      config?.quantity != null ? Number(config.quantity) : null;
    const serviceCustomRate = toCents(membership.custom_rate);
    const configurationCustomRate = toCents(config?.custom_rate);
    const customRate = configurationType === "Hourly"
      ? readStoredHourlyRate(configurationCustomRate) ?? readStoredHourlyRate(serviceCustomRate)
      : configurationCustomRate ?? serviceCustomRate;

    let configuration: ScenarioServiceConfig;
    if (configurationType === "Hourly") {
      const hourly = config ? hourlyByConfigId.get(config.config_id) : undefined;
      const afterHours = resolveAfterHoursTerms(hourly, lineRow);
      configuration = {
        configuration_type: "Hourly",
        hourly_rate: readStoredHourlyRate(hourly?.hourly_rate, hourly?.hourly_rate_explicit_zero) ?? customRate,
        enable_after_hours_rate: afterHours.enabled,
        hourly_after_hours_multiplier: afterHours.multiplier || null,
        minimum_billable_time:
          Number(hourly?.minimum_billable_time ?? 0) || 0,
        round_up_to_nearest:
          Number(hourly?.round_up_to_nearest ?? 0) || 0,
        user_type_rates: [],
        ...(resolveScenarioPoolRef(
          templatePoolRows,
          poolMembersByBucket,
          membership.service_id,
        ) ?? {}),
      };
    } else if (configurationType === "Usage") {
      const usage = config ? usageByConfigId.get(config.config_id) : undefined;
      configuration = {
        configuration_type: "Usage",
        unit_of_measure: usage?.unit_of_measure || resolveUnitOfMeasure({ fallback: 'C62' }).label,
        enable_tiered_pricing: Boolean(usage?.enable_tiered_pricing),
        minimum_usage:
          usage?.minimum_usage != null ? Number(usage.minimum_usage) : null,
        base_rate: toCents(usage?.base_rate) ?? customRate,
        tiers: [],
        ...(resolveScenarioPoolRef(
          templatePoolRows,
          poolMembersByBucket,
          membership.service_id,
          !poolOnlyUsage,
        ) ?? {}),
      };
    } else if (bucketMembershipOnly) {
      configuration = bucketMembershipConfig();
    } else if (configurationType === "Bucket") {
      const bucket = config ? bucketByConfigId.get(config.config_id) : undefined;
      // A template pool row keyed by the legacy config_id (migrated templates
      // reuse the pool id) carries the full pool config; preserve it.
      const pool =
        templatePoolRows.find((row) => row.bucket_id === config?.config_id) ??
        null;
      const templateMember = pool
        ? (poolMembersByBucket.get(pool.bucket_id)?.find(
            (member) => member.service_id === membership.service_id,
          ) ?? null)
        : null;
      configuration = {
        configuration_type: "Bucket",
        total_minutes: Number(bucket?.total_minutes ?? pool?.total_minutes ?? 0),
        billing_period: bucket?.billing_period || pool?.billing_period || "monthly",
        overage_rate: toCents(bucket?.overage_rate ?? pool?.overage_rate) ?? 0,
        allow_rollover: Boolean(bucket?.allow_rollover ?? pool?.allow_rollover),
        pool_id: pool?.bucket_id ?? null,
        pool_name: pool?.bucket_name ?? null,
        covers_all_services: Boolean(pool?.covers_all_services),
        is_pool_member: templateMember !== null,
        after_hours_multiplier:
          pool?.after_hours_multiplier != null
            ? Number(pool.after_hours_multiplier)
            : null,
        business_hours_schedule_id: pool?.business_hours_schedule_id ?? null,
        burn_multiplier: templateMember
          ? Number(templateMember.burn_multiplier)
          : 1,
      };
    } else if (configurationType === "Fixed") {
      const fixed = config ? fixedByConfigId.get(config.config_id) : undefined;
      // Template rows exist for per-unit services. A stored rate is per unit,
      // in the template's currency; null follows the catalog price.
      const unitRate =
        fixed?.pricing_basis === "unit" ? toCents(fixed.base_rate) : null;
      configuration = {
        configuration_type: "Fixed",
        base_rate: unitRate,
        ...(fixed?.pricing_basis === "unit"
          ? {
              base_rate_basis: unitRate === null ? null : ("per_unit" as const),
              pricing_basis: "unit" as const,
            }
          : {}),
      };
    } else {
      const type = configurationType ?? "(missing)";
      throw simulationRefusal(
        "CONTRACT_SIMULATION_UNSUPPORTED_SERVICE_CONFIGURATION",
        unsupportedServiceConfigurationMessage(lineRow.contract_line_name, catalog.service_name, configurationType),
        { lineName: lineRow.contract_line_name, serviceName: catalog.service_name, configurationType: type },
      );
    }

    const primary: ScenarioLineService = {
      configuration_id: configurationId,
      ...(poolOnlyUsage ? { usage_membership_fallback: true } : {}),
      ...(bucketMembershipOnly ? { bucket_membership_only: true } : {}),
      service_id: membership.service_id,
      service_name: catalog.service_name,
      quantity: Math.max(
        1,
        Math.round(configurationQuantity ?? serviceQuantity ?? 1),
      ),
      custom_rate: customRate,
      default_rate: catalog.price_retired ? null : toCents(catalog.currency_rate),
      legacy_default_rate: toCents(catalog.default_rate),
      service_quantity: serviceQuantity,
      service_custom_rate: serviceCustomRate,
      configuration_quantity: configurationQuantity,
      // Creating a contract from a template writes the resolved usage rate to
      // the configuration, which is the only usage rate billing reads.
      configuration_custom_rate:
        configurationType === "Usage"
          ? templateMemberRateCents(lineType, {
              configuration: config,
              service: membership,
              usage: config ? usageByConfigId.get(config.config_id) : undefined,
            })
          : configurationCustomRate,
      tax_rate_id: catalog.tax_rate_id ?? null,
      item_kind: catalog.item_kind ?? null,
      is_license: Boolean(catalog.is_license),
      unit_code: catalog.unit_code ?? null,
      unit_of_measure: catalog.unit_of_measure ?? null,
      configuration,
    };

    const overlay = config ? bucketByConfigId.get(config.config_id) : undefined;
    if (!overlay || configurationType === "Bucket") return [primary];
    return [
      primary,
      {
        ...primary,
        configuration_id: `${configurationId}:bucket`,
        configuration: {
          configuration_type: "Bucket",
          total_minutes: Number(overlay.total_minutes ?? 0),
          billing_period: overlay.billing_period || "monthly",
          overage_rate: toCents(overlay.overage_rate) ?? 0,
          allow_rollover: Boolean(overlay.allow_rollover),
        },
      },
    ];
  });

  return {
    key: lineRow.contract_line_id,
    origin_contract_line_id: lineRow.contract_line_id,
    is_active: lineRow.is_active,
    contract_line_name: lineRow.contract_line_name,
    contract_line_type: lineType,
    billing_frequency: lineRow.billing_frequency || contract.billing_frequency,
    billing_timing: resolveEffectiveBillingTiming(lineRow.contract_line_type, lineRow.billing_timing),
    cadence_owner: resolveCadenceOwner(
      (lineRow.cadence_owner as "client" | "contract" | null) ?? null,
    ),
    custom_rate: toCents(lineRow.custom_rate),
    enable_proration: Boolean(lineRow.enable_proration),
    location_id: null,
    enable_overtime: Boolean(lineRow.enable_overtime),
    overtime_threshold:
      lineRow.overtime_threshold != null
        ? Number(lineRow.overtime_threshold)
        : null,
    overtime_rate: toCents(lineRow.overtime_rate),
    ...lineHourlyTerms(lineRow),
    ...(prepaidBlock ? { prepaid_block: prepaidBlock } : {}),
    services,
    ...(lineType === "Bucket" && templatePoolRows.length > 0
      ? { pools: toScenarioPools(templatePoolRows, poolMembersByBucket) }
      : withPools(toScenarioPools(templatePoolRows, poolMembersByBucket), services)),
  };
}

async function buildScenarioServiceConfig(
  configDetails: ClientContractServiceConfigDetails,
  poolContext: {
    db: ReturnType<typeof tenantDb>;
    tenant: string;
    contractLineId: string;
    useLineOwnedBucketPools: boolean;
    /** Names the user sees, for refusal messages. */
    contractLineName: string;
    lineAfterHours: Pick<ContractLineRow, "enable_after_hours_rate" | "after_hours_multiplier">;
    serviceName: string;
    poolRowsByLine: Map<string, PoolRow[]>;
    poolMembersByBucket: Map<string, Array<{ service_id: string; burn_multiplier: number }>>;
  },
): Promise<ScenarioServiceConfig> {
  const configurationType = configDetails.baseConfig.configuration_type;

  switch (configurationType) {
    case "Fixed": {
      const fixed = configDetails.typeConfig as {
        base_rate?: number | null;
        base_rate_basis?: "per_unit" | "share" | null;
        pricing_basis?: "unit" | "bundle" | null;
      } | null;
      const fixedBaseRate = toCents(fixed?.base_rate ?? null);
      return {
        configuration_type: "Fixed",
        base_rate: fixedBaseRate,
        base_rate_basis: fixedBaseRate === null ? null : fixed?.base_rate_basis ?? null,
        pricing_basis: fixed?.pricing_basis ?? null,
      };
    }
    case "Hourly": {
      const hourly = configDetails.typeConfig as {
        hourly_rate?: number | null;
        enable_after_hours_rate?: boolean;
        after_hours_multiplier?: number | null;
        minimum_billable_time?: number | null;
        round_up_to_nearest?: number | null;
      } | null;
      const afterHours = resolveAfterHoursTerms(hourly, poolContext.lineAfterHours);
      return {
        configuration_type: "Hourly",
        hourly_rate: toCents(hourly?.hourly_rate ?? null),
        enable_after_hours_rate: afterHours.enabled,
        hourly_after_hours_multiplier: afterHours.multiplier || null,
        minimum_billable_time: Number(hourly?.minimum_billable_time ?? 0) || 0,
        round_up_to_nearest: Number(hourly?.round_up_to_nearest ?? 0) || 0,
        user_type_rates: (configDetails.userTypeRates ?? []).map((rate) => ({
          user_type: rate.user_type,
          rate: Number(rate.rate),
        })),
        // A real v1.5 Hourly line can carry line-owned pools: carry the pool
        // this service draws from (membership, else line catch-all) so the
        // snapshot → restore round-trip keeps scope/members/multipliers/schedule.
        ...(resolveScenarioPoolRef(
          poolContext.poolRowsByLine.get(poolContext.contractLineId) ?? [],
          poolContext.poolMembersByBucket,
          configDetails.serviceId,
        ) ?? {}),
      };
    }
    case "Usage": {
      const usage = configDetails.typeConfig as {
        unit_of_measure?: string;
        enable_tiered_pricing?: boolean;
        minimum_usage?: number | string | null;
        base_rate?: number | null;
      } | null;
      return {
        configuration_type: "Usage",
        unit_of_measure: usage?.unit_of_measure ?? resolveUnitOfMeasure({ fallback: 'C62' }).label,
        enable_tiered_pricing: Boolean(usage?.enable_tiered_pricing),
        minimum_usage:
          usage?.minimum_usage != null ? Number(usage.minimum_usage) : null,
        base_rate: toCents(usage?.base_rate ?? null),
        tiers: (configDetails.rateTiers ?? []).map((tier) => ({
          min_quantity: Number(tier.min_quantity),
          max_quantity:
            tier.max_quantity != null ? Number(tier.max_quantity) : null,
          rate: Number(tier.rate),
        })),
        // Usage lines carry pools the same way Hourly lines do: preserve the
        // pool reference so restore reproduces scope, members, multipliers,
        // schedule, and after-hours settings.
        ...(resolveScenarioPoolRef(
          poolContext.poolRowsByLine.get(poolContext.contractLineId) ?? [],
          poolContext.poolMembersByBucket,
          configDetails.serviceId,
          !isUsagePoolOnly(configDetails.baseConfig),
        ) ?? {}),
      };
    }
    case "Bucket": {
      if (configDetails.baseConfig.bucket_membership_only) return bucketMembershipConfig();
      const poolRows = poolContext.poolRowsByLine.get(poolContext.contractLineId) ?? [];
      const poolRef = resolveScenarioPoolRef(poolRows, poolContext.poolMembersByBucket, configDetails.serviceId);
      // Legacy live Bucket lines price their declared pools, including a
      // catch-all that covers an authored config without an explicit member.
      if (poolContext.useLineOwnedBucketPools) {
        const pool = poolRows.find((row) => row.bucket_id === poolRef?.pool_id);
        if (!pool) return bucketMembershipConfig();
        return {
          configuration_type: "Bucket",
          total_minutes: Number(pool.total_minutes ?? 0),
          billing_period: pool.billing_period ?? "monthly",
          overage_rate: toCents(pool.overage_rate) ?? 0,
          allow_rollover: Boolean(pool.allow_rollover),
          ...poolRef,
        };
      }
      const bucket = configDetails.typeConfig as {
        config_id?: string;
        total_minutes?: number;
        billing_period?: string;
        overage_rate?: number;
        allow_rollover?: boolean;
      } | null;
      if (!bucket) {
        throw simulationRefusal(
          "CONTRACT_SIMULATION_POOL_MISSING",
          `"${poolContext.serviceName}" on contract line "${poolContext.contractLineName}" is set up as a bucket but has no included-hours pool. ` +
            "Add the pool's included hours on the contract line, then simulate again.",
          { serviceName: poolContext.serviceName, lineName: poolContext.contractLineName },
        );
      }
      return {
        configuration_type: "Bucket",
        total_minutes: Number(bucket.total_minutes ?? 0),
        billing_period: bucket.billing_period ?? "monthly",
        overage_rate: toCents(bucket.overage_rate ?? 0) ?? 0,
        allow_rollover: Boolean(bucket.allow_rollover),
        ...(poolRef ?? {}),
      };
    }
    default:
      throw simulationRefusal(
        "CONTRACT_SIMULATION_UNSUPPORTED_SERVICE_CONFIGURATION",
        unsupportedServiceConfigurationMessage(poolContext.contractLineName, poolContext.serviceName, configurationType ?? null),
        {
          serviceName: poolContext.serviceName,
          lineName: poolContext.contractLineName,
          configurationType: String(configurationType ?? "(missing)"),
        },
      );
  }
}

/** A roster-only configuration cannot describe or synthesize a pool. */
function bucketMembershipConfig(): ScenarioServiceConfig {
  return {
    configuration_type: "Bucket",
    total_minutes: 0,
    billing_period: "monthly",
    overage_rate: 0,
    allow_rollover: false,
  };
}

/**
 * `pools` carries the pools no Bucket-config service already describes: a
 * Bucket service IS its pool (removing it removes the pool), so listing the
 * same pool here too would keep it alive after the service is edited away.
 * Absent when empty, so pool-free scenarios are unchanged.
 */
function withPools(
  pools: ScenarioPool[],
  services: ScenarioLineService[],
): { pools?: ScenarioPool[] } {
  const describedByService = new Set(
    services.flatMap((service) =>
      service.configuration.configuration_type === "Bucket" &&
      service.configuration.pool_id
        ? [service.configuration.pool_id]
        : [],
    ),
  );
  const standalone = pools.filter((pool) => !describedByService.has(pool.pool_id));
  return standalone.length > 0 ? { pools: standalone } : {};
}

/** The line's pool rows as scenario pools (allowance + members). */
function toScenarioPools(
  linePools: PoolRow[],
  poolMembersByBucket: Map<string, Array<{ service_id: string; burn_multiplier: number }>>,
): ScenarioPool[] {
  return linePools.map((pool) => ({
    pool_id: pool.bucket_id,
    pool_name: pool.bucket_name,
    covers_all_services: Boolean(pool.covers_all_services),
    total_minutes: Number(pool.total_minutes ?? 0),
    billing_period: pool.billing_period || "monthly",
    overage_rate: toCents(pool.overage_rate) ?? 0,
    allow_rollover: Boolean(pool.allow_rollover),
    after_hours_multiplier:
      pool.after_hours_multiplier != null
        ? Number(pool.after_hours_multiplier)
        : null,
    business_hours_schedule_id: pool.business_hours_schedule_id ?? null,
    members: poolMembersByBucketGet(poolMembersByBucket, pool.bucket_id).map(
      (member) => ({ ...member }),
    ),
  }));
}

function poolMembersByBucketGet(
  map: Map<string, Array<{ service_id: string; burn_multiplier: number }>>,
  bucketId: string,
): Array<{ service_id: string; burn_multiplier: number }> {
  return map.get(bucketId) ?? [];
}

/**
 * Resolve the weighted-burn pool a (line, service) draws from under the scope
 * rule (explicit membership, else the line catch-all) and return the full pool
 * reference the scenario snapshot must carry. `null` means the service draws
 * from no pool — plain hourly/usage billing. Used identically for live
 * contract lines and template lines so Hourly, Usage, and Bucket service
 * configs all preserve scope, membership, multipliers, the schedule reference,
 * and after-hours settings across a snapshot → restore round-trip.
 *
 * `is_pool_member` records whether the service matched via an explicit
 * membership row (multiplier override) rather than catch-all non-member
 * coverage, so restore never invents or drops membership rows — a 1x
 * non-member and a 1x member are distinct states.
 */
function resolveScenarioPoolRef(
  linePools: PoolRow[],
  poolMembersByBucket: Map<string, Array<{ service_id: string; burn_multiplier: number }>>,
  serviceId: string,
  allowCatchAll = true,
): ScenarioPoolRef | null {
  const memberPool =
    linePools.find((pool) =>
      poolMembersByBucketGet(poolMembersByBucket, pool.bucket_id).some(
        (member) => member.service_id === serviceId,
      ),
    ) ?? null;
  const catchAllPool = allowCatchAll ? linePools.find((pool) => pool.covers_all_services) : undefined;
  const pool = memberPool ?? catchAllPool ?? null;
  if (!pool) return null;

  const memberMultiplier =
    poolMembersByBucketGet(poolMembersByBucket, pool.bucket_id).find(
      (member) => member.service_id === serviceId,
    )?.burn_multiplier ?? 1;

  return {
    pool_id: pool.bucket_id,
    pool_name: pool.bucket_name,
    covers_all_services: Boolean(pool.covers_all_services),
    // Discriminate explicit membership from catch-all non-member coverage:
    // derived from which pool matched the scope rule (never from the
    // multiplier, which defaults to 1 for a non-member and is therefore
    // indistinguishable from a 1x membership row).
    is_pool_member: memberPool !== null,
    after_hours_multiplier:
      pool.after_hours_multiplier != null
        ? Number(pool.after_hours_multiplier)
        : null,
    business_hours_schedule_id: pool.business_hours_schedule_id ?? null,
    burn_multiplier: memberMultiplier,
  };
}

export async function loadPricingSchedules(
  db: ReturnType<typeof tenantDb>,
  contractId: string,
  isTemplate = false,
): Promise<ScenarioPricingSchedule[]> {
  const rows = await db
    .table(
      isTemplate
        ? "contract_template_pricing_schedules"
        : "contract_pricing_schedules",
    )
    .where({ [isTemplate ? "template_id" : "contract_id"]: contractId })
    .orderBy("effective_date", "asc")
    // A live schedule carries its line scope; the template table has no
    // contract_line_id column, so a template schedule is whole-contract.
    .select(
      "effective_date",
      "end_date",
      "custom_rate",
      ...(isTemplate ? [] : ["contract_line_id"]),
    );

  return rows.map(
    (row: {
      effective_date: unknown;
      end_date: unknown;
      custom_rate: number | string | null;
      contract_line_id?: string | null;
    }) => ({
      // pg DATE values are local-midnight Dates, not instants. Preserve their
      // calendar day before constructing the simulator's UTC timestamps.
      effective_date: toMidnightIso(toCalendarDateString(row.effective_date as string | Date)),
      end_date: row.end_date ? toMidnightIso(toCalendarDateString(row.end_date as string | Date)) : null,
      custom_rate: toCents(row.custom_rate),
      // Scenario line keys are the contract_line_id for a snapshot, so the
      // stored scope carries over unchanged.
      contract_line_key: row.contract_line_id ?? null,
    }),
  );
}

const DISCOUNT_DEFINITION_COLUMNS: string[] = [
  "d.discount_id",
  "d.discount_name",
  "d.discount_type",
  "d.value",
  "d.start_date",
  "d.end_date",
  "d.scope",
  "d.scope_service_id",
  "d.priority",
];

/** A `discounts` definition row, however it is attached to the contract. */
interface DiscountDefinitionRow {
  discount_id: string;
  discount_name: string;
  discount_type: "percentage" | "fixed";
  value: number | string;
  start_date: ISO8601String;
  end_date: ISO8601String | null;
  /** Null for a legacy unversioned row, which keeps its invoice-wide base. */
  scope: string | null;
  scope_service_id: string | null;
  priority: number | null;
  source_identity?: string;
}

/** Carry policy identity, scope and priority through to shared settlement. */
async function loadScenarioDiscounts(
  db: ReturnType<typeof tenantDb>,
  contractId: string,
  clientContractId: string | null,
  options: { excludeAssigned: boolean },
): Promise<ScenarioDiscount[]> {
  const assignmentQuery = db
    .table("client_contracts")
    .where({ contract_id: contractId });
  if (clientContractId) {
    assignmentQuery.where({ client_contract_id: clientContractId });
  }
  const assignmentIds = options.excludeAssigned
    ? []
    : (
        (await assignmentQuery.select("client_contract_id")) as Array<{
          client_contract_id: string;
        }>
      ).map((row) => row.client_contract_id);

  const query = db.table("discounts as d");
  db.tenantJoin(
    query,
    "contract_line_discounts as cld",
    "cld.discount_id",
    "d.discount_id",
  );
  db.tenantJoin(
    query,
    "contract_lines as cl",
    "cl.contract_line_id",
    "cld.contract_line_id",
  );
  if (assignmentIds.length > 0 || options.excludeAssigned) {
    query.andWhere(function (this: Knex.QueryBuilder) {
      this.whereIn("cld.client_contract_id", assignmentIds).orWhereNull(
        "cld.client_contract_id",
      );
    });
  }
  const rows = (await query
    .where({ "cl.contract_id": contractId, "d.is_active": true })
    .select(...DISCOUNT_DEFINITION_COLUMNS, "cl.contract_line_id")) as Array<
    DiscountDefinitionRow & { contract_line_id: string }
  >;

  let attachedRows: DiscountDefinitionRow[] = [];
  if (assignmentIds.length > 0) {
    const attachedQuery = db.table("contract_discount_assignments as a");
    db.tenantJoin(attachedQuery, "discounts as d", "d.discount_id", "a.discount_id");
    attachedRows = (await attachedQuery
      .whereIn("a.client_contract_id", assignmentIds)
      .where("d.is_active", true)
      .select(...DISCOUNT_DEFINITION_COLUMNS, "a.assignment_id as source_identity")) as DiscountDefinitionRow[];
  }

  const grouped = new Map<string, ScenarioDiscount>();
  const toScenarioDiscount = (
    row: DiscountDefinitionRow,
    contractLineKeys: string[],
  ): ScenarioDiscount => ({
    discount_id: row.discount_id,
    discount_name: row.discount_name,
    discount_type: row.discount_type,
    value: storedDiscountValueToPolicyValue(row.discount_type, row.value),
    start_date: toMidnightIso(row.start_date),
    end_date: row.end_date ? toMidnightIso(row.end_date) : null,
    contract_line_keys: contractLineKeys,
    // Preserve legacy scope: settlement admits it by invoice window and does
    // not narrow its base to individual charge coverage.
    scope: row.scope == null ? null : resolveRecurringDiscountScope(row.scope),
    scope_service_id: row.scope_service_id ?? null,
    priority: row.priority == null ? null : Number(row.priority),
    source_identity: row.source_identity ?? row.discount_id,
  });

  for (const row of rows) {
    const existing = grouped.get(row.discount_id);
    if (existing) {
      if (!existing.contract_line_keys.includes(row.contract_line_id)) {
        existing.contract_line_keys.push(row.contract_line_id);
      }
      continue;
    }
    grouped.set(row.discount_id, toScenarioDiscount(row, [row.contract_line_id]));
  }
  for (const row of attachedRows) {
    const identity = row.source_identity ?? row.discount_id;
    if (grouped.has(identity)) continue;
    grouped.set(identity, toScenarioDiscount(row, []));
  }
  return Array.from(grouped.values());
}

/**
 * The requested (else owning) client's assignment of this contract, for callers
 * that did not name one: active before ended, then the latest start. Null when
 * the scenario is hypothetical or that client has no assignment.
 */
async function findAssignmentId(
  db: ReturnType<typeof tenantDb>,
  params: SnapshotContractToScenarioParams,
  contract: ContractRow,
): Promise<string | null> {
  if (!params.clientId && params.forceProfile) return null;
  const clientId = params.clientId || contract.owner_client_id;
  if (!clientId) return null;
  const assignment = await db
    .table("client_contracts")
    .where({ contract_id: params.contractId, client_id: clientId })
    .orderBy("is_active", "desc", "last")
    .orderBy("start_date", "desc")
    .orderBy("client_contract_id", "asc")
    .first("client_contract_id");
  return assignment?.client_contract_id ?? null;
}

async function resolveClientBinding(
  knex: Knex,
  db: ReturnType<typeof tenantDb>,
  tenant: string,
  params: SnapshotContractToScenarioParams,
  contract: ContractRow,
  currencyCode: string,
): Promise<{
  clientBinding: ScenarioClientBinding;
  contractStartDate: ISO8601String | null;
  contractEndDate: ISO8601String | null;
  invoiceSchedule: ScenarioBillingSchedule;
  /** Which live binding the billing trace describes; null when no live assignment was resolved. */
  billingIdentitySource: { clientContractId?: string } | null;
  lineSchedules?: Map<string, ScenarioBillingSchedule>;
}> {
  if (params.clientContractId) {
    const clientContract = await db
      .table("client_contracts")
      .where({ client_contract_id: params.clientContractId })
      .first(
        "client_contract_id",
        "client_id",
        "contract_id",
        "start_date",
        "end_date",
        "billing_profile_id",
      );
    if (!clientContract) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_CONTRACT_NOT_FOUND",
        "This client contract is not available. It may have been deleted; reload the page.",
      );
    }
    if (clientContract.contract_id !== params.contractId) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_CONTRACT_NOT_FOUND",
        "This client contract does not belong to the contract being simulated. Reload the page.",
      );
    }

    const client = await db
      .table("clients")
      .where({ client_id: clientContract.client_id })
      .first("client_id", "client_name");
    if (!client) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_CLIENT_NOT_AVAILABLE",
        "The client on this contract is not available. It may have been deleted; choose another client.",
      );
    }

    const contractProfileId = clientContract.billing_profile_id ?? null;
    const invoiceSchedule = await loadClientInvoiceSchedule(
      knex, tenant, client.client_id, { contractProfileId },
    );
    return {
      clientBinding: {
        kind: "client",
        client_id: client.client_id,
        client_name: client.client_name,
      },
      contractStartDate: clientContract.start_date
        ? toMidnightIso(clientContract.start_date)
        : null,
      contractEndDate: clientContract.end_date
        ? toMidnightIso(clientContract.end_date)
        : null,
      invoiceSchedule,
      lineSchedules: await loadLineInvoiceSchedules(
        knex, tenant, client.client_id, params.contractId, contractProfileId, invoiceSchedule,
      ),
      billingIdentitySource: { clientContractId: params.clientContractId },
    };
  }

  if (params.clientId) {
    const client = await db
      .table("clients")
      .where({ client_id: params.clientId })
      .first("client_id", "client_name");
    if (!client) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_CLIENT_NOT_AVAILABLE",
        "The selected client is not available. It may have been deleted; choose another client.",
      );
    }
    return {
      clientBinding: {
        kind: "client",
        client_id: client.client_id,
        client_name: client.client_name,
      },
      contractStartDate: null,
      contractEndDate: null,
      invoiceSchedule: await loadClientInvoiceSchedule(
        knex,
        tenant,
        client.client_id,
      ),
      billingIdentitySource: null,
    };
  }

  if (params.forceProfile) {
    return {
      clientBinding: {
        kind: "profile",
        tax_region: null,
        currency_code: currencyCode,
      },
      contractStartDate: null,
      contractEndDate: null,
      invoiceSchedule: buildDefaultInvoiceSchedule(contract.billing_frequency),
      billingIdentitySource: null,
    };
  }

  if (contract.owner_client_id) {
    const client = await db
      .table("clients")
      .where({ client_id: contract.owner_client_id })
      .first("client_id", "client_name");
    if (!client) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_CLIENT_NOT_AVAILABLE",
        "The client that owns this contract is not available. It may have been deleted; choose another client.",
      );
    }

    // No assignment here: findAssignmentId would have supplied one.
    const invoiceSchedule = await loadClientInvoiceSchedule(
      knex, tenant, client.client_id,
    );
    return {
      clientBinding: {
        kind: "client",
        client_id: client.client_id,
        client_name: client.client_name,
      },
      contractStartDate: null,
      contractEndDate: null,
      invoiceSchedule,
      lineSchedules: await loadLineInvoiceSchedules(
        knex, tenant, client.client_id, params.contractId, null, invoiceSchedule,
      ),
      billingIdentitySource: {},
    };
  }

  // Template-style contract with no client attached: simulate against a
  // hypothetical client profile in the contract currency.
  return {
    clientBinding: {
      kind: "profile",
      tax_region: null,
      currency_code: currencyCode,
    },
    contractStartDate: null,
    contractEndDate: null,
    invoiceSchedule: buildDefaultInvoiceSchedule(contract.billing_frequency),
    billingIdentitySource: null,
  };
}

function buildDefaultInvoiceSchedule(
  frequency: string,
): ScenarioBillingSchedule {
  const billingCycle = normalizeScenarioBillingCycle(frequency);
  const anchor = normalizeAnchorSettingsForCycle(billingCycle, {});
  return {
    billing_cycle: billingCycle,
    anchor: {
      day_of_month: anchor.dayOfMonth,
      month_of_year: anchor.monthOfYear,
      day_of_week: anchor.dayOfWeek,
      reference_date: anchor.referenceDate,
    },
  };
}

function normalizeScenarioBillingCycle(frequency: string): BillingCycleType {
  switch (frequency.trim().toLowerCase()) {
    case "weekly":
      return "weekly";
    case "bi-weekly":
    case "biweekly":
      return "bi-weekly";
    case "quarterly":
      return "quarterly";
    case "semi-annually":
    case "semi-annual":
    case "semiannually":
      return "semi-annually";
    case "annually":
    case "annual":
    case "yearly":
      return "annually";
    default:
      return "monthly";
  }
}
