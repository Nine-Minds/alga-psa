import { ceilRational, multiplyRational, rationalInteger, toRational } from "../taxCapMath";
import {
  BusinessHoursScheduleError,
  segmentSpanByBusinessHours,
  type BusinessHoursScheduleInput,
} from "@alga-psa/shared/lib/businessHours/businessHoursSegmentation";
import { ContractConfigurationError, missingHourlyRateMessage } from "../chargeResolution/contractConfigurationError";
import type {
  ChargeExplanation,
  IBillingPeriod,
  IClientContractLine,
  ILateServicePeriodSource,
  ITimeBasedCharge,
  InvoiceTimeEntrySnapshot,
} from "@alga-psa/types";
import type {
  ChargeComputeClient,
  ChargeComputeTaxPorts,
  ChargeComputeTiming,
  ChargeProfileAssignments,
} from "./types";
import { resolveChargeProfileFor } from "../billingProfileResolution";
import { resolveHourlyMinutes } from "./hourlyTerms";
import { blockNoteToPlainText } from "@alga-psa/formatting/blocknoteUtils";
import { formatCurrencyWithSymbol } from "@alga-psa/core/formatters";
import { explicitNonTaxableFields } from "./explicitTaxExemption";

/**
 * Time-entry charge math extracted from BillingEngine.calculateTimeBasedCharges.
 * The engine's load phase supplies approved, positively-billable time entries
 * and hourly service configuration. This module applies duration rounding,
 * rate selection, overtime and after-hours pricing for both live and synthetic
 * entries. The injected tax ports supply tax policies.
 */

export interface TimeEntryComputeRow {
  entry_id: string;
  user_id: string;
  user_type?: string | null;
  start_time: Date;
  end_time: Date;
  service_id: string;
  service_name?: string | null;
  tax_rate_id?: string | null;
  custom_rate?: number | null;
  /** service_prices rate for the contract currency, when present. */
  currency_rate?: number | string | null;
  /** Authoritative billable minutes; the loaders exclude zero-billable rows. */
  billable_duration: number;
  project_phase_id?: string | null;
  project_id?: string | null;
  /**
   * Work-item billing profile — step 4 of the resolution chain. Selected from
   * the ticket / project joins the time-entry loader already performs, which is
   * why time is one of only two charge types that can reach step 4.
   */
  work_item_billing_profile_id?: string | null;
  /**
   * Work-item identity + customer-visible descriptive fields, selected from
   * the same ticket / project-task joins. Feed the immutable invoice
   * snapshot only — they never alter charge math or descriptions. Absent in
   * callers that predate the snapshot (e.g. the simulator's synthetic rows).
   */
  work_item_id?: string | null;
  work_item_type?: string | null;
  ticket_number?: string | null;
  ticket_title?: string | null;
  /** Customer-visible ticket description (tickets.attributes->>'description'). */
  ticket_description?: string | null;
  project_task_name?: string | null;
  /**
   * L6a1/T0-2 seam stand-in: retained source evidence for contributed (shared) work. Present only when a
   * time-entry work contributor serves the tenant; absent for native time.
   */
  work_source_tenant?: string | null;
  work_source_kind?: string | null;
  work_source_id?: string | null;
  work_relationship_id?: string | null;
  /**
   * Set by the loader when the entry is dated inside a service period an issued
   * invoice already closed. Priced under the same contract terms; the charge
   * reports this period instead of the current one.
   */
  late_for_service_period?: ILateServicePeriodSource | null;
}

export interface HourlyServiceConfigEntry {
  config: {
    config_id: string;
    /** The contract's hourly rate for this service, in minor units of the contract currency; null when unset. */
    hourly_rate: number | null;
    /** The service configuration's custom rate (minor units), the contract's fallback rate. */
    custom_rate?: number | null;
    enable_after_hours_rate?: boolean | null;
    after_hours_multiplier?: number | string | null;
    minimum_billable_time: number;
    round_up_to_nearest: number;
  };
  userTypeRates: Map<string, number>;
}

