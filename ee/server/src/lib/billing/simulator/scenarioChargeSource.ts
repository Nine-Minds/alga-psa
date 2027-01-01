/**
 * Scenario-backed ContractChargeSource: supplies the shared charge resolver
 * (packages/billing chargeResolution) with data from a ContractScenario, so
 * saved contracts, templates and drafts are simulated by the same selection
 * rules the billing engine applies to live contracts.
 *
 * This file holds no charge-selection rules. Which families a line produces,
 * in which order, which services a pool absorbs from plain hourly pricing and
 * what identity a charge gets all live in the resolver. A source only answers
 * "what is the data": scenario services, scenario pools, simulated pool state.
 *
 * Strictly read-only: it never touches the database, BillingEngine, invoice
 * numbering or TaxService. Tax flows through the read-only ports passed in.
 */

import type {
  ChargePeriodQuantity,
  ContractScenario,
  IBillingPeriod,
  ScenarioBucketConfig,
  ScenarioLine,
  ScenarioLineService,
  ScenarioPool,
  ScenarioPricingSchedule,
  SimulationDiagnostic,
} from "@alga-psa/types";
import {
  calculateContractBucketPeriodState,
  type ResolvedBillingProfileAssignments,
  type ResolvedBillingTiming,
  type ResolvedContractLineFacts,
} from "@alga-psa/billing/lib/billing/domain";
import type { ChargeComputeTaxContext } from "@alga-psa/billing/lib/billing/compute";
import {
  resolvePoolForService,
  type ConfiguredService,
  type ContractChargeSource,
  type CadencePrepaidBlockSupply,
  type HourBlockDrawSupply,
  type PrepaidCoverageRow,
  type PoolDefinition,
  type PoolPeriodState,
  type ResolutionDiagnostics,
  type PooledTimeExclusion,
  type PrepaidBlockIssuanceSupply,
  type StreamTimings,
  type SuppliedCharge,
  type TaxContextDemand,
  type TimingRequest,
  type TimingResolution,
} from "@alga-psa/billing/lib/billing/chargeResolution";
import { billsOrdinaryUsage, selectMeteredMemberIds } from "@alga-psa/shared/billingClients/contractLineServiceConfigPolicy";
import { toISODate, toPlainDate } from "@alga-psa/core";
import { selectActivePricingSchedule } from "@alga-psa/billing/lib/billing/pricing/resolveFixedLineRate";
import { isScheduledUnitRateValid } from "@alga-psa/shared/billingClients/resolveFixedLineRate";
import {
  buildHourlyServiceConfigMap,
  buildSyntheticTimeEntry,
  buildSyntheticUsageRecord,
  buildUsageServiceConfigMap,
  hasResolvableHourlyRate,
  hasResolvableUsageRate,
  resolveAssumedQuantity,
  syntheticConfigId,
} from "./syntheticActivity";
import {
  resolveScenarioHourlyPricing,
  resolveScenarioUsagePricing,
} from "./scenarioServicePricing";
import { configuredScenarioServiceIds, lineOwnedBucketPools, scenarioPoolDefinition, servicesAwaitingDraw } from "./scenarioPoolCoverage";
import {
  baselineFixedRateCents,
  isUnitPricingResolved,
  resolveScenarioUnitPricing,
} from "./scenarioUnitPricing";
import { simulationRefusal } from "./simulationRefusal";
import type { PrepaidBlockLedger } from "./prepaidBlockLedger";

/** State a simulation run threads across periods (pool rollover, in memory). */
export interface ScenarioRunState {
  poolStates: Map<string, ReturnType<typeof calculateContractBucketPeriodState>>;
  /** Prepaid Block lines' block timelines, by line key (see prepaidBlockLedger.ts). */
  prepaidLedgers: Map<string, PrepaidBlockLedger>;
}

export function createScenarioRunState(): ScenarioRunState {
  return { poolStates: new Map(), prepaidLedgers: new Map() };
}

export interface ScenarioChargeSourceInput {
  scenario: ContractScenario;
  line: ScenarioLine;
  lineFacts: ResolvedContractLineFacts;
  client: { client_id: string; is_tax_exempt?: boolean | null };
  billingPeriod: IBillingPeriod;
  /**
   * The line's covered service period per stream for this invoice window; a
   * stream with no entry is not due here. Empty when the source answers only
   * for the window itself (the window-driven prepaid-block families).
   */
  timings: StreamTimings;
  periodIndex: number;
  taxPorts: ChargeComputeTaxContext;
  currencyCode: string;
  lineCycle: string;
  diagnostics: SimulationDiagnostic[];
  run: ScenarioRunState;
}

/** A pool as the scenario describes it, whichever way it was declared. */
type ScenarioPoolSpec = Omit<ScenarioPool, "billing_period">;

const isProductService = (service: ScenarioLineService): boolean =>
  service.item_kind === "product";

export class ScenarioChargeSource implements ContractChargeSource {
  readonly line: ResolvedContractLineFacts;
  readonly billingPeriod: IBillingPeriod;
  private poolSpecs: Map<string, ScenarioPoolSpec> | null = null;

