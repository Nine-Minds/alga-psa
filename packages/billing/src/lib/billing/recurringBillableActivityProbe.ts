import type { Knex } from 'knex';
import { toISODate, toPlainDate } from '@alga-psa/core';
import { commercialTimeEntrySql, isCommercialTimeEntry, type ISO8601String } from '@alga-psa/types';
import {
  ticketProjectAttributionJoin,
  ticketProjectIdExpression,
} from '@alga-psa/shared/billingClients/ticketProjectAttribution';
import {
  ENDED_CONTRACT_PERIOD_HELD,
  ENDED_CONTRACT_PERIOD_LEFT_UNBILLED,
} from '@alga-psa/shared/billingClients/endedContractHoldReasons';
import { lookbackCutoff, type ClaimedServiceWindow } from './lateHourlyTime';
import {
  activeTimeEntryWorkContributors,
  CONTRIBUTED_WORK_ALIAS,
  type TimeEntryWorkContributor,
} from './timeEntryWorkContext';

/**
 * Shared billable-activity predicates and batched probe for recurring hourly
 * and usage service windows.
 *
 * Both `BillingEngine` (hourly and usage loaders) and the due-work list / skip
 * guard call into this module so "has billable activity" and "produces a charge"
 * cannot drift apart.
 */

export const APPROVED_TIME_ENTRY_STATUS = 'APPROVED';
export const RECORDED_USAGE_PERIOD_TOTAL_STATE = 'recorded';
export const BILLED_USAGE_PERIOD_TOTAL_STATE = 'billed';

export type UsageMeasurementMode = 'additive' | 'period_total';

export type UsageProbeServiceStatus =
  | 'billable'
  | 'unreported'
  | 'missing_usage'
  | 'attribution_excluded'
  | 'already_invoiced';

export type RecurringBillableActivityProbeOutcome =
  | 'billable_activity'
  | 'unapproved_billable_time'
  | 'usage_records_missing'
  | 'attribution_excluded'
  | 'already_invoiced'
  | 'no_billable_activity';

export interface UsageTrackingFixtureRow {
  client_id: string;
  service_id: string;
  contract_line_id: string | null;
  invoiced: boolean;
  usage_date: Date | string;
}

export interface UsagePeriodTotalFixtureRow {
  client_id: string;
  client_contract_line_id: string;
  service_id: string;
  lifecycle_state: string;
  period_start: Date | string;
  period_end: Date | string;
}

export interface UsageServiceStatusFixtureParams {
  clientId: string;
  contractLineId: string;
  serviceId: string;
  measurementMode: UsageMeasurementMode;
  isUniquelyAssignable: boolean;
  servicePeriodStart: ISO8601String;
  servicePeriodEndExclusive: ISO8601String;
  usageTrackingRows?: ReadonlyArray<UsageTrackingFixtureRow>;
  usagePeriodTotalRows?: ReadonlyArray<UsagePeriodTotalFixtureRow>;
}

export interface HourlyBillableTimeEligibilityParams {
  tenant: string;
  clientId: string;
  contractLineId: string;
  configuredServiceIds: ReadonlyArray<string>;
  uniquelyAssignableServiceIds: ReadonlyArray<string>;
  fixedPriceProjectIds?: ReadonlyArray<string>;
  pooledTimeExclusionServiceIds?: ReadonlyArray<string>;
  contributed?: boolean;
  contributedWorkItemTypes?: ReadonlyArray<string>;
  contributedWorkAlias?: string;
}

export interface HourlyBillableTimeWindowParams {
  contractLineId: string;
  servicePeriodStartExclusive: ISO8601String;
  servicePeriodEndExclusive: ISO8601String;
  carriedWindows: ReadonlyArray<Pick<ClaimedServiceWindow, 'startInclusive' | 'endExclusive'>>;
}

export interface AdditiveUsageBillableFilterParams {
  tenant: string;
  clientId: string;
  contractLineId: string;
  additiveServiceIds: ReadonlyArray<string>;
  uniquelyAssignableServiceIds: ReadonlyArray<string>;
  servicePeriodStartExclusive: ISO8601String;
  servicePeriodEndExclusive: ISO8601String;
}

export interface PeriodTotalUsageBillableFilterParams {
  tenant: string;
  clientId: string;
  contractLineId: string;
  periodTotalServiceIds: ReadonlyArray<string>;
  servicePeriodStart: ISO8601String;
  servicePeriodEnd: ISO8601String;
}

export interface HourlyTimeEligibilityFixtureRow {
  invoiced: boolean;
  billing_mode?: string | null;
  billable_duration: number;
  approval_status: string | null;
  service_id: string | null;
  contract_line_id: string | null;
  work_item_type: 'ticket' | 'project_task' | string;
  ticket_id?: string | null;
  ticket_client_id?: string | null;
  project_task_id?: string | null;
  project_id?: string | null;
  project_client_id?: string | null;
  contributed_entry_id?: string | null;
  contributed_client_id?: string | null;
  start_time: Date | string;
  end_time: Date | string;
}

export interface ProbeRecurringBillableActivityOptions {
  /**
   * When true, also checks for unapproved billable commercial time inside the
   * window (`approval_status IS NULL OR approval_status <> 'APPROVED'`) and
   * returns `'unapproved_billable_time'` if present without approved activity.
   * Used by `skipRecurringServicePeriod` so pending time is never skipped over.
   */
  checkUnapprovedHourlyTime?: boolean;
}