/** The contract line's plan-wide hourly terms (contract_lines). */
export interface HourlyLineTerms {
  minimum_billable_time?: number | null;
  round_up_to_nearest?: number | null;
}

export interface HourlyContractTerms {
  minimumMinutes: number;
  roundUpMinutes: number;
  /** The contract's own rate for the service, when it has one. */
  contractRate: number | undefined;
}

const positiveOrUndefined = (value: unknown): number | undefined => {
  if (value == null) return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
};

/** A zero or unset contract rate leaves pricing to the next source. */
export function resolveConfiguredHourlyRate(config?: Pick<HourlyServiceConfigEntry["config"], "hourly_rate" | "custom_rate">): number | undefined {
  return positiveOrUndefined(config?.hourly_rate) ?? positiveOrUndefined(config?.custom_rate);
}

type AfterHoursTerms = { enable_after_hours_rate?: boolean | null; after_hours_multiplier?: number | string | null };

/**
 * After-hours terms for one hourly service: its own when enabled, otherwise the
 * contract line's. Lines made from a template, quote or copy always carry a
 * service row defaulting to false, so a disabled service row cannot be read as
 * overriding a line that has the rate switched on.
 */
export function resolveAfterHoursTerms(
  service: AfterHoursTerms | null | undefined,
  line: AfterHoursTerms | null | undefined,
): { enabled: boolean; multiplier: number | null } {
  const terms = service?.enable_after_hours_rate ? service : line;
  return {
    enabled: Boolean(terms?.enable_after_hours_rate),
    multiplier: terms?.after_hours_multiplier == null ? null : Number(terms.after_hours_multiplier),
  };
}

/**
 * The persisted contract terms one hourly entry is billed under. The contract
 * line's minimum and rounding are the values the contract screen shows and
 * edits, so they win over the per-service copy, which applies only when the
 * line carries none. The contract's own rate (the service's hourly rate, else
 * its configured custom rate) wins over the catalog price. A system-managed
 * default line has no negotiated terms and bills raw minutes at catalog price.
 */
// LEVERAGE: friction hourly-terms-split — two persisted copies of the same terms (line row and per-service row), kept in sync by hand at four wizard sites; this resolver is the mechanism, the real fix is one column owning the truth
export function resolveHourlyContractTerms(
  line: HourlyLineTerms | null | undefined,
  serviceConfig: HourlyServiceConfigEntry | undefined,
  isSystemManagedDefault: boolean,
): HourlyContractTerms {
  if (isSystemManagedDefault) return { minimumMinutes: 0, roundUpMinutes: 0, contractRate: undefined };
  return {
    minimumMinutes: resolveHourlyMinutes(line?.minimum_billable_time, serviceConfig?.config.minimum_billable_time),
    roundUpMinutes: resolveHourlyMinutes(line?.round_up_to_nearest, serviceConfig?.config.round_up_to_nearest),
    contractRate: resolveConfiguredHourlyRate(serviceConfig?.config),
  };
}

export interface TimeBasedPhaseRateOverride {
  /** null and undefined behave differently in the missing-pricing check; preserve both. */
  rate?: number | null;
  override_service_id?: string | null;
  override_service_name?: string | null;
  override_tax_rate_id?: string | null;
}

export interface TimeBasedProjectChargeConfig {
  billing_model?: string | null;
  project_id: string;
  project_name?: string | null;
  project_number?: string | null;
  config_id: string;
}