  constructor(private readonly input: ScenarioChargeSourceInput) {
    this.line = input.lineFacts;
    this.billingPeriod = input.billingPeriod;
  }

  async client() {
    return {
      clientId: this.input.client.client_id,
      isTaxExempt: this.input.client.is_tax_exempt,
    };
  }

  async resolveTiming(request: TimingRequest): Promise<TimingResolution> {
    // The caller only puts a stream in `timings` for a service period that is
    // inside the contract's active window, so a stream present here is due.
    const timing = this.input.timings[request.stream];
    return timing ? { status: "due", timing } : { status: "not-due" };
  }

  async taxContext(_demand: TaxContextDemand): Promise<ChargeComputeTaxContext> {
    return this.input.taxPorts;
  }

  async billingProfile(): Promise<ResolvedBillingProfileAssignments | null> {
    return null;
  }

  /* -------------------------------------------------------------- */
  /* Pools                                                          */
  /* -------------------------------------------------------------- */

  /**
   * Pools the scenario describes: the line's own pools first, then pools
   * implied by Bucket-config services (the legacy service bucket config and
   * draft bucket overlays) that no declared pool already covers.
   */
  private specs(): Map<string, ScenarioPoolSpec> {
    if (this.poolSpecs) return this.poolSpecs;
    const { line } = this.input;
    const specs = new Map<string, ScenarioPoolSpec>();
    for (const pool of line.pools ?? []) specs.set(pool.pool_id, pool);
    // A legacy Bucket snapshot can declare its complete pool inventory,
    // including an empty inventory. Older template terms still need a pool.
    if (lineOwnedBucketPools(line) !== undefined) {
      this.poolSpecs = specs;
      return specs;
    }
    for (const service of line.services) {
      if (isProductService(service)) continue;
      const config = service.configuration;
      if (config.configuration_type !== "Bucket" || service.bucket_membership_only) continue;
      if (config.pool_id && specs.has(config.pool_id)) continue;
      const poolId =
        config.pool_id ?? syntheticConfigId(line.key, service.service_id);
      if (specs.has(poolId)) continue;
      specs.set(poolId, bucketConfigPool(poolId, service, config));
    }
    this.poolSpecs = specs;
    return specs;
  }

  async pools(): Promise<PoolDefinition[]> {
    return Array.from(this.specs().values(), (pool) => scenarioPoolDefinition(this.input.line.key, pool));
  }

  async configuredServiceIds(): Promise<string[]> {
    return Array.from(configuredScenarioServiceIds(this.input.line));
  }

  async configuredServices(): Promise<ConfiguredService[] | null> {
    return this.input.line.services
      .filter((service) => !isProductService(service))
      .map((service) => ({
        serviceId: service.service_id,
        configurationType: service.configuration.configuration_type ?? null,
      }));
  }

  /**
   * The simulator must not show a charge it cannot price, so it refuses (the
   * engine only warns). The resolver never throws, so the refusal is raised
   * here, in the simulator's own adapter, and simulateContractScenario turns
   * it into a blocking diagnostic in the result (no periods, no totals). It
   * names the line and service the way the user sees them, so it says what to
   * fix.
   */
  // LEVERAGE: friction resolver-unhandled-callback — the resolver can only hand
  // unhandled kinds to a callback, so the simulator refuses by throwing from it
  // and catching in simulateContractScenario. A resolver that returned its
  // diagnostics with the charges would let the caller decide (engine: warn,
  // simulator: block) without a throw/catch round trip.
  reportUnhandled(diagnostics: ResolutionDiagnostics): void {
    const lineName = this.input.line.contract_line_name;
    if (diagnostics.unhandledLineType) {
      throw simulationRefusal(
        "CONTRACT_SIMULATION_UNSUPPORTED_LINE_TYPE",
        `Contract line "${lineName}" has the line type "${diagnostics.unhandledLineType}", which the simulator can't price. ` +
          "Change the line to Fixed, Hourly or Usage, then simulate again.",
        {
          lineKey: this.input.line.key,
          lineName,
          lineType: diagnostics.unhandledLineType,
        },
      );
    }
    // One refusal names one service: fixing it and simulating again surfaces
    // the next one, and the copy stays a single localizable sentence.
    const unhandled = diagnostics.unhandledServices[0];
    const serviceName =
      this.input.line.services.find(
        (service) => service.service_id === unhandled?.serviceId,
      )?.service_name ??
      unhandled?.serviceId ??
      "";
    const configurationType = unhandled?.configurationType ?? "none";
    throw simulationRefusal(
      "CONTRACT_SIMULATION_UNSUPPORTED_SERVICE_CONFIGURATION",
      `"${serviceName}" on contract line "${lineName}" has the configuration type "${configurationType}", which the simulator can't price. ` +
        "Set the service to Fixed, Hourly, Usage or Bucket, then simulate again.",
      {
        lineKey: this.input.line.key,
        lineName,
        serviceId: unhandled?.serviceId ?? "",
        serviceName,
        configurationType,
      },
    );
  }