export interface BillableActivityProbeTarget {
  /** Caller-defined key returned in the result map (e.g. executionIdentityKey or recordId). */
  targetKey: string;
  clientId: string;
  contractLineId: string;
  /** Whether to probe hourly time entries (including carried-forward windows). */
  probeHourly: boolean;
  /** Whether to probe additive usage_tracking and recorded usage_period_totals. */
  probeUsage: boolean;
  /** Inclusive start of the activity/service window (YYYY-MM-DD). */
  servicePeriodStart: ISO8601String;
  /** Exclusive end of the activity/service window (YYYY-MM-DD, half-open). */
  servicePeriodEndExclusive: ISO8601String;
}

/**
 * Applies the canonical eligibility predicates for hourly contract-line time
 * entries onto a Knex query already joined to `tickets`, `project_tasks`,
 * `project_phases`, and `projects`.
 */
export function applyHourlyBillableTimeEligibilityFilters(
  query: Knex.QueryBuilder,
  params: HourlyBillableTimeEligibilityParams,
): Knex.QueryBuilder {
  const {
    tenant,
    clientId,
    contractLineId,
    configuredServiceIds,
    uniquelyAssignableServiceIds,
    fixedPriceProjectIds,
    pooledTimeExclusionServiceIds,
    contributed,
    contributedWorkItemTypes,
    contributedWorkAlias,
  } = params;

  query
    .where({ 'time_entries.tenant': tenant })
    .where('time_entries.invoiced', false)
    .whereRaw(commercialTimeEntrySql('time_entries'))
    .whereIn('time_entries.service_id', [...configuredServiceIds])
    .where('time_entries.billable_duration', '>', 0)
    .where(function matchContractLineAssociation(this: Knex.QueryBuilder) {
      this.where('time_entries.contract_line_id', contractLineId);
      if (uniquelyAssignableServiceIds.length > 0) {
        this.orWhere(function matchUniqueUnassignedService(this: Knex.QueryBuilder) {
          this.whereNull('time_entries.contract_line_id').whereIn(
            'time_entries.service_id',
            [...uniquelyAssignableServiceIds],
          );
        });
      }
    })
    .where(function matchWorkItemShape(this: Knex.QueryBuilder) {
      this.where(function matchProjectTask(this: Knex.QueryBuilder) {
        this.where('time_entries.work_item_type', '=', 'project_task').whereNotNull(
          'project_tasks.task_id',
        );
      }).orWhere(function matchTicket(this: Knex.QueryBuilder) {
        this.where('time_entries.work_item_type', '=', 'ticket').whereNotNull(
          'tickets.ticket_id',
        );
      });
      if (contributed && contributedWorkAlias && contributedWorkItemTypes?.length) {
        this.orWhere(function matchContributedWork(this: Knex.QueryBuilder) {
          this.whereIn('time_entries.work_item_type', [...contributedWorkItemTypes]).whereNotNull(
            `${contributedWorkAlias}.entry_id`,
          );
        });
      }
    })
    .where(function matchClient(this: Knex.QueryBuilder) {
      this.where('projects.client_id', clientId).orWhere('tickets.client_id', clientId);
      if (contributed && contributedWorkAlias) {
        this.orWhere(`${contributedWorkAlias}.client_id`, clientId);
      }
    })
    .where('time_entries.approval_status', APPROVED_TIME_ENTRY_STATUS);

  if (pooledTimeExclusionServiceIds && pooledTimeExclusionServiceIds.length > 0) {
    query.where(function excludePooledTime(this: Knex.QueryBuilder) {
      this.whereNull('time_entries.contract_line_id').orWhereNotIn(
        'time_entries.service_id',
        [...pooledTimeExclusionServiceIds],
      );
    });
  }

  if (fixedPriceProjectIds && fixedPriceProjectIds.length > 0) {
    query.where(function excludeFixedPriceProjects(this: Knex.QueryBuilder) {
      this.whereNull('projects.project_id').orWhereNotIn(
        'projects.project_id',
        [...fixedPriceProjectIds],
      );
    });
  }

  return query;
}

/**
 * Applies the canonical service-window and carried-forward window predicates
 * for hourly contract-line time entries.
 */
export function applyHourlyBillableTimeWindowFilters(
  query: Knex.QueryBuilder,
  params: HourlyBillableTimeWindowParams,
): Knex.QueryBuilder {
  const {
    contractLineId,
    servicePeriodStartExclusive,
    servicePeriodEndExclusive,
    carriedWindows,
  } = params;

  return query.where(function matchWindowOrCarried(this: Knex.QueryBuilder) {
    this.where(function matchCurrentWindow(this: Knex.QueryBuilder) {
      this.where('time_entries.start_time', '>=', servicePeriodStartExclusive).where(
        'time_entries.end_time',
        '<',
        servicePeriodEndExclusive,
      );
    });
    for (const window of carriedWindows) {
      // Carried time is only the line's own assigned time.
      this.orWhere(function matchCarriedWindow(this: Knex.QueryBuilder) {
        this.where('time_entries.contract_line_id', contractLineId)
          .where('time_entries.start_time', '>=', window.startInclusive)
          .where('time_entries.start_time', '<', window.endExclusive);
      });
    }
  });
}

/**
 * Applies the canonical eligibility predicates for additive `usage_tracking`
 * rows on a contract line.
 */