export interface TimeBasedChargeComputeInputs {
  billingPeriod: IBillingPeriod;
  clientContractLine: IClientContractLine;
  timing: ChargeComputeTiming;
  client: ChargeComputeClient;
  /** contract_lines row fields used for overtime and the line's minimum/rounding terms. */
  plan: HourlyLineTerms & {
    enable_overtime?: boolean | null;
    overtime_threshold?: number | null;
    overtime_rate?: number | null;
  };
  serviceConfigMap: Map<string, HourlyServiceConfigEntry>;
  afterHoursSchedule?: BusinessHoursScheduleInput | null;
  timeEntries: TimeEntryComputeRow[];
  contractCurrency: string;
  /**
   * The line carries a cadence Prepaid Block, so the time left here is what
   * the block did not cover: the charges are marked as over the block.
   */
  overPrepaidBlock?: boolean;
  /** Contract-line/contract/client-default profile assignments (F016–F024). */
  billingProfile?: ChargeProfileAssignments | null;
  /** Project-billing hooks; production wires these to ProjectBillingContext, the simulator passes null. */
  resolvePhaseRateOverride?:
    | ((
        phaseId: string | null | undefined,
        serviceId: string,
      ) => TimeBasedPhaseRateOverride | null)
    | null;
  getProjectChargeConfig?:
    | ((projectId: string) => TimeBasedProjectChargeConfig | undefined)
    | null;
}

export interface TimeBasedChargeComputeResult {
  charges: ITimeBasedCharge[];
  explanations: ChargeExplanation[];
}

function formatCents(cents: number, currencyCode: string): string {
  // LEVERAGE: pattern currency-minor-units — hard-coded /100 assumes a 2-digit currency; display/compute formatting should go through formatCurrencyFromMinorUnits (alga0002091 follow-up)
  return formatCurrencyWithSymbol(cents / 100, "en-US", currencyCode || "USD");
}

function formatHours(hours: number): string {
  return Number.isInteger(hours) ? String(hours) : hours.toFixed(2);
}

const toIsoDateOrNull = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
};

const trimmedOrNull = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Build the immutable work-item snapshot for one billed time entry. Shared by
 * the contract-line compute path and the engine's unresolved/catalog path so
 * both persist identical snapshot shapes. All money and duration values are
 * integers (minor units / whole minutes); customer-visible fields only.
 */
export function buildTimeEntryWorkItemSnapshot(
  entry: Pick<
    TimeEntryComputeRow,
    | "start_time"
    | "work_item_id"
    | "work_item_type"
    | "ticket_number"
    | "ticket_title"
    | "ticket_description"
    | "project_task_name"
    | "work_source_kind"
    | "work_source_id"
  >,
  billed: {
    billedMinutes: number;
    rateKind?: 'uniform' | 'mixed' | 'unknown';
    uniformRate?: number | null;
    rate: number;
    netAmount: number;
    serviceId: string | null;
    serviceName: string | null;
    segment?: 'regular' | 'overtime';
  },
): InvoiceTimeEntrySnapshot {
  // L6a1/T0-2 seam stand-in: contributed (shared) work snapshots as its retained source kind, which the
  // snapshot validator already accepts; without retained source evidence it stays the ad_hoc fallback.
  const contributedKind =
    entry.work_item_type === "co_managed" &&
    entry.work_source_id &&
    (entry.work_source_kind === "ticket" || entry.work_source_kind === "project_task")
      ? entry.work_source_kind
      : null;
  const sourceKind = contributedKind ?? entry.work_item_type;
  const workItemType: InvoiceTimeEntrySnapshot["workItemType"] =
    sourceKind === "ticket"
      ? "ticket"
      : sourceKind === "project_task"
        ? "project_task"
        : "ad_hoc";
  const isTicket = workItemType === "ticket";

  return {
    version: 2,
    rateKind: billed.billedMinutes > 0 ? (billed.rateKind ?? 'unknown') : 'unknown',
    uniformRate: billed.billedMinutes > 0 && billed.rateKind === 'uniform' ? (billed.uniformRate ?? null) : null,
    workItemType,
    workItemId: (contributedKind ? entry.work_source_id : entry.work_item_id) ?? null,
    ticketNumber: isTicket ? trimmedOrNull(entry.ticket_number) : null,
    title: isTicket
      ? trimmedOrNull(entry.ticket_title)
      : trimmedOrNull(entry.project_task_name),
    // Snapshots are customer-visible: store plain text, not the BlockNote JSON the editor persists.
    description: isTicket ? trimmedOrNull(blockNoteToPlainText(entry.ticket_description)) : null,
    entryDate: toIsoDateOrNull(entry.start_time),
    billedMinutes: Math.round(billed.billedMinutes),
    rate: Math.round(billed.rate),
    netAmount: Math.round(billed.netAmount),
    serviceId: billed.serviceId,
    serviceName: billed.serviceName,
    ...(billed.segment ? { segment: billed.segment } : {}),
  };
}