  async poolPeriodState(
    pool: PoolDefinition,
    timing: ResolvedBillingTiming | undefined,
  ): Promise<PoolPeriodState> {
    const { scenario, line, run, periodIndex } = this.input;
    const spec = this.specs().get(pool.poolId);
    if (!spec) throw new Error(`Pool ${pool.poolId} was not described by pools()`);
    if (!timing) {
      throw new Error("Scenario pools are only simulated for a timed service period");
    }
    const definitions = await this.pools();
    const configured = new Set(await this.configuredServiceIds());
    const isUsagePool = line.contract_line_type === "Usage";

    // Every service the pool absorbs burns its assumed activity into it,
    // weighted by its membership multiplier (1x for a catch-all non-member).
    const awaitingDraw = servicesAwaitingDraw(line, timing);
    const contributors: Array<{
      service: ScenarioLineService;
      weightedMinutes: number;
    }> = [];
    const seen = new Set<string>();
    for (const service of line.services) {
      if (isProductService(service) || seen.has(service.service_id)) continue;
      seen.add(service.service_id);
      // Time already recorded with no draw yet is on the hourly charge, not in the pool.
      if (awaitingDraw.has(service.service_id)) continue;
      if (
        resolvePoolForService(definitions, configured, service.service_id)
          ?.poolId !== pool.poolId
      ) {
        continue;
      }
      const assumed = Math.max(
        0,
        resolveAssumedQuantity(
          scenario.assumptions,
          line.key,
          service.service_id,
          periodIndex,
        ),
      );
      const multiplier =
        spec.members.find((member) => member.service_id === service.service_id)
          ?.burn_multiplier ?? 1;
      contributors.push({
        service,
        weightedMinutes: (isUsagePool ? assumed : assumed * 60) * multiplier,
      });
    }
    const consumedQuantity = contributors.reduce(
      (sum, contributor) => sum + contributor.weightedMinutes,
      0,
    );

    const stateKey = `${line.key}:${pool.poolId}`;
    const state = calculateContractBucketPeriodState({
      includedQuantity: spec.total_minutes,
      consumedQuantity,
      allowRollover: spec.allow_rollover,
      previousState: run.poolStates.get(stateKey) ?? null,
    });
    run.poolStates.set(stateKey, state);

    // Pool identity on the charge: the first explicit member, else the first
    // service the pool absorbs.
    const memberIds = new Set(spec.members.map((member) => member.service_id));
    const first =
      contributors.find((c) => memberIds.has(c.service.service_id))?.service ??
      line.services.find(
        (service) =>
          !isProductService(service) && memberIds.has(service.service_id),
      ) ??
      contributors[0]?.service;
    const unit = isUsagePool
      ? usageUnitForPool(line, first?.service_id)
      : "hours";
    // LEVERAGE: pattern after-hours-not-simulated — the simulator has no time-of-day activity, so a pool's after-hours multiplier only flags the pool as weighted; the engine burns each entry by its own clock time. Needs a source-supplied time-of-day assumption.
    const weighted =
      Number(spec.after_hours_multiplier) !== 0 ||
      spec.members.some((member) => member.burn_multiplier !== 1);

    return {
      pool,
      configuration: {
        configurationId: pool.poolId,
        serviceId: first?.service_id ?? null,
        serviceName:
          spec.pool_name ??
          (memberIds.size === 1 && first
            ? first.service_name
            : `Bucket pool ${pool.poolId.slice(0, 8)}`),
        taxRateId: first?.tax_rate_id ?? null,
        unitOfMeasure: unit,
        billingMethod: isUsagePool ? "usage" : "hourly",
        includedMinutes: spec.total_minutes,
        overageRate: spec.overage_rate,
        allowRollover: spec.allow_rollover,
        weighted,
      },
      periodContributions: [
        {
          start: timing.servicePeriodStart,
          end: timing.servicePeriodEnd,
          services: contributors
            .filter((contributor) => contributor.weightedMinutes > 0)
            .map((contributor) => ({
              serviceId: contributor.service.service_id,
              serviceName: spec.pool_name ?? contributor.service.service_name,
              taxRateId: contributor.service.tax_rate_id,
              unitOfMeasure: unit,
              billingMethod: isUsagePool ? "usage" : "hourly",
              weightedMinutes: contributor.weightedMinutes,
            })),
        },
      ],
      periods: [
        {
          start: timing.servicePeriodStart,
          end: timing.servicePeriodEnd,
          minutesUsed: consumedQuantity,
          overageMinutes: state.overageQuantity,
          rolledOverMinutes: state.rolledOverQuantity,
        },
      ],
      taxRateIds: [
        ...contributors.map((contributor) => contributor.service.tax_rate_id),
        first?.tax_rate_id ?? null,
      ],
      metadata: {
        lineCycle: this.input.lineCycle,
        ...(first ? { serviceId: first.service_id } : {}),
        quantityLabel: isUsagePool
          ? `${unit} overage`
          : "hrs overage",
      },
    };
  }

  /* -------------------------------------------------------------- */
  /* Prepaid blocks                                                 */
  /* -------------------------------------------------------------- */

  private ledger(): PrepaidBlockLedger | undefined {
    return this.input.run.prepaidLedgers.get(this.input.line.key);
  }