export function applyAdditiveUsageBillableFilters(
  query: Knex.QueryBuilder,
  params: AdditiveUsageBillableFilterParams,
): Knex.QueryBuilder {
  const {
    tenant,
    clientId,
    contractLineId,
    additiveServiceIds,
    uniquelyAssignableServiceIds,
    servicePeriodStartExclusive,
    servicePeriodEndExclusive,
  } = params;

  return query
    .where({
      'usage_tracking.client_id': clientId,
      'usage_tracking.tenant': tenant,
      'usage_tracking.invoiced': false,
    })
    .whereIn('usage_tracking.service_id', [...additiveServiceIds])
    .where('usage_tracking.usage_date', '>=', servicePeriodStartExclusive)
    .where('usage_tracking.usage_date', '<', servicePeriodEndExclusive)
    .where(function matchUsageContractLine(this: Knex.QueryBuilder) {
      this.where('usage_tracking.contract_line_id', contractLineId);
      if (uniquelyAssignableServiceIds.length > 0) {
        this.orWhere(function matchUniqueUnassignedUsage(this: Knex.QueryBuilder) {
          this.whereNull('usage_tracking.contract_line_id').whereIn(
            'usage_tracking.service_id',
            [...uniquelyAssignableServiceIds],
          );
        });
      }
    });
}

/**
 * Applies the canonical eligibility predicates for period-total
 * `usage_period_totals` rows on a contract line.
 */
export function applyPeriodTotalUsageBillableFilters(
  query: Knex.QueryBuilder,
  params: PeriodTotalUsageBillableFilterParams,
): Knex.QueryBuilder {
  return query
    .where({
      'upt.tenant': params.tenant,
      'upt.client_id': params.clientId,
      'upt.client_contract_line_id': params.contractLineId,
      'upt.lifecycle_state': RECORDED_USAGE_PERIOD_TOTAL_STATE,
    })
    .whereIn('upt.service_id', [...params.periodTotalServiceIds])
    .where('upt.period_start', '=', params.servicePeriodStart)
    .where('upt.period_end', '=', params.servicePeriodEnd);
}

function toTimestampMs(value: Date | string): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  // Date-only ISO strings (YYYY-MM-DD) are interpreted at UTC midnight.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return Date.parse(`${value}T00:00:00.000Z`);
  }
  return Date.parse(value);
}

/**
 * Pure predicate matching the exact SQL eligibility criteria applied by
 * `applyHourlyBillableTimeEligibilityFilters` + `applyHourlyBillableTimeWindowFilters`.
 */
export function isHourlyTimeEntryEligibleForWindow(
  entry: HourlyTimeEligibilityFixtureRow,
  params: Omit<HourlyBillableTimeEligibilityParams, 'tenant'> & HourlyBillableTimeWindowParams,
): boolean {
  if (entry.invoiced) return false;
  if (!isCommercialTimeEntry(entry)) return false;
  if (!(Number(entry.billable_duration) > 0)) return false;
  if (entry.approval_status !== APPROVED_TIME_ENTRY_STATUS) return false;
  if (!entry.service_id || !params.configuredServiceIds.includes(entry.service_id)) return false;

  const lineMatch =
    entry.contract_line_id === params.contractLineId ||
    (entry.contract_line_id == null &&
      params.uniquelyAssignableServiceIds.includes(entry.service_id));
  if (!lineMatch) return false;

  const validWorkItem =
    (entry.work_item_type === 'project_task' && Boolean(entry.project_task_id)) ||
    (entry.work_item_type === 'ticket' && Boolean(entry.ticket_id)) ||
    (Boolean(params.contributed) &&
      Boolean(params.contributedWorkItemTypes?.includes(entry.work_item_type)) &&
      Boolean(entry.contributed_entry_id));
  if (!validWorkItem) return false;

  const clientMatch =
    entry.project_client_id === params.clientId ||
    entry.ticket_client_id === params.clientId ||
    (Boolean(params.contributed) && entry.contributed_client_id === params.clientId);
  if (!clientMatch) return false;

  if (
    params.pooledTimeExclusionServiceIds?.length &&
    entry.contract_line_id != null &&
    params.pooledTimeExclusionServiceIds.includes(entry.service_id)
  ) {
    return false;
  }

  if (
    params.fixedPriceProjectIds?.length &&
    entry.project_id != null &&
    params.fixedPriceProjectIds.includes(entry.project_id)
  ) {
    return false;
  }

  const startMs = toTimestampMs(entry.start_time);
  const endMs = toTimestampMs(entry.end_time);
  const periodStartMs = toTimestampMs(params.servicePeriodStartExclusive);
  const periodEndMs = toTimestampMs(params.servicePeriodEndExclusive);

  const inCurrentWindow = startMs >= periodStartMs && endMs < periodEndMs;
  if (inCurrentWindow) return true;

  if (entry.contract_line_id === params.contractLineId) {
    for (const window of params.carriedWindows) {
      const winStartMs = toTimestampMs(window.startInclusive);
      const winEndMs = toTimestampMs(window.endExclusive);
      if (startMs >= winStartMs && startMs < winEndMs) {
        return true;
      }
    }
  }

  return false;
}

function normalizeDateOnly(value: Date | ISO8601String): ISO8601String {
  if (value instanceof Date) {
    return toISODate(toPlainDate(value.toISOString().slice(0, 10)));
  }
  return toISODate(toPlainDate(String(value).slice(0, 10)));
}