type HourlyPricingSegment = { kind: 'regular' | 'overtime' | null; minutes: number; rate: number };

function applyAfterHoursPricing(
  segments: HourlyPricingSegment[],
  entry: TimeEntryComputeRow,
  durationMinutes: number,
  multiplierValue: number | string | null | undefined,
  schedule: BusinessHoursScheduleInput | null | undefined,
  lineName: string | null | undefined,
): HourlyPricingSegment[] {
  const fail = (reason: string) => new ContractConfigurationError(
    `Service "${entry.service_name ?? entry.service_id}" on contract line "${lineName ?? ""}" has enabled after-hours pricing. ${reason}`,
  );
  const multiplier = Number(multiplierValue);
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    throw fail("Set a positive after-hours multiplier on the hourly service before retrying.");
  }
  if (!schedule || (!schedule.is_24x7 && schedule.entries.length === 0)) {
    throw fail("Configure a business-hours schedule with working hours or 24×7 coverage before retrying.");
  }

  const exactMultiplier = toRational(multiplier);
  const start = entry.start_time.getTime();
  const end = entry.end_time.getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw fail("Correct the time entry's start and end times before retrying.");
  }
  let spans: ReturnType<typeof segmentSpanByBusinessHours>;
  try {
    new Intl.DateTimeFormat('en', { timeZone: schedule.timezone });
    spans = segmentSpanByBusinessHours(schedule, entry.start_time, entry.end_time);
  } catch (error) {
    if (error instanceof RangeError || error instanceof BusinessHoursScheduleError) {
      throw fail("Correct the client timezone or the business-hours schedule before retrying.");
    }
    throw error;
  }

  // Allocate the rounded and minimum-adjusted minutes proportionally over the
  // recorded span. Overtime remains the tail of those minutes. The premium
  // multiplies whichever regular or overtime hourly rate applies there.
  const priced: HourlyPricingSegment[] = [];
  let offset = 0;
  for (const segment of segments) {
    let spanStart = 0;
    for (const span of spans) {
      const spanEnd = end === start
        ? durationMinutes
        : durationMinutes * (span.end.getTime() - start) / (end - start);
      const minutes = Math.min(offset + segment.minutes, spanEnd) - Math.max(offset, spanStart);
      if (minutes > 0) {
        if (!Number.isSafeInteger(segment.rate)) {
          throw fail("The hourly rate is too large. Check the hourly rate before retrying.");
        }
        const rate = span.isBusinessHours
          ? segment.rate
          : ceilRational(multiplyRational(rationalInteger(segment.rate), exactMultiplier));
        if (!Number.isSafeInteger(rate)) {
          throw fail("The after-hours rate is too large. Check the hourly rate and multiplier before retrying.");
        }
        const previous = priced[priced.length - 1];
        if (previous?.rate === rate && previous.kind === segment.kind) {
          previous.minutes += minutes;
        } else {
          priced.push({ kind: segment.kind, minutes, rate });
        }
      }
      spanStart = spanEnd;
    }
    offset += segment.minutes;
  }
  return priced;
}