  async prepaidBlockIssuances(): Promise<PrepaidBlockIssuanceSupply[]> {
    const ledger = this.ledger();
    if (!ledger) return [];
    const { scenario, line, lineFacts, billingPeriod, currencyCode, periodIndex } =
      this.input;
    const { config, soldAs } = ledger;
    return (ledger.issuesByPeriod.get(periodIndex) ?? []).map((issue) => ({
      issuanceId: `sim-issuance:${line.key}:${issue.blockOrdinal}`,
      contractLineId: line.key,
      clientContractLineId: line.key,
      clientContractId: scenario.contract_id,
      contractName: scenario.name,
      tenant: lineFacts.tenantId,
      blockMinutes: config.block_minutes,
      blockPrice: config.block_price,
      expiryMonths: config.expiry_months,
      scopeServiceIds: line.services.map((service) => service.service_id),
      soldAsServiceId: soldAs.service_id,
      // The engine names the issuance by the sold-as service; the invoice-line wording is added by
      // prepaidBlockFeeDescription at presentation, so both sides read the same.
      serviceName: soldAs.service_name,
      soldAsTaxRateId: soldAs.tax_rate_id,
      currencyCode,
      locationId: lineFacts.locationId,
      taxDate: issue.issueDate,
      servicePeriodStart: issue.issueDate,
      servicePeriodEnd: billingPeriod.endDate,
      // Simulated issues are dated, scheduled and ready by construction.
      status: "scheduled",
      dueDate: issue.issueDate,
      readyAsOf: issue.issueDate,
      billingProfile: null,
    }));
  }

  /**
   * The line's cadence block terms. Which periods are due, their dates and the
   * price are the resolver's; the scenario only says what the block is.
   */
  async cadencePrepaidBlock(): Promise<CadencePrepaidBlockSupply | null> {
    const config = this.input.line.prepaid_block;
    const ledger = this.ledger();
    if (!config || config.issue_mode !== "cadence" || !ledger?.cadenceRule) {
      return null;
    }
    const { line } = this.input;
    const { soldAs } = ledger;
    return {
      contractLineId: line.key,
      blockMinutes: config.block_minutes,
      blockPrice: config.block_price,
      rolloverPeriods: config.rollover_periods ?? 0,
      scopeServiceIds: line.services.map((service) => service.service_id),
      soldAsServiceId: soldAs.service_id,
      serviceName: soldAs.service_name,
      soldAsTaxRateId: soldAs.tax_rate_id,
      cadence: ledger.cadenceRule,
    };
  }

  /** Billable minutes of each synthetic entry the hourly charge was built from. */
  private readonly syntheticMinutes = new Map<string, number>();

  /**
   * The simulated draw as per-entry rows: the minutes of the period's demand
   * that blocks absorbed, allocated to the synthetic entries in order as active
   * block draws. The resolver applies the same subtraction it applies to the
   * engine's real allocation rows.
   */
  async prepaidCoverage(entryIds: string[]): Promise<PrepaidCoverageRow[]> {
    const share = Math.min(
      1,
      Math.max(0, this.ledger()?.demandCoverage.get(this.input.periodIndex) ?? 0),
    );
    if (!(share > 0)) return [];
    // The engine allocates entry by entry in order (each entry draws from the
    // earliest-expiring block with minutes left), so the period's covered
    // minutes fill entries first-to-last rather than spreading one ratio over
    // all of them.
    const entries = entryIds.flatMap((entryId) => {
      const minutes = this.syntheticMinutes.get(entryId);
      return minutes === undefined ? [] : [{ entryId, minutes }];
    });
    let remaining = entries.reduce((sum, entry) => sum + entry.minutes, 0) * share;
    const rows: PrepaidCoverageRow[] = [];
    for (const { entryId, minutes } of entries) {
      if (!(remaining > 0)) break;
      const drawn = Math.min(minutes, remaining);
      rows.push({ entryId, blockStatus: "active", minutes: drawn });
      remaining -= drawn;
    }
    return rows;
  }

  async hourBlockDraws(): Promise<HourBlockDrawSupply | null> {
    const ledger = this.ledger();
    const draws = ledger?.drawsByPeriod.get(this.input.periodIndex) ?? [];
    if (!ledger || draws.length === 0) return null;
    const { line, billingPeriod } = this.input;
    const { soldAs } = ledger;
    return {
      period: { startDate: billingPeriod.startDate, endDate: billingPeriod.endDate },
      allocations: draws.map((draw) => ({
        block_id: `sim-block:${line.key}:${draw.blockOrdinal}`,
        block_status: "active",
        service_id: soldAs.service_id,
        service_name: `${soldAs.service_name} - block draw (block ${draw.blockOrdinal})`,
        remaining_minutes: draw.remainingMinutes,
        // A simulated draw is not attributable to a time entry.
        time_entry_id: null,
        minutes: draw.minutes,
        billable_duration: 0,
      })),
    };
  }

  /* -------------------------------------------------------------- */
  /* Families                                                       */
  /* -------------------------------------------------------------- */