/**
 * Mirrors `BillingEngine.loadUsageBasedObligation` (lines 6573–6580):
 * - System-managed default contracts are attribution-only catch-alls and never
 *   carry authored usage commitments.
 * - Explicit `Usage` service configs (with a `contract_line_service_usage_config`
 *   row) define the usage-billed services when present.
 * - Otherwise, only `contract_line_type === 'Usage'` lines fall back to
 *   `contract_line_services`.
 */
export function resolveUsageBilledServiceIds(params: {
  isSystemManagedDefault?: boolean | null;
  contractLineType?: string | null;
  explicitUsageConfigServiceIds: ReadonlyArray<string>;
  lineServiceIds: ReadonlyArray<string>;
}): string[] {
  if (params.isSystemManagedDefault === true) {
    return [];
  }
  if (params.explicitUsageConfigServiceIds.length > 0) {
    return Array.from(new Set(params.explicitUsageConfigServiceIds));
  }
  if (params.contractLineType === 'Usage') {
    return Array.from(new Set(params.lineServiceIds));
  }
  return [];
}

/**
 * Pure predicate matching the per-service classification in both
 * `BillingEngine.loadUsageBasedObligation` (lines 6613–7061) and the SQL
 * `usage_service_statuses` CTE in `probeRecurringBillableActivity`.
 */
export function classifyUsageServicePeriodStatus(
  params: UsageServiceStatusFixtureParams,
): UsageProbeServiceStatus {
  const periodStart = normalizeDateOnly(params.servicePeriodStart);
  const periodEndExclusive = normalizeDateOnly(params.servicePeriodEndExclusive);
  const periodEndInclusive = toISODate(
    toPlainDate(periodEndExclusive).subtract({ days: 1 }),
  );

  if (params.measurementMode === 'period_total') {
    const matchingTotals = (params.usagePeriodTotalRows ?? []).filter(
      (row) =>
        row.client_id === params.clientId &&
        row.client_contract_line_id === params.contractLineId &&
        row.service_id === params.serviceId &&
        normalizeDateOnly(row.period_start) === periodStart &&
        normalizeDateOnly(row.period_end) === periodEndInclusive,
    );
    if (matchingTotals.some((row) => row.lifecycle_state === RECORDED_USAGE_PERIOD_TOTAL_STATE)) {
      return 'billable';
    }
    if (matchingTotals.some((row) => row.lifecycle_state === BILLED_USAGE_PERIOD_TOTAL_STATE)) {
      return 'already_invoiced';
    }
    return 'unreported';
  }

  const periodStartMs = toTimestampMs(periodStart);
  const periodEndExclusiveMs = toTimestampMs(periodEndExclusive);
  const matchingTracking = (params.usageTrackingRows ?? []).filter((row) => {
    if (row.client_id !== params.clientId || row.service_id !== params.serviceId) {
      return false;
    }
    const usageMs = toTimestampMs(row.usage_date);
    return usageMs >= periodStartMs && usageMs < periodEndExclusiveMs;
  });

  const matchesLine = (row: UsageTrackingFixtureRow): boolean =>
    row.contract_line_id === params.contractLineId ||
    (row.contract_line_id == null && params.isUniquelyAssignable);

  if (matchingTracking.some((row) => !row.invoiced && matchesLine(row))) {
    return 'billable';
  }
  if (
    !params.isUniquelyAssignable &&
    matchingTracking.some((row) => !row.invoiced && row.contract_line_id == null)
  ) {
    return 'attribution_excluded';
  }
  if (matchingTracking.some((row) => row.invoiced && matchesLine(row))) {
    return 'already_invoiced';
  }
  return 'missing_usage';
}

/**
 * Rolls per-target hourly presence and per-service usage statuses up to the
 * canonical probe outcome, mirroring `BillingEngine.calculateBilling`
 * (lines 2184–2230): `no_billable_activity` is emitted ONLY when there is no
 * billable activity AND no usage service statuses exist.
 */
export function classifyRecurringBillableActivityOutcome(input: {
  hasHourlyBillableActivity: boolean;
  hasUnapprovedHourlyTime?: boolean;
  usageServiceStatuses: ReadonlyArray<UsageProbeServiceStatus>;
}): RecurringBillableActivityProbeOutcome {
  if (
    input.hasHourlyBillableActivity ||
    input.usageServiceStatuses.includes('billable')
  ) {
    return 'billable_activity';
  }
  if (input.hasUnapprovedHourlyTime) {
    return 'unapproved_billable_time';
  }
  if (
    input.usageServiceStatuses.some(
      (status) => status === 'unreported' || status === 'missing_usage',
    )
  ) {
    return 'usage_records_missing';
  }
  if (input.usageServiceStatuses.includes('attribution_excluded')) {
    return 'attribution_excluded';
  }
  if (input.usageServiceStatuses.includes('already_invoiced')) {
    return 'already_invoiced';
  }
  return 'no_billable_activity';
}

export function isProbeOutcomeNoBillableActivity(
  outcome: RecurringBillableActivityProbeOutcome | undefined,
): boolean {
  return outcome === 'no_billable_activity';
}

function parseUsageServiceStatuses(value: unknown): UsageProbeServiceStatus[] {
  const rawItems = Array.isArray(value)
    ? value
    : typeof value === 'string' && value.startsWith('{') && value.endsWith('}')
      ? value.slice(1, -1).split(',').filter(Boolean)
      : [];
  return rawItems.filter(
    (item): item is UsageProbeServiceStatus =>
      item === 'billable' ||
      item === 'unreported' ||
      item === 'missing_usage' ||
      item === 'attribution_excluded' ||
      item === 'already_invoiced',
  );
}

