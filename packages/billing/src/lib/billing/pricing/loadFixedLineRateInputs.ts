/**
 * Row-loading companion to `resolveFixedLineRate` (plan §0.1).
 *
 * The resolver is pure over already-loaded rows so tests and callers can supply
 * fixtures. Production callers — the rate-review preview/apply and the rollout
 * preview — need a real loader; this is the one, batched by contract line so a
 * tenant-wide review is a bounded set of queries rather than N per line.
 */

import type { Knex } from "knex";
import { onlyPublishedPriceBookRows } from "../../catalog/priceBooks";
import { priceBookCreatedCatalogItemIds } from "../../catalog/publishedPriceBookRows";
import { DEFAULT_BILLING_CURRENCY } from "../../catalog/tenantDefaultCurrency";
import { tenantDb } from "@alga-psa/db";
import { toCalendarDateString } from "@alga-psa/core";
import { loadLineCycleOverrides } from "@alga-psa/shared/billingClients/billingProfileCadence";
import type {
  ContractLineRateRow,
  PlanServiceRateRow,
  PricingScheduleRateRow,
  ResolveFixedLineRateInput,
  ServicePriceRateRow,
  UnitPricingRevisionRateRow,
} from "./resolveFixedLineRate";

export interface ClientAssignmentRateContext {
  clientContractId?: string;
  clientId: string;
  isActive: boolean;
  startDate: string | null;
  endDate: string | null;
  billingCycle: string;
  billingCycleAnchors: { dayOfMonth: number | null; monthOfYear: number | null; dayOfWeek: number | null; referenceDate: string | null };
}

export interface FixedLineRateInputBundle {
  contractLineId: string;
  contractLineName: string | null;
  contractId: string | null;
  contractName: string | null;
  contractOwnerClientId: string | null;
  clientId: string | null;
  currency: string;
  billingFrequency: string;
  billingTiming: string;
  contractLineType: string;
  assignmentStartDate: string | null;
  assignmentEndDate: string | null;
  /** Contract end date, independent of any one client assignment. */
  contractEndDate: string | null;
  /** Every client assignment on the contract, so previews can price each one. */
  assignments: ClientAssignmentRateContext[];
  assignmentExists: boolean;
  assignmentIsActive: boolean;
  cadenceOwner: string;
  clientBillingCycle: string;
  clientBillingCycleAnchors: { dayOfMonth: number | null; monthOfYear: number | null; dayOfWeek: number | null; referenceDate: string | null };
  contractIsActive: boolean;
  /** Contract status alone, without the selected assignment's state. */
  contractRecordActive: boolean;
  contractHasEnded: boolean;
  lineIsActive: boolean;
  lineStartDate: string | null;
  lineEndDate: string | null;
  lineEnableProration: boolean;
  line: ContractLineRateRow;
  planServices: PlanServiceRateRow[];
  schedules: PricingScheduleRateRow[];
  revisions: UnitPricingRevisionRateRow[];
  catalogPrices: ServicePriceRateRow[];
  /** Distinct services referenced by the line's members. */
  serviceIds: string[];
  tenantDefaultCurrency: string;
}

export interface LoadFixedLineRateInputsOptions {
  /** Restrict lines to those whose `rate_provenance` is this value. */
  provenance?: "custom" | "inherited" | "unreviewed";
}

function calendarDate(value: unknown): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? ""));
  return match ? match[1] : null;
}

function todayCalendarDate(reference: Date = new Date()): string {
  return reference.toISOString().slice(0, 10);
}

/**
 * Load every resolver input for the given contract lines.
 *
 * Lines that do not exist (or are templates) are omitted. Callers that need
 * only the resolver input can pass `bundle` straight through as `resolver`.
 */