  async fixed(timing: ResolvedBillingTiming): Promise<SuppliedCharge<"fixed"> | null> {
    const { scenario, line, lineFacts, client, billingPeriod, lineCycle, currencyCode } = this.input;
    const fixedServices = line.services.filter(
      (service) => !isProductService(service) && isFixed(service),
    );
    if (fixedServices.length === 0 && line.contract_line_type !== "Fixed") {
      return null;
    }
    // Match live billing: without Fixed members, attach the line fee to the
    // first non-product service by ID, regardless of its configuration type.
    // Fixed unit-priced members suppress this fallback just like bundle members.
    const fallbackService = fixedServices.length === 0
      ? line.services
          .filter((service) => !isProductService(service))
          .sort((a, b) => a.service_id.localeCompare(b.service_id))[0]
      : null;

    const planServices = fixedServices.flatMap((service) => {
      const config = service.configuration;
      if (config.configuration_type !== "Fixed") {
        throw new Error(
          `Service ${service.service_id} passed to fixed simulation is not Fixed`,
        );
      }
      // A saved revision covering this period replaces quantity and rate, as
      // the engine's load phase does.
      const effective = resolveScenarioUnitPricing(
        service,
        timing.servicePeriodStart,
        this.input.currencyCode,
      );
      if (effective && !isUnitPricingResolved(effective)) {
        this.reportUnpriced(service, timing);
        return [];
      }
      // Per-unit members keep their raw quantity (0 is an explicit zero);
      // every other fixed member keeps the >= 1 clamped quantity.
      const configurationQuantity = effective
        ? effective.quantity
        : isUnit(service)
          ? (service.configuration_quantity ?? service.quantity)
          : service.quantity;
      // A per-unit member nothing prices is reported but still supplied: the
      // engine skips its charge, and dropping it could leave the line with no
      // members and block the whole result.
      if (
        !effective &&
        line.contract_line_type === "Fixed" &&
        isUnit(service) &&
        !isScheduledUnitRateValid(configurationQuantity, baselineFixedRateCents(service))
      ) {
        this.reportUnpriced(service, timing);
      }
      return [{
        service_id: service.service_id,
        service_name: service.service_name,
        default_rate: effective ? null : service.default_rate,
        tax_rate_id: service.tax_rate_id,
        config_id: syntheticConfigId(line.key, service.service_id),
        configuration_quantity: configurationQuantity,
        service_base_rate: effective ? effective.rateCents : config.base_rate,
        // A revision is authoritative, so the engine drops the custom rate too.
        configuration_custom_rate: effective ? null : service.configuration_custom_rate,
        base_rate_basis: effective ? ("per_unit" as const) : (config.base_rate_basis ?? null),
        pricing_basis: isUnit(service) ? ("unit" as const) : null,
      }];
    });

    const { effectiveCustomRate, customRateSource } = resolveEffectiveCustomRate(
      scenario.pricing_schedules,
      line,
      timing,
    );

    return {
      facts: {
        kind: "fixed",
        line: lineFacts,
        client: { clientId: client.client_id, isTaxExempt: client.is_tax_exempt },
        billingPeriod,
        timing,
        contractLine: {
          type: line.contract_line_type,
          customRate: line.custom_rate,
          enableProration: line.enable_proration,
        },
        effectiveCustomRate,
        customRateSource,
        services: planServices.map((service) => ({
          serviceId: service.service_id,
          serviceName: service.service_name,
          defaultRate: service.default_rate,
          taxRateId: service.tax_rate_id,
          configurationId: service.config_id,
          configurationQuantity: service.configuration_quantity,
          configurationCustomRate: service.configuration_custom_rate,
          baseRate: service.service_base_rate,
          baseRateBasis: service.base_rate_basis,
          pricingBasis: service.pricing_basis,
        })),
        fallbackService: fallbackService
          ? {
              serviceId: fallbackService.service_id,
              serviceName: fallbackService.service_name,
              taxRateId: fallbackService.tax_rate_id,
              configurationId: syntheticConfigId(line.key, fallbackService.service_id),
            }
          : null,
      },
      taxContext: this.input.taxPorts,
      metadata: {
        lineCycle,
        quantityLabel: cadenceQuantityLabel(lineCycle),
        periodQuantity: cadencePeriodQuantity(lineCycle),
      },
    };
  }