/**
 * Probes a batch of `(contractLineId, serviceWindow)` pairs in a **single SQL
 * query** to classify each target's recurring billable-activity outcome in
 * parity with `BillingEngine`:
 * - `'billable_activity'`: approved uninvoiced billable time (including carried
 *   windows from billed or skipped periods within lookback) or recorded usage.
 * - `'usage_records_missing'`: configured usage service(s) are `unreported`
 *   (`period_total`) or `missing_usage` (`additive`) — matches `BillingEngine`'s
 *   `USAGE_RECORDS_MISSING`, never `NO_BILLABLE_ACTIVITY`.
 * - `'attribution_excluded'`: ambiguous unassigned additive `usage_tracking`
 *   exists for a shared service — never `NO_BILLABLE_ACTIVITY`.
 * - `'already_invoiced'`: usage evidence exists as already billed/invoiced —
 *   never `NO_BILLABLE_ACTIVITY`.
 * - `'no_billable_activity'`: matches `BillingEngine`'s `NO_BILLABLE_ACTIVITY`
 *   (`charges.length === 0 && usageServicePeriodStatuses.length === 0`).
 *
 * When called against an in-memory unit-test Knex stub that does not execute
 * raw SQL, returns an empty map so callers fall back safely without throwing.
 */
function buildHourlyTimeExistsSubquery(params: {
  tenant: string;
  mode: 'approved' | 'unapproved';
  contributors: readonly TimeEntryWorkContributor[];
}): { sql: string; bindings: unknown[] } {
  const { tenant, mode, contributors } = params;
  const bindings: unknown[] = [];

  const contributedParts = contributors.map((contributor) => contributor.fragment(tenant));
  const contributedWorkItemTypes = contributors.flatMap((contributor) => [...contributor.workItemTypes]);
  const hasContributors = contributedParts.length > 0;
  const hasContributedWorkTypes = hasContributors && contributedWorkItemTypes.length > 0;

  let contributedJoinSql = '';
  const contributedJoinBindings: unknown[] = [];
  if (hasContributors) {
    const unionSql = contributedParts.map((part) => part.sql).join(' UNION ALL ');
    contributedJoinSql = `
          LEFT JOIN (${unionSql}) AS ${CONTRIBUTED_WORK_ALIAS}
            ON ${CONTRIBUTED_WORK_ALIAS}.tenant = te.tenant
           AND ${CONTRIBUTED_WORK_ALIAS}.entry_id = te.entry_id`;
    for (const part of contributedParts) {
      contributedJoinBindings.push(...part.bindings);
    }
  }

  // Bindings in exact `?` order:
  // 1..4: project_tasks, project_phases, projects, tickets
  bindings.push(tenant, tenant, tenant, tenant);
  // 5..: contributed join bindings (empty when contributors.length === 0)
  bindings.push(...contributedJoinBindings);
  // next: te.tenant
  bindings.push(tenant);
  // next (optional): contributed work_item_type array
  let contributedWorkPredicateSql = '';
  if (hasContributedWorkTypes) {
    contributedWorkPredicateSql = `
              OR (te.work_item_type = ANY(?::text[]) AND ${CONTRIBUTED_WORK_ALIAS}.entry_id IS NOT NULL)`;
    bindings.push(contributedWorkItemTypes);
  }

  const contributedClientPredicateSql = hasContributors
    ? ` OR ${CONTRIBUTED_WORK_ALIAS}.client_id = t.client_id`
    : '';

  const approvalPredicateSql =
    mode === 'approved'
      ? `te.approval_status = '${APPROVED_TIME_ENTRY_STATUS}'`
      : `(te.approval_status IS NULL OR te.approval_status <> '${APPROVED_TIME_ENTRY_STATUS}')`;

  const windowPredicateSql =
    mode === 'approved'
      ? `(
              (te.start_time >= t.period_start AND te.end_time < t.period_end_exclusive)
              OR (
                te.contract_line_id = t.contract_line_id
                AND EXISTS (
                  SELECT 1
                  FROM carried_windows cw
                  WHERE cw.target_key = t.target_key
                    AND te.start_time >= cw.win_start
                    AND te.start_time < cw.win_end
                )
              )
            )`
      : `(te.start_time >= t.period_start AND te.end_time < t.period_end_exclusive)`;

  const sql = `
        t.probe_hourly AND EXISTS (
          SELECT 1
          FROM time_entries te
          ${ticketProjectAttributionJoin('te')}
          LEFT JOIN project_tasks pt
            ON pt.tenant = ?
           AND te.work_item_id = pt.task_id
          LEFT JOIN project_phases pp
            ON pp.tenant = ?
           AND pt.phase_id = pp.phase_id
          LEFT JOIN projects proj
            ON proj.tenant = ?
           AND ${ticketProjectIdExpression('pp')} = proj.project_id
          LEFT JOIN tickets tk
            ON tk.tenant = ?
           AND te.work_item_id = tk.ticket_id${contributedJoinSql}
          WHERE te.tenant = ?
            AND te.invoiced = false
            AND ${commercialTimeEntrySql('te')}
            AND te.billable_duration > 0
            AND ${approvalPredicateSql}
            AND EXISTS (
              SELECT 1
              FROM hourly_line_services hls
              WHERE hls.contract_line_id = t.contract_line_id
                AND hls.service_id = te.service_id
            )
            AND (
              te.contract_line_id = t.contract_line_id
              OR (
                te.contract_line_id IS NULL
                AND EXISTS (
                  SELECT 1
                  FROM unique_line_services uls
                  WHERE uls.target_key = t.target_key
                    AND uls.service_id = te.service_id
                )
              )
            )
            AND (
              (te.work_item_type = 'project_task' AND pt.task_id IS NOT NULL)
              OR (te.work_item_type = 'ticket' AND tk.ticket_id IS NOT NULL)${contributedWorkPredicateSql}
            )
            AND (proj.client_id = t.client_id OR tk.client_id = t.client_id${contributedClientPredicateSql})
            AND (
              proj.project_id IS NULL
              OR proj.project_id NOT IN (SELECT project_id FROM fixed_price_projects)
            )
            AND ${windowPredicateSql}
        )`;

  return { sql, bindings };
}