export function computeTimeBasedCharges(
  inputs: TimeBasedChargeComputeInputs,
  taxPorts: ChargeComputeTaxPorts,
): TimeBasedChargeComputeResult {
  const {
    billingPeriod,
    clientContractLine,
    timing,
    client,
    plan,
    serviceConfigMap,
    timeEntries,
    contractCurrency,
    billingProfile,
    resolvePhaseRateOverride,
    getProjectChargeConfig,
  } = inputs;

  const { servicePeriodStart, servicePeriodEnd } = timing;
  const explanations: ChargeExplanation[] = [];

  const charges = timeEntries.flatMap((entry): ITimeBasedCharge[] => {
    const serviceConfig = serviceConfigMap.get(entry.service_id);
    const isSystemManagedDefault =
      (clientContractLine as { is_system_managed_default?: boolean | null })
        .is_system_managed_default === true;

    const appliesAfterHours = !isSystemManagedDefault && serviceConfig?.config.enable_after_hours_rate;
    const terms = resolveHourlyContractTerms(plan, serviceConfig, isSystemManagedDefault);
    const rawDurationMinutes = Number(entry.billable_duration);
    let durationMinutes = rawDurationMinutes;
    let minimumApplied = false;
    let roundingApplied = false;

    if (durationMinutes < terms.minimumMinutes) {
      durationMinutes = terms.minimumMinutes;
      minimumApplied = durationMinutes !== rawDurationMinutes;
    }

    if (terms.roundUpMinutes > 0) {
      const remainder = durationMinutes % terms.roundUpMinutes;
      if (remainder > 0) {
        durationMinutes += terms.roundUpMinutes - remainder;
        roundingApplied = true;
      }
    }

    // Bill the fractional hours that remain after the minimum-billable-time
    // and round-up-to-nearest rules; the rate is per hour, so the quantity
    // must carry the partial hour.
    const duration = durationMinutes / 60;

    // Resolve rate, preferring overrides over the currency-specific catalog
    // price: per-entry custom rate -> per-user-type rate -> the contract's own
    // rate -> service_prices row in the contract's currency. No fallback to the currency-untagged
    // legacy service_catalog.default_rate.
    const userTypeRate =
      !isSystemManagedDefault &&
      serviceConfig &&
      entry.user_type != null &&
      serviceConfig.userTypeRates.has(entry.user_type)
        ? (serviceConfig.userTypeRates.get(entry.user_type) as number)
        : undefined;
    const resolvedRate =
      entry.custom_rate ??
      userTypeRate ??
      terms.contractRate ??
      (entry.currency_rate != null ? Number(entry.currency_rate) : undefined);
    const phaseOverride =
      resolvePhaseRateOverride?.(entry.project_phase_id, entry.service_id) ??
      null;
    if (resolvedRate === undefined && phaseOverride?.rate === undefined) {
      if (appliesAfterHours) {
        throw new ContractConfigurationError(missingHourlyRateMessage(
          clientContractLine.contract_line_name ?? "",
          entry.service_name ?? entry.service_id,
          contractCurrency,
        ));
      }
      throw new Error(
        `Missing pricing for time entry on service "${entry.service_name}" (${entry.service_id}) in ${contractCurrency}. ` +
          `Add a ${contractCurrency} price in the service catalog or set a custom rate on the time entry / contract line.`,
      );
    }
    const effectiveServiceId =
      phaseOverride?.override_service_id ?? entry.service_id;
    const effectiveServiceName =
      phaseOverride?.override_service_name ?? entry.service_name;
    const effectiveTaxRateId =
      phaseOverride?.override_tax_rate_id ?? entry.tax_rate_id;
    const rate = Math.ceil(phaseOverride?.rate ?? (Number(resolvedRate) || 0));

    // An entry past the overtime threshold bills as two segments at two
    // rates. Each segment becomes its own charge so every stored line stays
    // quantity × rate = amount (invoice PDFs and accounting exports both
    // depend on that); equal rates collapse back into one plain line.
    const overtimeRate =
      plan.enable_overtime && plan.overtime_threshold
        ? Math.ceil(Number(plan.overtime_rate) || rate * 1.5)
        : null;
    const regularMinutes =
      overtimeRate !== null ? Math.round(Number(plan.overtime_threshold) * 60) : durationMinutes;
    const overtimeMinutes = durationMinutes - regularMinutes;
    const isOvertime = overtimeRate !== null && overtimeMinutes > 0;

    let segments: HourlyPricingSegment[] =
      isOvertime && overtimeRate !== rate && regularMinutes > 0
        ? [
            { kind: 'regular', minutes: regularMinutes, rate },
            { kind: 'overtime', minutes: overtimeMinutes, rate: overtimeRate },
          ]
        : [
            {
              kind: null,
              minutes: durationMinutes,
              rate: isOvertime && regularMinutes <= 0 ? overtimeRate : rate,
            },
          ];
    let entryTotal = isOvertime
      ? Math.round((regularMinutes / 60) * rate + (overtimeMinutes / 60) * (overtimeRate as number))
      : Math.round(duration * rate);

    if (appliesAfterHours) {
      segments = applyAfterHoursPricing(
        segments,
        entry,
        durationMinutes,
        serviceConfig.config.after_hours_multiplier,
        inputs.afterHoursSchedule,
        clientContractLine.contract_line_name,
      );
      if (segments.length > 1) {
        segments = segments.map((segment) => ({ ...segment, kind: segment.kind ?? "regular" }));
      }
      entryTotal = Math.round(segments.reduce((sum, segment) => sum + segment.minutes / 60 * segment.rate, 0));
    }

    const { taxRegion: serviceTaxRegion, isTaxable } =
      taxPorts.getTaxInfoFromService({
        service_id: effectiveServiceId,
        tax_rate_id: effectiveTaxRateId,
      });

    // Time is one of only two charge types whose source record can carry a
    // segment, so this is the one place the work-item step of the chain is
    // reachable from recurring generation. Resolved before tax because
    // exemption is per profile (F131), not per client.
    const resolvedProfile = resolveChargeProfileFor(billingProfile, {
      workItemBillingProfileId: entry.work_item_billing_profile_id,
    });

    const effectiveTaxRegion =
      serviceTaxRegion ??
      taxPorts.getLocationTaxRegionCode(clientContractLine.location_id) ??
      taxPorts.getClientDefaultTaxRegionCode(client.client_id) ??
      undefined;
    const taxApplies =
      !taxPorts.isTaxExemptForProfile(resolvedProfile?.billingProfileId) &&
      isTaxable &&
      Boolean(effectiveTaxRegion);

    const projectConfig = entry.project_id
      ? getProjectChargeConfig?.(entry.project_id)
      : undefined;

    const explanationInputs = [
      {
        label: "Rate",
        value: `${formatCents(rate, contractCurrency)} / hr${entry.custom_rate != null ? " (entry custom rate)" : userTypeRate !== undefined ? " (user-type rate)" : terms.contractRate !== undefined && phaseOverride?.rate == null ? " (contract rate)" : ""}`,
      },
      { label: "Hours", value: `${formatHours(duration)} hrs` },
    ];
    const durationSteps: string[] = [];
    if (minimumApplied || roundingApplied) {
      durationSteps.push(
        `${rawDurationMinutes} min${minimumApplied ? ` → minimum ${terms.minimumMinutes} min` : ""}${roundingApplied ? ` → rounded up to ${durationMinutes} min` : ""} = ${formatHours(duration)} hrs`,
      );
    }
    if (appliesAfterHours) {
      explanationInputs.push({ label: "After-hours multiplier", value: `×${serviceConfig.config.after_hours_multiplier}` });
    } else if (isOvertime) {
      durationSteps.push(
        `${formatHours(regularMinutes / 60)} hrs × ${formatCents(rate, contractCurrency)} + ${formatHours(overtimeMinutes / 60)} hrs × ${formatCents(overtimeRate as number, contractCurrency)} = ${formatCents(entryTotal, contractCurrency)}`,
      );
    }
    const markers: ChargeExplanation["markers"] = [];
    if (minimumApplied) markers.push("minimum_applied");
    if (roundingApplied) markers.push("rounding_applied");
    if (isOvertime) markers.push("overtime");
    const baseChargeKey = `${serviceConfig?.config.config_id ?? clientContractLine.client_contract_line_id}:${effectiveServiceId}:${entry.entry_id}`;

    let remainingTotal = entryTotal;
    let accumulatedAmount = 0;
    return segments.map((segment, index): ITimeBasedCharge => {
      const segmentHours = segment.minutes / 60;
      // Rounding remainder lands on the last segment so the segments sum to
      // the entry total exactly.
      const amount = segmentHours * segment.rate;
      const total =
        index === segments.length - 1
          ? remainingTotal
          : appliesAfterHours
            ? Math.round(accumulatedAmount + amount) - Math.round(accumulatedAmount)
            : Math.round(amount);
      accumulatedAmount += amount;
      remainingTotal -= total;

      let taxAmount = 0;
      let taxRate = 0;
      if (taxApplies) {
        try {
          const taxResult = taxPorts.calculateTax(
            client.client_id,
            total,
            billingPeriod.endDate,
            effectiveTaxRegion as string,
            true,
            contractCurrency,
            resolvedProfile?.billingProfileId ?? null,
          );
          taxRate = taxResult.taxRate;
          taxAmount = taxResult.taxAmount;
        } catch (error) {
          console.error(
            `Error calculating initial tax for time entry ${entry.entry_id}:`,
            error,
          );
        }
      }

      explanations.push({
        chargeKey: appliesAfterHours && segments.length > 1
          ? `${baseChargeKey}:${index}`
          : segment.kind ? `${baseChargeKey}:${segment.kind}` : baseChargeKey,
        serviceName: effectiveServiceName ?? entry.service_id,
        chargeType: "time",
        inputs: explanationInputs,
        steps: [
          ...durationSteps,
          `${segment.kind ? `${segment.kind === 'overtime' ? 'Overtime' : 'Regular'}: ` : ''}${formatHours(segmentHours)} hrs × ${formatCents(segment.rate, contractCurrency)} = ${formatCents(total, contractCurrency)}`,
        ],
        markers,
      });

      const late = entry.late_for_service_period ?? null;
      return {
        serviceId: effectiveServiceId,
        serviceName: effectiveServiceName as string,
        config_id: serviceConfig?.config.config_id,
        client_contract_line_id: clientContractLine.client_contract_line_id,
        userId: entry.user_id,
        duration: segmentHours,
        quantity: segmentHours,
        rate: segment.rate,
        total,
        type: "time",
        ...(segment.kind ? { timeSegment: segment.kind } : {}),
        ...(inputs.overPrepaidBlock ? { overPrepaidBlock: true } : {}),
        workItemSnapshot: buildTimeEntryWorkItemSnapshot(entry, {
          billedMinutes: segment.minutes,
          rateKind: 'uniform',
          uniformRate: segment.rate,
          rate: segment.rate,
          netAmount: total,
          serviceId: effectiveServiceId ?? null,
          serviceName: (effectiveServiceName as string) ?? null,
          ...(segment.kind ? { segment: segment.kind } : {}),
        }),
        tax_amount: taxAmount,
        tax_rate: taxRate,
        tax_region: effectiveTaxRegion,
        entryId: entry.entry_id,
        is_taxable: isTaxable,
        ...explicitNonTaxableFields(taxPorts, resolvedProfile?.billingProfileId),
        servicePeriodStart: late?.servicePeriodStart ?? servicePeriodStart,
        servicePeriodEnd: late?.servicePeriodEnd ?? servicePeriodEnd,
        servicePeriodRecordId: timing.servicePeriodRecordId ?? null,
        ...(late ? { lateForServicePeriod: late } : {}),
        billingTiming: timing.duePosition,
        client_contract_id: clientContractLine.client_contract_id || undefined,
        contract_name: clientContractLine.contract_name || undefined,
        location_id: clientContractLine.location_id ?? null,
        billing_profile_id: resolvedProfile?.billingProfileId ?? null,
        billing_profile_source: resolvedProfile?.source ?? null,
        ...(projectConfig?.billing_model === "time_and_materials"
          ? {
              project_id: projectConfig.project_id,
              project_name: projectConfig.project_name,
              project_number: projectConfig.project_number,
              project_billing_config_id: projectConfig.config_id,
            }
          : {}),
      };
    });
  });

  return { charges, explanations };
}