  async hourly(
    timing: ResolvedBillingTiming,
    exclusion: PooledTimeExclusion | null,
  ): Promise<SuppliedCharge<"hourly"> | null> {
    const { scenario, line, lineFacts, client, billingPeriod, lineCycle } = this.input;
    const periodIndex = this.input.periodIndex;
    // Repaired coverage with time already recorded and no draw: billing keeps
    // that time on the hourly charge until a draw exists, so the preview does too.
    const awaitingDraw = servicesAwaitingDraw(line, timing);
    const pooled = new Set((exclusion?.serviceIds ?? []).filter((id) => !awaitingDraw.has(id)));
    const hourlyServices = line.services.filter(
      (service) =>
        !isProductService(service) &&
        service.configuration.configuration_type === "Hourly" &&
        !pooled.has(service.service_id),
    );
    const timeEntries = [] as Array<ReturnType<typeof buildSyntheticTimeEntry>>;

    for (const member of hourlyServices) {
      const service = resolveScenarioHourlyPricing(member, timing.servicePeriodStart);
      // The full assumed demand: what the blocks cover is subtracted by the
      // resolver from prepaidCoverage(), the same rule the engine's draws use.
      const assumedHours = resolveAssumedQuantity(
        scenario.assumptions,
        line.key,
        service.service_id,
        periodIndex,
      );
      if (!(assumedHours > 0)) continue;

      if (!hasResolvableHourlyRate(service)) {
        this.reportMissingRate(service, "hourly");
        continue;
      }

      const entry = buildSyntheticTimeEntry({
        line,
        service,
        periodIndex,
        assumedHours,
        servicePeriodStart: timing.servicePeriodStart,
      });
      this.syntheticMinutes.set(entry.entry_id, Number(entry.billable_duration));
      timeEntries.push(entry);
    }

    if (timeEntries.length === 0) return null;

    const configs = buildHourlyServiceConfigMap(line);
    return {
      facts: {
        kind: "hourly",
        line: lineFacts,
        client: { clientId: client.client_id, isTaxExempt: client.is_tax_exempt },
        billingPeriod,
        timing,
        overtime: {
          enabled: line.enable_overtime,
          threshold: line.overtime_threshold,
          rate: line.overtime_rate,
        },
        // The line's own minimum/rounding, carried as the engine's facts carry
        // them, so resolveHourlyContractTerms applies the same precedence here
        // (line wins, 0 included; per-service only when the line has none).
        lineTerms: {
          minimumBillableTime: line.minimum_billable_time ?? null,
          roundUpToNearest: line.round_up_to_nearest ?? null,
        },
        serviceConfigurations: Array.from(configs, ([serviceId, value]) => ({
          serviceId,
          configurationId: value.config.config_id,
          hourlyRate: value.config.hourly_rate,
          minimumBillableTime: value.config.minimum_billable_time,
          roundUpToNearest: value.config.round_up_to_nearest,
          userTypeRates: Array.from(value.userTypeRates, ([userType, rate]) => ({
            userType,
            rate,
          })),
        })),
        activity: timeEntries.map((entry) => ({
          sourceId: entry.entry_id,
          userId: entry.user_id,
          userType: entry.user_type,
          start: entry.start_time.toISOString(),
          end: entry.end_time.toISOString(),
          serviceId: entry.service_id,
          serviceName: entry.service_name,
          taxRateId: entry.tax_rate_id,
          customRate: entry.custom_rate,
          currencyRate: entry.currency_rate,
          billableMinutes: entry.billable_duration,
        })),
      },
      taxContext: this.input.taxPorts,
      metadata: { lineCycle, quantityLabel: "hrs" },
    };
  }

  async usage(timing: ResolvedBillingTiming, pooledServiceIds: readonly string[]): Promise<SuppliedCharge<"usage"> | null> {
    const { scenario, line, lineFacts, client, billingPeriod, currencyCode, lineCycle, diagnostics } =
      this.input;
    const periodIndex = this.input.periodIndex;
    const pooled = new Set(pooledServiceIds);
    const services = line.services.filter((service) => !isProductService(service));
    const fallbackEligible = new Set(selectMeteredMemberIds(
      "Usage",
      services.map((service) => service.service_id),
      services.filter((service) => !service.usage_membership_fallback && !service.bucket_membership_only).map((service) => ({
        serviceId: service.service_id,
        baseConfig: service.configuration,
      })),
    ));
    const usageServices = services
      .filter((service) => service.configuration.configuration_type === "Usage" &&
        (!service.usage_membership_fallback || fallbackEligible.has(service.service_id)) &&
        billsOrdinaryUsage(!service.usage_membership_fallback, pooled.has(service.service_id)))
      .map((service) => resolveScenarioUsagePricing(service, timing.servicePeriodStart));
    const usageRecords = [] as Array<ReturnType<typeof buildSyntheticUsageRecord>>;

    for (const service of usageServices) {
      const assumedQuantity = resolveAssumedQuantity(
        scenario.assumptions,
        line.key,
        service.service_id,
        periodIndex,
      );
      if (!(assumedQuantity > 0)) continue;
      if (!hasResolvableUsageRate(service)) {
        this.reportMissingRate(service, "usage");
        continue;
      }
      usageRecords.push(
        buildSyntheticUsageRecord({ line, service, periodIndex, assumedQuantity }),
      );
    }
    if (usageRecords.length === 0) return null;

    const configs = buildUsageServiceConfigMap({ ...line, services: usageServices });
    return {
      facts: {
        kind: "usage",
        line: lineFacts,
        client: { clientId: client.client_id, isTaxExempt: client.is_tax_exempt },
        billingPeriod,
        timing,
        serviceConfigurations: Array.from(configs, ([serviceId, value]) => ({
          serviceId,
          configurationId: value.config.config_id,
          customRate: value.config.custom_rate,
          minimumUsage: value.config.minimum_usage,
          tieredPricing: value.config.enable_tiered_pricing,
          tiers: value.rateTiers.map((tier) => ({
            minimum: tier.min_quantity,
            maximum: tier.max_quantity,
            rate: tier.rate,
          })),
        })),
        activity: usageRecords.map((record) => ({
          sourceId: record.usage_id,
          serviceId: record.service_id,
          serviceName: record.service_name,
          quantity: record.quantity,
          taxRateId: record.tax_rate_id,
          currencyRate: record.currency_rate,
        })),
      },
      taxContext: this.input.taxPorts,
      metadata: { lineCycle, quantityLabel: "units" },
    };
  }