export async function probeRecurringBillableActivity(
  knex: Knex,
  tenant: string,
  targets: ReadonlyArray<BillableActivityProbeTarget>,
  options?: ProbeRecurringBillableActivityOptions,
): Promise<Map<string, RecurringBillableActivityProbeOutcome>> {
  const results = new Map<string, RecurringBillableActivityProbeOutcome>();
  const activeTargets = targets.filter(
    (target) => target.probeHourly || target.probeUsage,
  );
  if (activeTargets.length === 0) {
    return results;
  }

  const checkUnapprovedHourlyTime = options?.checkUnapprovedHourlyTime === true;
  const contributors = activeTargets.some((target) => target.probeHourly)
    ? await activeTimeEntryWorkContributors(tenant)
    : [];

  const payload = activeTargets.map((target) => {
    const periodStart = normalizeDateOnly(target.servicePeriodStart);
    const periodEndExclusive = normalizeDateOnly(target.servicePeriodEndExclusive);
    const periodEndInclusive = toISODate(
      toPlainDate(periodEndExclusive).subtract({ days: 1 }),
    );
    return {
      target_key: target.targetKey,
      client_id: target.clientId,
      contract_line_id: target.contractLineId,
      probe_hourly: target.probeHourly,
      probe_usage: target.probeUsage,
      period_start: periodStart,
      period_end_exclusive: periodEndExclusive,
      period_end_inclusive: periodEndInclusive,
      lookback_cutoff: lookbackCutoff(periodEndExclusive),
    };
  });

  const approvedHourlySubquery = buildHourlyTimeExistsSubquery({
    tenant,
    mode: 'approved',
    contributors,
  });
  const unapprovedHourlySubquery = checkUnapprovedHourlyTime
    ? buildHourlyTimeExistsSubquery({
        tenant,
        mode: 'unapproved',
        contributors,
      })
    : null;

  const sql = `
    WITH targets AS (
      SELECT
        t.target_key,
        t.client_id::uuid AS client_id,
        t.contract_line_id::uuid AS contract_line_id,
        t.probe_hourly,
        t.probe_usage,
        t.period_start::date AS period_start,
        t.period_end_exclusive::date AS period_end_exclusive,
        t.period_end_inclusive::date AS period_end_inclusive,
        t.lookback_cutoff::date AS lookback_cutoff
      FROM jsonb_to_recordset(?::jsonb) AS t(
        target_key text,
        client_id text,
        contract_line_id text,
        probe_hourly boolean,
        probe_usage boolean,
        period_start text,
        period_end_exclusive text,
        period_end_inclusive text,
        lookback_cutoff text
      )
    ),
    hourly_line_services AS (
      SELECT t.contract_line_id, clsc.service_id
      FROM (SELECT DISTINCT contract_line_id FROM targets WHERE probe_hourly) t
      JOIN contract_line_service_configuration clsc
        ON clsc.tenant = ?
       AND clsc.contract_line_id = t.contract_line_id
       AND clsc.configuration_type = 'Hourly'
      JOIN contract_line_services cls
        ON cls.tenant = ?
       AND cls.contract_line_id = clsc.contract_line_id
       AND cls.service_id = clsc.service_id
      UNION
      SELECT t.contract_line_id, cls.service_id
      FROM (SELECT DISTINCT contract_line_id FROM targets WHERE probe_hourly) t
      JOIN contract_line_services cls
        ON cls.tenant = ?
       AND cls.contract_line_id = t.contract_line_id
      WHERE NOT EXISTS (
        SELECT 1
        FROM contract_line_service_configuration clsc
        JOIN contract_line_services cls2
          ON cls2.tenant = ?
         AND cls2.contract_line_id = clsc.contract_line_id
         AND cls2.service_id = clsc.service_id
        WHERE clsc.tenant = ?
          AND clsc.contract_line_id = t.contract_line_id
          AND clsc.configuration_type = 'Hourly'
      )
    ),
    usage_line_services AS (
      SELECT
        t.target_key,
        t.client_id,
        t.contract_line_id,
        t.period_start,
        t.period_end_exclusive,
        t.period_end_inclusive,
        clsc.service_id,
        CASE
          WHEN COALESCE(
            (
              SELECT umr.measurement_mode
              FROM usage_measurement_revisions umr
              WHERE umr.tenant = ?
                AND umr.config_id = clsc.config_id
                AND umr.effective_period_start <= t.period_start
              ORDER BY umr.effective_period_start DESC
              LIMIT 1
            ),
            clsu.measurement_mode,
            'additive'
          ) = 'period_total' THEN 'period_total'
          ELSE 'additive'
        END AS measurement_mode
      FROM targets t
      JOIN contract_lines cl
        ON cl.tenant = ?
       AND cl.contract_line_id = t.contract_line_id
      JOIN contracts c
        ON c.tenant = ?
       AND c.contract_id = cl.contract_id
       AND COALESCE(c.is_system_managed_default, false) = false
      JOIN contract_line_service_configuration clsc
        ON clsc.tenant = ?
       AND clsc.contract_line_id = t.contract_line_id
       AND clsc.configuration_type = 'Usage'
      JOIN contract_line_services cls
        ON cls.tenant = ?
       AND cls.contract_line_id = clsc.contract_line_id
       AND cls.service_id = clsc.service_id
      JOIN contract_line_service_usage_config clsu
        ON clsu.tenant = ?
       AND clsu.config_id = clsc.config_id
      WHERE t.probe_usage
      UNION
      SELECT
        t.target_key,
        t.client_id,
        t.contract_line_id,
        t.period_start,
        t.period_end_exclusive,
        t.period_end_inclusive,
        cls.service_id,
        'additive' AS measurement_mode
      FROM targets t
      JOIN contract_lines cl
        ON cl.tenant = ?
       AND cl.contract_line_id = t.contract_line_id
       AND cl.contract_line_type = 'Usage'
      JOIN contracts c
        ON c.tenant = ?
       AND c.contract_id = cl.contract_id
       AND COALESCE(c.is_system_managed_default, false) = false
      JOIN contract_line_services cls
        ON cls.tenant = ?
       AND cls.contract_line_id = t.contract_line_id
      WHERE t.probe_usage
        AND NOT EXISTS (
          SELECT 1
          FROM contract_line_service_configuration clsc
          JOIN contract_line_services cls2
            ON cls2.tenant = ?
           AND cls2.contract_line_id = clsc.contract_line_id
           AND cls2.service_id = clsc.service_id
          JOIN contract_line_service_usage_config clsu
            ON clsu.tenant = ?
           AND clsu.config_id = clsc.config_id
          WHERE clsc.tenant = ?
            AND clsc.contract_line_id = t.contract_line_id
            AND clsc.configuration_type = 'Usage'
        )
    ),
    unique_line_services AS (
      SELECT
        t.target_key,
        cls.service_id
      FROM targets t
      JOIN client_contracts cc
        ON cc.tenant = ?
       AND cc.client_id = t.client_id
       AND cc.start_date < t.period_end_exclusive
       AND (cc.end_date IS NULL OR cc.end_date >= t.period_start)
      JOIN contracts c
        ON c.tenant = ?
       AND c.contract_id = cc.contract_id
      JOIN contract_lines cl
        ON cl.tenant = ?
       AND cl.contract_id = c.contract_id
       AND cl.is_active = true
      JOIN contract_line_services cls
        ON cls.tenant = ?
       AND cls.contract_line_id = cl.contract_line_id
      GROUP BY t.target_key, t.contract_line_id, cls.service_id
      HAVING COUNT(DISTINCT cl.contract_line_id) = 1
         AND MIN(cl.contract_line_id::text) = t.contract_line_id::text
    ),
    usage_service_statuses AS (
      SELECT
        u.target_key,
        u.service_id,
        CASE
          WHEN u.measurement_mode = 'period_total' THEN
            CASE
              WHEN EXISTS (
                SELECT 1
                FROM usage_period_totals upt
                WHERE upt.tenant = ?
                  AND upt.client_id = u.client_id
                  AND upt.client_contract_line_id = u.contract_line_id
                  AND upt.service_id = u.service_id
                  AND upt.lifecycle_state = '${RECORDED_USAGE_PERIOD_TOTAL_STATE}'
                  AND upt.period_start = u.period_start
                  AND upt.period_end = u.period_end_inclusive
              ) THEN 'billable'
              WHEN EXISTS (
                SELECT 1
                FROM usage_period_totals upt
                WHERE upt.tenant = ?
                  AND upt.client_id = u.client_id
                  AND upt.client_contract_line_id = u.contract_line_id
                  AND upt.service_id = u.service_id
                  AND upt.lifecycle_state = '${BILLED_USAGE_PERIOD_TOTAL_STATE}'
                  AND upt.period_start = u.period_start
                  AND upt.period_end = u.period_end_inclusive
              ) THEN 'already_invoiced'
              ELSE 'unreported'
            END
          ELSE
            CASE
              WHEN EXISTS (
                SELECT 1
                FROM usage_tracking ut
                WHERE ut.tenant = ?
                  AND ut.client_id = u.client_id
                  AND ut.invoiced = false
                  AND ut.service_id = u.service_id
                  AND ut.usage_date >= u.period_start
                  AND ut.usage_date < u.period_end_exclusive
                  AND (
                    ut.contract_line_id = u.contract_line_id
                    OR (
                      ut.contract_line_id IS NULL
                      AND EXISTS (
                        SELECT 1
                        FROM unique_line_services uls
                        WHERE uls.target_key = u.target_key
                          AND uls.service_id = u.service_id
                      )
                    )
                  )
              ) THEN 'billable'
              WHEN NOT EXISTS (
                SELECT 1
                FROM unique_line_services uls
                WHERE uls.target_key = u.target_key
                  AND uls.service_id = u.service_id
              )
              AND EXISTS (
                SELECT 1
                FROM usage_tracking ut
                WHERE ut.tenant = ?
                  AND ut.client_id = u.client_id
                  AND ut.invoiced = false
                  AND ut.contract_line_id IS NULL
                  AND ut.service_id = u.service_id
                  AND ut.usage_date >= u.period_start
                  AND ut.usage_date < u.period_end_exclusive
              ) THEN 'attribution_excluded'
              WHEN EXISTS (
                SELECT 1
                FROM usage_tracking ut
                WHERE ut.tenant = ?
                  AND ut.client_id = u.client_id
                  AND ut.invoiced = true
                  AND ut.service_id = u.service_id
                  AND ut.usage_date >= u.period_start
                  AND ut.usage_date < u.period_end_exclusive
                  AND (
                    ut.contract_line_id = u.contract_line_id
                    OR (
                      ut.contract_line_id IS NULL
                      AND EXISTS (
                        SELECT 1
                        FROM unique_line_services uls
                        WHERE uls.target_key = u.target_key
                          AND uls.service_id = u.service_id
                      )
                    )
                  )
              ) THEN 'already_invoiced'
              ELSE 'missing_usage'
            END
        END AS service_status
      FROM usage_line_services u
    ),
    carried_windows AS (
      SELECT
        t.target_key,
        GREATEST(COALESCE(rsp.activity_window_start, rsp.service_period_start)::date, t.lookback_cutoff) AS win_start,
        LEAST(COALESCE(rsp.activity_window_end, rsp.service_period_end)::date, t.period_start) AS win_end
      FROM targets t
      JOIN recurring_service_periods rsp
        ON rsp.tenant = ?
       AND rsp.obligation_id = t.contract_line_id
      LEFT JOIN invoices i
        ON i.tenant = ?
       AND i.invoice_id = rsp.invoice_id
      WHERE t.probe_hourly
        AND rsp.lifecycle_state NOT IN ('superseded', 'archived')
        AND (rsp.lifecycle_state = 'skipped' OR i.invoice_id IS NOT NULL)
        AND NOT (rsp.lifecycle_state = 'skipped' AND COALESCE(rsp.reason_code, '') IN
          ('${ENDED_CONTRACT_PERIOD_HELD}', '${ENDED_CONTRACT_PERIOD_LEFT_UNBILLED}'))
        AND GREATEST(COALESCE(rsp.activity_window_start, rsp.service_period_start)::date, t.lookback_cutoff)
          < LEAST(COALESCE(rsp.activity_window_end, rsp.service_period_end)::date, t.period_start)
    ),
    fixed_price_projects AS (
      SELECT DISTINCT pbc.project_id
      FROM project_billing_configs pbc
      JOIN projects p
        ON p.tenant = ?
       AND p.project_id = pbc.project_id
      WHERE pbc.tenant = ?
        AND pbc.billing_model = 'fixed_price'
        AND p.client_id IN (SELECT client_id FROM targets WHERE probe_hourly)
    )
    SELECT
      t.target_key,
      (${approvedHourlySubquery.sql}
      ) AS has_hourly_billable_activity,
      ${unapprovedHourlySubquery ? `(${unapprovedHourlySubquery.sql}
      )` : 'false'} AS has_unapproved_hourly_time,
      COALESCE(
        (
          SELECT array_agg(uss.service_status)
          FROM usage_service_statuses uss
          WHERE uss.target_key = t.target_key
        ),
        ARRAY[]::text[]
      ) AS usage_service_statuses
    FROM targets t
  `;

  // Count the `?` placeholders in exact CTE + SELECT order:
  // 1: jsonb_to_recordset payload
  // 2..6: hourly_line_services (5 tenant params)
  // 7..18: usage_line_services (12 tenant params: 6 explicit + 6 fallback)
  // 19..22: unique_line_services (4 tenant params)
  // 23..27: usage_service_statuses (5 tenant params)
  // 28..29: carried_windows (2 tenant params)
  // 30..31: fixed_price_projects (2 tenant params)
  // next: approvedHourlySubquery.bindings
  // next (optional): unapprovedHourlySubquery.bindings
  const bindings: unknown[] = [
    JSON.stringify(payload),
    tenant, tenant, tenant, tenant, tenant,
    tenant, tenant, tenant, tenant, tenant, tenant,
    tenant, tenant, tenant, tenant, tenant, tenant,
    tenant, tenant, tenant, tenant,
    tenant, tenant, tenant, tenant, tenant,
    tenant, tenant,
    tenant, tenant,
    ...approvedHourlySubquery.bindings,
    ...(unapprovedHourlySubquery ? unapprovedHourlySubquery.bindings : []),
  ];

  const rawResult = await knex.raw(sql, bindings);
  const rows = (
    rawResult as {
      rows?: Array<{
        target_key: string;
        has_hourly_billable_activity: boolean;
        has_unapproved_hourly_time?: boolean;
        usage_service_statuses: unknown;
      }>;
    } | null
  )?.rows;
  if (!Array.isArray(rows)) {
    return results;
  }

  for (const row of rows) {
    results.set(
      row.target_key,
      classifyRecurringBillableActivityOutcome({
        hasHourlyBillableActivity: Boolean(row.has_hourly_billable_activity),
        hasUnapprovedHourlyTime: Boolean(row.has_unapproved_hourly_time),
        usageServiceStatuses: parseUsageServiceStatuses(row.usage_service_statuses),
      }),
    );
  }
  return results;
}