export async function loadFixedLineRateInputs(
  trx: Knex | Knex.Transaction,
  tenant: string,
  contractLineIds: string[],
  options: LoadFixedLineRateInputsOptions = {},
): Promise<Map<string, FixedLineRateInputBundle>> {
  const result = new Map<string, FixedLineRateInputBundle>();
  const uniqueIds = [...new Set(contractLineIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return result;
  }

  const db = tenantDb(trx, tenant);

  const lineRows = await db
    .table<ContractLineRateRow & { contract_id: string | null; is_active: boolean | null; contract_line_name: string | null }>(
      "contract_lines",
    )
    .whereIn("contract_line_id", uniqueIds)
    // Live lines are attached to a contract; template lines are not billed and
    // have no contract currency to compare against.
    .whereNotNull("contract_id")
    .modify((query) => {
      if (options.provenance) {
        query.where("rate_provenance", options.provenance);
      }
    })
    .select("contract_line_id", "contract_line_name", "custom_rate", "rate_provenance", "contract_id", "is_active", "billing_frequency", "billing_timing", "contract_line_type", "cadence_owner", "start_date", "end_date", "enable_proration");

  if (lineRows.length === 0) {
    return result;
  }

  const contractIds = [
    ...new Set(
      (lineRows as Array<{ contract_id: string | null }>)
        .map((row) => row.contract_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const contractRows =
    contractIds.length > 0
      ? await db
          .table("contracts")
          .whereIn("contract_id", contractIds)
          .select(
            "contract_id",
            "contract_name",
            "owner_client_id",
            "currency_code",
            "is_active",
            "status",
            "end_date",
          )
      : [];
  const contractById = new Map(
    (contractRows as any[]).map((row) => [String(row.contract_id), row]),
  );

  const assignmentRows =
    contractIds.length > 0
      ? await db
          .table("client_contracts")
          .whereIn("contract_id", contractIds)
          .select("client_contract_id", "contract_id", "client_id", "is_active", "start_date", "end_date")
      : [];
  const assignmentByContract = new Map<string, any>();
  for (const row of assignmentRows as any[]) {
    // Prefer an active assignment. Inactive historical assignments must not
    // supply the client, currency, or cadence for a currently-unassigned line.
    if (!assignmentByContract.has(String(row.contract_id)) || (row.is_active === true && assignmentByContract.get(String(row.contract_id))?.is_active !== true)) {
      assignmentByContract.set(String(row.contract_id), row);
    }
  }

  const clientIdsForCadence = [...new Set((assignmentRows as any[]).map((row) => row.client_id).filter(Boolean).map(String))];
  const cadenceClients = clientIdsForCadence.length > 0
    ? await db.table("clients").whereIn("client_id", clientIdsForCadence).select("client_id", "billing_cycle")
    : [];
  const clientBillingCycleById = new Map((cadenceClients as any[]).map((row) => [String(row.client_id), String(row.billing_cycle ?? "monthly")]));
  // A billing profile with its own cycle moves the lines it invoices onto it.
  const cycleOverrides = clientIdsForCadence.length > 0
    ? await loadLineCycleOverrides(trx, tenant, { clientIds: clientIdsForCadence, contractLineIds: uniqueIds })
    : new Map<string, string>();
  const billingSettings = clientIdsForCadence.length > 0
    ? await db.table("client_billing_settings").whereIn("client_id", clientIdsForCadence).select("client_id", "billing_cycle_anchor_day_of_month", "billing_cycle_anchor_month_of_year", "billing_cycle_anchor_day_of_week", "billing_cycle_anchor_reference_date")
    : [];
  const billingSettingsByClient = new Map((billingSettings as any[]).map((row) => [String(row.client_id), row]));

  const planServiceQuery = db.table<any>("contract_line_services as cls");
  db.tenantJoin(
    planServiceQuery,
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
    planServiceQuery,
    "contract_line_service_fixed_config as clsfc",
    "clsfc.config_id",
    "clsc.config_id",
    { type: "left" },
  );
  db.tenantJoin(planServiceQuery, "service_catalog as sc", "sc.service_id", "cls.service_id");
  db.tenantJoin(planServiceQuery, "contract_line_service_hourly_configs as hcfg", "hcfg.config_id", "clsc.config_id", { type: "left" });
  db.tenantJoin(planServiceQuery, "contract_line_service_usage_config as ucfg", "ucfg.config_id", "clsc.config_id", { type: "left" });

  const planServiceRows = await planServiceQuery
    .whereIn("cls.contract_line_id", uniqueIds)
    .select(
      "cls.contract_line_id as source_contract_line_id",
      "sc.service_id",
      "sc.item_kind",
      "sc.default_rate",
      "cls.quantity as service_quantity",
      "cls.custom_rate as service_line_custom_rate",
      "clsc.quantity as configuration_quantity",
      "clsc.custom_rate as configuration_custom_rate",
      "clsc.config_id",
      "clsc.configuration_type",
      "clsfc.base_rate as service_base_rate",
      "clsfc.base_rate_basis as base_rate_basis",
      "clsfc.rate_provenance as base_rate_provenance",
      "clsfc.pricing_basis as pricing_basis",
      trx.raw("case when hcfg.hourly_rate = 0 and not hcfg.hourly_rate_explicit_zero then null else hcfg.hourly_rate end as hourly_rate"),
      "ucfg.enable_tiered_pricing as usage_tiered",
    );

  const configIds = [...new Set((planServiceRows as any[]).map((row) => String(row.config_id)))];
  const userTypeRateRows = configIds.length > 0
    ? await db.table("user_type_rates").where({ tenant }).whereIn("config_id", configIds).orderBy("user_type").select("config_id", "user_type", "rate")
    : [];
  const userTypeRateCounts = new Map<string, number>();
  const userTypeRates = new Map<string, Array<{ userType: string; rateCents: number }>>();
  for (const row of userTypeRateRows as Array<{ config_id: string }>) {
    const key = String(row.config_id);
    userTypeRateCounts.set(key, (userTypeRateCounts.get(key) ?? 0) + 1);
    const record = row as { config_id: string; user_type: string; rate: number | string };
    const values = userTypeRates.get(key) ?? [];
    values.push({ userType: String(record.user_type), rateCents: Number(record.rate) });
    userTypeRates.set(key, values);
  }
  const usageTierRows = configIds.length > 0
    ? await db.table("contract_line_service_rate_tiers").where({ tenant }).whereIn("config_id", configIds).orderBy("min_quantity", "asc").select("config_id", "min_quantity", "max_quantity", "rate")
    : [];
  const usageTierCounts = new Map<string, number>();
  const usageTiers = new Map<string, Array<{ minQuantity: number; maxQuantity: number | null; rateCents: number }>>();
  for (const row of usageTierRows as Array<{ config_id: string }>) {
    const key = String(row.config_id);
    usageTierCounts.set(key, (usageTierCounts.get(key) ?? 0) + 1);
    const tier = row as { config_id: string; min_quantity: number | string; max_quantity: number | string | null; rate: number | string };
    const values = usageTiers.get(key) ?? [];
    values.push({ minQuantity: Number(tier.min_quantity), maxQuantity: tier.max_quantity == null ? null : Number(tier.max_quantity), rateCents: Number(tier.rate) });
    usageTiers.set(key, values);
  }

  const priceBookCreatedIds = await priceBookCreatedCatalogItemIds(
    trx,
    tenant,
    [...new Set((planServiceRows as any[]).map((row) => String(row.service_id)))],
  );
  const planServicesByLine = new Map<string, PlanServiceRateRow[]>();
  const serviceIdsByLine = new Map<string, Set<string>>();
  for (const row of planServiceRows as any[]) {
    row.legacy_catalog_rate_eligible = !priceBookCreatedIds.has(String(row.service_id));
    row.user_type_rate_count = userTypeRateCounts.get(String(row.config_id)) ?? 0;
    row.user_type_rates = userTypeRates.get(String(row.config_id)) ?? [];
    row.usage_tier_count = usageTierCounts.get(String(row.config_id)) ?? 0;
    row.usage_tiers = usageTiers.get(String(row.config_id)) ?? [];
    const lineId = String(row.source_contract_line_id);
    const list = planServicesByLine.get(lineId) ?? [];
    list.push(row);
    planServicesByLine.set(lineId, list);
    const ids = serviceIdsByLine.get(lineId) ?? new Set<string>();
    ids.add(String(row.service_id));
    serviceIdsByLine.set(lineId, ids);
  }

  const scheduleRows =
    contractIds.length > 0
      ? await db
          .table("contract_pricing_schedules")
          .whereIn("contract_id", contractIds)
          .select(
            "schedule_id",
            "contract_id",
            "contract_line_id",
            "effective_date",
            "end_date",
            "custom_rate",
          )
      : [];
  const schedulesByContract = new Map<string, PricingScheduleRateRow[]>();
  for (const row of scheduleRows as any[]) {
    const key = String(row.contract_id);
    const list = schedulesByContract.get(key) ?? [];
    // pg DATE values are local-midnight Dates; preserve their stored day
    // before the shared selector interprets them as instants.
    list.push({
      ...row,
      effective_date: toCalendarDateString(row.effective_date)!,
      end_date: toCalendarDateString(row.end_date),
    });
    schedulesByContract.set(key, list);
  }

  const templateRevisionRows = await db
    .table("contract_line_unit_pricing_revisions")
    .whereIn("contract_line_id", uniqueIds)
    .select(
      "revision_id",
      "contract_line_id",
      "service_id",
      "config_id",
      "effective_period_start",
      "quantity",
      "unit_rate_cents",
      "price_policy",
      "version",
      "created_at",
    );
  const assignmentRevisionRows =
    typeof trx.schema?.hasTable === "function" &&
    (await trx.schema.hasTable("contract_assignment_unit_pricing_revisions"))
      ? await db
          .table("contract_assignment_unit_pricing_revisions")
          .whereIn("contract_line_id", uniqueIds)
          .select(
            "revision_id",
            "client_contract_id",
            "contract_line_id",
            "service_id",
            "config_id",
            "effective_period_start",
            "quantity",
            "unit_rate_cents",
            "price_policy",
            "version",
            "created_at",
          )
      : [];
  const revisionRows = [
    ...(templateRevisionRows as any[]).map((row) => ({ ...row, client_contract_id: null })),
    ...(assignmentRevisionRows as any[]),
  ];
  const revisionsByLine = new Map<string, UnitPricingRevisionRateRow[]>();
  for (const row of revisionRows as any[]) {
    const key = String(row.contract_line_id);
    const list = revisionsByLine.get(key) ?? [];
    list.push(row);
    revisionsByLine.set(key, list);
  }

  const allServiceIds = [
    ...new Set(
      [...serviceIdsByLine.values()].flatMap((set) => [...set]),
    ),
  ];
  const priceRows =
    allServiceIds.length > 0
      ? await onlyPublishedPriceBookRows(db.table("service_prices"), "service_prices")
          .whereIn("service_id", allServiceIds)
          .select("price_id", "service_id", "currency_code", "rate", "effective_date", "created_at", "display_order", "is_retired")
      : [];

  const tenantSettings = await db
    .table("default_billing_settings")
    .select("default_currency_code")
    .first();
  const tenantDefaultCurrency =
    (tenantSettings?.default_currency_code as string | undefined)?.trim() || DEFAULT_BILLING_CURRENCY;

  const today = todayCalendarDate();

  for (const line of lineRows as any[]) {
    const lineId = String(line.contract_line_id);
    const contract = contractById.get(String(line.contract_id)) ?? null;
    const assignment = assignmentByContract.get(String(line.contract_id)) ?? null;

    const contractRecordActive =
      contract?.is_active !== false &&
      String(contract?.status ?? "active").toLowerCase() !== "inactive";
    const contractIsActive = contractRecordActive && assignment?.is_active !== false;
    const contractEnd = calendarDate(contract?.end_date ?? null);
    const assignmentEnd = calendarDate(assignment?.end_date ?? null);
    const endDates = [contractEnd, assignmentEnd].filter((value): value is string => value !== null);
    const effectiveEnd = endDates.sort()[0] ?? null;
    const contractHasEnded = effectiveEnd !== null && effectiveEnd < today;

    const serviceIds = [...(serviceIdsByLine.get(lineId) ?? new Set<string>())];
    const currency =
      (contract?.currency_code as string | undefined)?.trim() || tenantDefaultCurrency;
    const anchorsFor = (clientId: string | null | undefined) => {
      const settings = billingSettingsByClient.get(String(clientId ?? ''));
      return {
        dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? null,
        monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? null,
        dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? null,
        referenceDate: settings?.billing_cycle_anchor_reference_date ? calendarDate(settings.billing_cycle_anchor_reference_date) : null,
      };
    };
    const assignments: ClientAssignmentRateContext[] = (assignmentRows as any[])
      .filter((row) => String(row.contract_id) === String(line.contract_id))
      .map((row) => ({
        clientContractId: row.client_contract_id ? String(row.client_contract_id) : undefined,
        clientId: String(row.client_id),
        isActive: row.is_active !== false,
        startDate: calendarDate(row.start_date),
        endDate: calendarDate(row.end_date),
        billingCycle: cycleOverrides.get(lineId) ?? clientBillingCycleById.get(String(row.client_id)) ?? 'monthly',
        billingCycleAnchors: anchorsFor(row.client_id),
      }));

    result.set(lineId, {
      contractLineId: lineId,
      contractLineName: line.contract_line_name ?? null,
      contractId: line.contract_id ? String(line.contract_id) : null,
      contractName: contract?.contract_name ?? null,
      contractOwnerClientId: contract?.owner_client_id ? String(contract.owner_client_id) : null,
      clientId: assignment?.client_id ? String(assignment.client_id) : null,
      currency,
      billingFrequency: String(line.billing_frequency ?? 'monthly'),
      billingTiming: String(line.billing_timing ?? 'arrears'),
      contractLineType: String(line.contract_line_type ?? 'Fixed'),
      assignmentStartDate: calendarDate(assignment?.start_date ?? null),
      assignmentEndDate: effectiveEnd,
      contractEndDate: contractEnd,
      assignments,
      assignmentExists: assignment !== null,
      assignmentIsActive: assignment?.is_active !== false,
      cadenceOwner: String(line.cadence_owner ?? 'client'),
      clientBillingCycle: cycleOverrides.get(lineId)
        ?? clientBillingCycleById.get(String(assignment?.client_id ?? '')) ?? 'monthly',
      clientBillingCycleAnchors: anchorsFor(assignment?.client_id),
      contractIsActive,
      contractRecordActive,
      contractHasEnded,
      lineIsActive: line.is_active !== false,
      lineStartDate: calendarDate(line.start_date),
      lineEndDate: calendarDate(line.end_date),
      lineEnableProration: line.enable_proration === true,
      line: {
        contract_line_id: lineId,
        custom_rate: line.custom_rate ?? null,
        rate_provenance: line.rate_provenance ?? null,
      },
      planServices: planServicesByLine.get(lineId) ?? [],
      schedules: schedulesByContract.get(String(line.contract_id)) ?? [],
      revisions: revisionsByLine.get(lineId) ?? [],
      catalogPrices: priceRows as ServicePriceRateRow[],
      serviceIds,
      tenantDefaultCurrency,
    });
  }

  return result;
}

export function toResolverInput(
  bundle: FixedLineRateInputBundle,
  period: { start: string; end: string },
  clientContractId?: string | null,
): ResolveFixedLineRateInput {
  return {
    line: bundle.line,
    planServices: bundle.planServices,
    schedules: bundle.schedules,
    revisions: bundle.revisions,
    catalogPrices: bundle.catalogPrices,
    period,
    currency: bundle.currency,
    tenantDefaultCurrency: bundle.tenantDefaultCurrency,
    ...(clientContractId !== undefined ? { clientContractId } : {}),
  };
}