  /** An unrated hourly or usage service is said so once per line, however many periods it spans. */
  private reportMissingRate(service: ScenarioLineService, kind: "hourly" | "usage"): void {
    const { line, diagnostics, currencyCode } = this.input;
    const messageKey =
      kind === "hourly"
        ? "contractSimulator.diagnostics.missingHourlyRate"
        : "contractSimulator.diagnostics.missingUsageRate";
    if (diagnostics.some(
      (d) => d.line_key === line.key && d.service_id === service.service_id && d.message_key === messageKey,
    )) return;

    const omitted = kind === "hourly" ? "hours are" : "activity is";
    diagnostics.push({
      severity: "warning",
      line_key: line.key,
      service_id: service.service_id,
      service_name: service.service_name,
      message: `${service.service_name} has no ${currencyCode} ${kind} rate, so its ${omitted} omitted. Add a catalog or service rate to include it.`,
      message_key: messageKey,
      message_params: { serviceName: service.service_name, currencyCode },
    });
  }

  /**
   * A period with no resolvable price is omitted and said so, never billed at
   * zero. Consecutive unpriced periods extend one warning. The warnings live in
   * the shared diagnostics because a source covers only one invoice window.
   */
  private reportUnpriced(service: ScenarioLineService, timing: ResolvedBillingTiming): void {
    const { line, diagnostics, currencyCode } = this.input;
    const messageKey = "contractSimulator.diagnostics.missingPrice";
    const periodStart = timing.servicePeriodStart;
    const periodEnd = timing.servicePeriodEndExclusive;
    const reported = diagnostics.filter(
      (d) => d.line_key === line.key && d.service_id === service.service_id && d.message_key === messageKey,
    );
    if (reported.some((d) => periodStart >= String(d.message_params?.periodStart)
      && periodEnd <= String(d.message_params?.periodEnd))) return;

    const adjacent = reported.find((d) => d.message_params?.periodEnd === periodStart);
    const start = String(adjacent?.message_params?.periodStart ?? periodStart);
    const lastDay = toISODate(toPlainDate(periodEnd).subtract({ days: 1 }));
    const warning: SimulationDiagnostic = {
      severity: "warning",
      line_key: line.key,
      service_id: service.service_id,
      service_name: service.service_name,
      message: `${service.service_name} has no ${currencyCode} price for ${start} – ${lastDay}, so it is omitted there and the total is incomplete. Add a catalog or service rate to include it.`,
      message_key: messageKey,
      message_params: { serviceName: service.service_name, currencyCode, periodStart: start, periodEnd },
    };
    if (adjacent) Object.assign(adjacent, warning);
    else diagnostics.push(warning);
  }

  async recurringQuantity(
    kind: "product" | "license",
    timing: ResolvedBillingTiming,
  ): Promise<SuppliedCharge<"product" | "license"> | null> {
    const { line, lineFacts, client, lineCycle } = this.input;
    const priceable = uniqueProductServices(line.services).flatMap((service) => {
      if (service.is_license !== (kind === "license")) return [];
      const effective = resolveScenarioUnitPricing(
        service,
        timing.servicePeriodStart,
        this.input.currencyCode,
      );
      const priced = effective
        ? isUnitPricingResolved(effective)
        : hasRecurringQuantityPrice(service);
      if (!priced) {
        // Services without saved revisions are reported once per line instead.
        if (service.unit_pricing) this.reportUnpriced(service, timing);
        return [];
      }
      return [{ service, effective }];
    });
    if (priceable.length === 0) return null;

    return {
      facts: {
        kind,
        line: lineFacts,
        client: { clientId: client.client_id, isTaxExempt: client.is_tax_exempt },
        timing,
        services: priceable.map(({ service, effective }) => ({
          serviceId: service.service_id,
          serviceName: service.service_name,
          defaultRate: service.legacy_default_rate,
          taxRateId: service.tax_rate_id,
          configurationId:
            service.configuration_id ??
            syntheticConfigId(line.key, service.service_id),
          serviceQuantity: service.service_quantity,
          serviceCustomRate: service.service_custom_rate,
          configurationQuantity:
            service.configuration_quantity ?? service.quantity,
          configurationCustomRate:
            service.configuration_custom_rate ?? service.custom_rate,
          priceRate:
            effective?.pricePolicy === "catalog"
              ? effective.rateCents
              : service.default_rate,
          effectivePricing: effective
            ? {
                quantity: effective.quantity,
                pricePolicy: effective.pricePolicy,
                unitRateCents: effective.rateCents,
                revisionId: effective.revisionId,
                version: effective.version,
                effectivePeriodStart: effective.effectivePeriodStart,
              }
            : null,
        })),
      },
      taxContext: this.input.taxPorts,
      metadata: { lineCycle, quantityLabel: "units" },
    };
  }
}

/* ------------------------------------------------------------------ */
/* Fixed-line rate                                                    */
/* ------------------------------------------------------------------ */

/**
 * Mirrors the engine's load-phase pricing-schedule selection: among schedules
 * overlapping the due service period (effective_date < servicePeriodEndExclusive
 * AND (end_date null OR end_date > servicePeriodStartExclusive)) that apply to
 * this line — its own scope first, then the whole-contract rows — the latest
 * effective_date wins; its custom_rate applies only when non-null (a null-rate
 * latest schedule does NOT fall back to earlier schedules, matching the
 * engine's `.first()` + null check). Otherwise the assignment custom rate.
 */
function resolveEffectiveCustomRate(
  schedules: ScenarioPricingSchedule[],
  line: ScenarioLine,
  timing: ResolvedBillingTiming,
): {
  effectiveCustomRate: number | null;
  customRateSource: "pricing_schedule" | "assignment" | null;
} {
  const periodStart = toPlainDate(timing.servicePeriodStartExclusive);
  const periodEndExclusive = toPlainDate(timing.servicePeriodEndExclusive);

  const latest = selectActivePricingSchedule(
    schedules.map((schedule) => ({
      schedule_id: null,
      // The stored line scope, so the simulator reprices the same lines the
      // engine does: a line-scoped schedule applies to its line only (and wins
      // there), a null scope to every fixed-fee line.
      contract_line_id: schedule.contract_line_key ?? null,
      effective_date: schedule.effective_date,
      end_date: schedule.end_date,
      custom_rate: schedule.custom_rate,
    })),
    line.key,
    { start: periodStart.toString(), end: periodEndExclusive.toString() },
  );

  if (latest && latest.custom_rate != null) {
    return {
      effectiveCustomRate: Number(latest.custom_rate),
      customRateSource: "pricing_schedule",
    };
  }

  if (line.custom_rate != null) {
    return {
      effectiveCustomRate: line.custom_rate,
      customRateSource: "assignment",
    };
  }

  return { effectiveCustomRate: null, customRateSource: null };
}

/* ------------------------------------------------------------------ */
/* Scenario helpers                                                   */
/* ------------------------------------------------------------------ */

function bucketConfigPool(
  poolId: string,
  service: ScenarioLineService,
  config: ScenarioBucketConfig,
): ScenarioPoolSpec {
  return {
    pool_id: poolId,
    pool_name: config.pool_name ?? null,
    covers_all_services: Boolean(config.covers_all_services),
    total_minutes: config.total_minutes,
    overage_rate: config.overage_rate,
    allow_rollover: config.allow_rollover,
    after_hours_multiplier: config.after_hours_multiplier ?? null,
    business_hours_schedule_id: config.business_hours_schedule_id ?? null,
    members:
      config.is_pool_member === false
        ? []
        : [
            {
              service_id: service.service_id,
              burn_multiplier: config.burn_multiplier ?? 1,
            },
          ],
  };
}

export function uniqueProductServices(
  services: ScenarioLineService[],
): ScenarioLineService[] {
  const byServiceId = new Map<string, ScenarioLineService>();
  for (const service of services) {
    if (!isProductService(service)) continue;
    // A product can appear twice (primary plus a pool overlay copy); the
    // primary comes first and carries the same pricing facts.
    if (!byServiceId.has(service.service_id)) {
      byServiceId.set(service.service_id, service);
    }
  }
  return Array.from(byServiceId.values());
}

export function hasRecurringQuantityPrice(service: ScenarioLineService): boolean {
  return service.custom_rate != null || service.default_rate != null;
}

function isFixed(service: ScenarioLineService): boolean {
  return service.configuration.configuration_type === "Fixed";
}

function isUnit(service: ScenarioLineService): boolean {
  return (
    service.configuration.configuration_type === "Fixed" &&
    service.configuration.pricing_basis === "unit"
  );
}

function usageUnitForPool(line: ScenarioLine, serviceId: string | undefined): string {
  const usageConfig = line.services.find(
    (service) =>
      service.service_id === serviceId &&
      service.configuration.configuration_type === "Usage",
  )?.configuration;
  return usageConfig?.configuration_type === "Usage"
    ? usageConfig.unit_of_measure
    : "units";
}

/**
 * A recurring charge bills one service period, so its quantity IS that period.
 * Carried as structure (unit + count) because the screen localizes it; the label
 * below stays only for readers that have no locale (fixtures, comparisons).
 */
function cadencePeriodQuantity(lineCycle: string): ChargePeriodQuantity {
  switch (lineCycle) {
    case "weekly":
      return { unit: "week", count: 1 };
    case "bi-weekly":
      return { unit: "week", count: 2 };
    case "quarterly":
      return { unit: "month", count: 3 };
    case "semi-annually":
      return { unit: "month", count: 6 };
    case "annually":
      return { unit: "month", count: 12 };
    default:
      return { unit: "month", count: 1 };
  }
}

function cadenceQuantityLabel(lineCycle: string): string {
  const { unit, count } = cadencePeriodQuantity(lineCycle);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}
