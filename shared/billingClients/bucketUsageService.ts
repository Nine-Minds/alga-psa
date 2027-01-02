/*
 * CANONICAL shared bucket-usage service. This is the single source of truth for
 * resolving a client's active bucket contract line, its billing period, and the
 * pool a draw depletes. Do NOT fork or re-implement this logic elsewhere — call
 * these exports from `@alga-psa/shared/billingClients/bucketUsageService`
 * (`resolveBucketDraw`, `findOrCreateCurrentBucketUsageRecord`,
 * `updateBucketUsageMinutes`, `reconcileBucketUsageRecord`) instead.
 *
 * Contract-line ownership resolves through:
 *   client_contracts (cc) -> contracts (ct) -> contract_lines (cl)
 * The old `client_contract_lines` / `client_contract_services` join tables were
 * DROPPED in the contract-lines migration. If you find yourself typing either
 * name in a runtime query, you are on the wrong path — use the join above.
 *
 * Pool cardinality (weighted-burn model):
 *   contract_line_buckets         — a line owns 0..n pools; a pool is
 *                                   member-scoped or a line catch-all
 *                                   (covers_all_services, at most one per line).
 *   contract_line_bucket_services — a service belongs to at most one pool per
 *                                   line (UNIQUE (tenant, contract_line_id,
 *                                   service_id)), carrying its burn_multiplier.
 *   bucket_usage                   — keyed by (tenant, bucket_id, period_start);
 *                                   client_id / contract_line_id /
 *                                   service_catalog_id are denormalized
 *                                   reporting context only.
 *
 * Draw resolution for an entry (client, service, date):
 *   explicit membership on any line bucket wins, else the line's catch-all
 *   bucket, else no bucket — plain hourly billing as today. A catch-all
 *   bucket's member rows are multiplier overrides; non-members burn at 1x. A
 *   catch-all bucket only covers the services configured on ITS line
 *   (`contract_line_service_configuration`) — it never hijacks a service the
 *   line does not offer, even if another line of the same client pools it.
 *
 * Weighted minutes are the single unit of account: per-member burn_multiplier
 * plus an optional after-hours schedule rule, combined max-wins (never
 * compounded) by `computeWeightedMinutes` in `./weightedBurn`.
 */
import { inEffectForPeriod } from './repairCutover';
import { preservesMembershipPoolScope } from './contractLineServiceConfigPolicy';
import { Knex } from 'knex';
import { Temporal } from '@js-temporal/polyfill';
import { commercialTimeEntrySql } from '@alga-psa/types';
import type { BillingCycleType, ISO8601String, IClientContractLine } from '@alga-psa/types';
import { createTenantKnex, tenantDb } from '@alga-psa/db'; // Assuming needed if trx doesn't carry tenant context reliably
import { toPlainDate, toISODate, toCalendarDateString } from '@alga-psa/core';
import { BucketUsageError } from './bucketUsageErrors';
import { canonicalCadenceName, effectiveBillingCadence } from './clientCadenceFrequencyRule';
import { getBillingPeriodForDate, normalizeAnchorSettingsForCycle } from './billingCycleAnchors';
import { dbDateObjectToDateOnly } from './dbDateOnly';
import { loadLineCycleOverrides } from './billingProfileCadence';
import { resolveRecurringLineSchedule } from './recurringLineSchedule';
import {
    computeWeightedMinutes,
    type AfterHoursRule,
} from './weightedBurn';
import type { BusinessHoursScheduleInput } from '../lib/businessHours/businessHoursSegmentation';

// Define IBucketUsage locally for now, aligning with the rekeyed schema.
interface IBucketUsage {
    usage_id: string;
    tenant: string;
    client_id: string;
    contract_line_id: string;
    service_catalog_id: string;
    bucket_id: string;
    period_start: ISO8601String;
    period_end: ISO8601String;
    minutes_used: number;
    overage_minutes: number;
    rolled_over_minutes: number;
}

type DbNumeric = number | string | null | undefined;

/**
 * Resolve the tenant for a bucket operation.
 *
 * `explicitTenant` wins when supplied (multi-tenant workers must pass it rather
 * than mutate the shared transaction config). Otherwise fall back to the
 * transaction's tenant context, then to `createTenantKnex()`.
 */
async function resolveTenant(
    trx: Knex.Transaction,
    explicitTenant?: string | null
): Promise<string> {
    if (explicitTenant) {
        return explicitTenant;
    }
    const resolved = trx.client?.config?.tenant || (await createTenantKnex()).tenant;
    if (!resolved) {
        throw new Error("Tenant context could not be determined for bucket usage operation.");
    }
    return resolved;
}

function toBucketNumber(value: DbNumeric, fieldName: string): number {
    const normalized = value == null ? 0 : Number(value);
    if (!Number.isFinite(normalized)) {
        throw new Error(`Invalid numeric value for ${fieldName}: ${String(value)}`);
    }

    return normalized;
}

/**
 * Keep a time-entry query to the billed client's own time. `time_entries` has
 * no client column: an entry belongs to the client of its work item (ticket,
 * project task or interaction), and only entries whose work item resolves to
 * `clientId` are kept. This is the inclusion rule `computePoolContributionsByService`
 * has always used; the repair paths share it so they count the same time.
 * Tenant is in every subquery.
 */
export function includeOnlyClientTimeEntries<T extends Knex.QueryBuilder>(
    db: ReturnType<typeof tenantDb>,
    query: T,
    clientId: string,
): T {
    const interactions = db.table('interactions').select('interaction_id').where('client_id', clientId);
    const tickets = db.table('tickets').select('ticket_id').where('client_id', clientId);
    const tasks = db.table('project_tasks as task').select('task.task_id');
    db.tenantJoin(tasks, 'project_phases as phase', 'task.phase_id', 'phase.phase_id');
    db.tenantJoin(tasks, 'projects as project', 'phase.project_id', 'project.project_id');
    tasks.where('project.client_id', clientId);
    query.where(function () {
        this.where(function () {
            this.where('work_item_type', 'ticket').whereIn('work_item_id', tickets);
        }).orWhere(function () {
            this.where('work_item_type', 'project_task').whereIn('work_item_id', tasks);
        }).orWhere(function () {
            this.where('work_item_type', 'interaction').whereIn('work_item_id', interactions);
        });
    });
    return query;
}

/** One usage window and the cadence it was stepped out on. */
interface UsageWindow {
    periodStart: Temporal.PlainDate;
    periodEnd: Temporal.PlainDate;
    billingFrequency: string; // e.g., 'monthly', 'quarterly', 'annually'
}

interface PeriodInfo extends UsageWindow {
    planId: string;
    source: 'recurring_service_period' | 'client_schedule' | 'plan_anchor';
    recurringScheduleKey: string | null;
    /**
     * The window the line's STORED frequency would have produced, set only when
     * it differs from the cadence the line is billed on. A bucket on a preserved
     * legacy mismatch recorded its usage on this window before the billed
     * cadence was read here, and those rows have to keep it — see
     * {@link resolveRecordedUsageWindow}.
     */
    storedFrequencyWindow: UsageWindow | null;
}

/**
 * A resolved pool draw: the bucket a (client, service, date) draw depletes and
 * the multiplier that applies. `null` means no bucket — plain hourly billing.
 */
export interface BucketDraw {
    bucketId: string;
    contractLineId: string;
    clientContractLineId: string;
    clientContractId: string;
    serviceId: string;
    /** Member burn_multiplier when the service is an explicit member, else 1. */
    memberMultiplier: number;
    /** Whether the draw came from a line catch-all pool (members are overrides). */
    coversAllServices: boolean;
    allowRollover: boolean;
    totalMinutes: number;
    overageRate: number;
    afterHoursMultiplier: number | null;
    businessHoursScheduleId: string | null;
}

interface BucketRow {
    bucket_id: string;
    contract_line_id: string;
    total_minutes: DbNumeric;
    overage_rate: DbNumeric;
    allow_rollover: boolean;
    covers_all_services: boolean;
    after_hours_multiplier: DbNumeric;
    business_hours_schedule_id: string | null;
}

interface MemberRow {
    bucket_id: string;
    service_id: string;
    burn_multiplier: DbNumeric;
}

/**
 * The services configured on a contract line — the line's own membership
 * roster (`contract_line_service_configuration`). A line catch-all pool covers
 * "all line services", i.e. exactly this roster; a service that is not
 * configured on the line must never draw from that line's catch-all pool, even
 * if some other line (or assignment) of the same client pools it.
 */
/** The billing period a draw belongs to, given or looked up only when a repaired row needs it. */
export type DrawPeriodStart = string | (() => Promise<string | null | undefined>);

async function loadLineConfiguredServiceIds(
    trx: Knex | Knex.Transaction,
    tenant: string,
    contractLineId: string,
    periodStart?: DrawPeriodStart,
): Promise<Set<string>> {
    const db = tenantDb(trx, tenant);
    const loaded = await db.table('contract_line_service_configuration')
        .where({ tenant, contract_line_id: contractLineId })
        .select(
            'service_id',
            'configuration_type',
            'usage_pool_only',
            'bucket_membership_only',
            'repair_effective_from',
        );
    // A row the contract line service repair created draws from its start date:
    // time in an earlier billing period keeps the billing it had before repair.
    // Without a period, every row counts (callers that describe the line today).
    let rows = loaded;
    if (periodStart !== undefined && loaded.some((row) => row.repair_effective_from != null)) {
        const start = typeof periodStart === 'string' ? periodStart : await periodStart();
        if (start) rows = inEffectForPeriod(loaded, start);
    }
    return new Set(rows.filter((row) => !preservesMembershipPoolScope(row)).map((row) => row.service_id));
}

/**
 * Load a pool row (and its member multiplier for the given service) by the
 * scope-resolution rule: explicit membership first, then the line catch-all.
 * Returns null when the service draws from no bucket on the given line.
 */
export async function resolveBucketForLine(
    trx: Knex | Knex.Transaction,
    tenant: string,
    contractLineId: string,
    serviceCatalogId: string,
    periodStart?: DrawPeriodStart,
): Promise<{ bucket: BucketRow; multiplier: number } | null> {
    const db = tenantDb(trx, tenant);

    const member = await db.table('contract_line_bucket_services')
        .where({
            tenant,
            contract_line_id: contractLineId,
            service_id: serviceCatalogId,
        })
        .first<MemberRow | undefined>();

    if (member) {
        const bucket = await db.table('contract_line_buckets')
            .where({ tenant, bucket_id: member.bucket_id })
            .first<BucketRow | undefined>();
        if (bucket) {
            return { bucket, multiplier: toBucketNumber(member.burn_multiplier, 'contract_line_bucket_services.burn_multiplier') };
        }
    }

    const catchAll = await db.table('contract_line_buckets')
        .where({
            tenant,
            contract_line_id: contractLineId,
            covers_all_services: true,
        })
        .first<BucketRow | undefined>();

    if (catchAll) {
        // A catch-all pool only covers services the LINE offers: the design rule
        // is "covers-all-line-services", not "covers anything this client
        // bills". Without this check, a time entry for a service on ANOTHER
        // line (which happens to have no pool) would be hijacked by this line's
        // catch-all pool even though the line does not offer that service.
        const lineServices = await loadLineConfiguredServiceIds(trx, tenant, contractLineId, periodStart);
        if (!lineServices.has(serviceCatalogId)) {
            return null;
        }
        return { bucket: catchAll, multiplier: 1 };
    }

    return null;
}

/**
 * Load an after-hours rule for a bucket from its business_hours_schedule_id.
 * Returns null when the pool has no after-hours multiplier or no schedule.
 */
export async function loadAfterHoursRuleForBucket(
    trx: Knex.Transaction,
    tenant: string,
    bucketId: string
): Promise<AfterHoursRule | null> {
    const db = tenantDb(trx, tenant);

    const bucket = await db.table('contract_line_buckets')
        .where({ tenant, bucket_id: bucketId })
        .first<BucketRow | undefined>();

    const afterHoursMultiplier = toBucketNumber(bucket?.after_hours_multiplier, 'contract_line_buckets.after_hours_multiplier');
    const scheduleId = bucket?.business_hours_schedule_id ?? null;

    if (!bucket || afterHoursMultiplier <= 0 || !scheduleId) {
        return null;
    }

    const schedule = await loadBillingBusinessHoursSchedule(trx, tenant, scheduleId);
    return schedule ? { multiplier: afterHoursMultiplier, schedule } : null;
}

/** An assigned SLA schedule owns its timezone. Default hours use the client's timezone when set. */
export async function loadClientBillingBusinessHoursSchedule(
    knex: Knex,
    tenant: string,
    client?: { sla_policy_id?: string | null; timezone?: string | null },
): Promise<BusinessHoursScheduleInput | null> {
    if (client?.sla_policy_id) {
        const policy = await tenantDb(knex, tenant).table('sla_policies')
            .where({ sla_policy_id: client.sla_policy_id })
            .first('business_hours_schedule_id');
        if (policy?.business_hours_schedule_id) {
            const assigned = await loadBillingBusinessHoursSchedule(knex, tenant, policy.business_hours_schedule_id);
            if (assigned) return assigned;
        }
    }
    const fallback = await loadBillingBusinessHoursSchedule(knex, tenant);
    return fallback && { ...fallback, timezone: client?.timezone || fallback.timezone };
}

/** Schedule facts shared by live draw classification and scenario history. */
export function loadPoolBusinessHoursSchedule(
    knex: Knex,
    tenant: string,
    scheduleId: string,
): Promise<BusinessHoursScheduleInput | null> {
    return loadBillingBusinessHoursSchedule(knex, tenant, scheduleId);
}

/** Load a pool's explicit schedule, or the default schedule used for hourly billing. */
export async function loadBillingBusinessHoursSchedule(
    knex: Knex,
    tenant: string,
    scheduleId?: string,
): Promise<BusinessHoursScheduleInput | null> {
    const db = tenantDb(knex, tenant);
    const scheduleRow = await db.table('business_hours_schedules')
        .modify((query) => {
            if (scheduleId) query.where({ schedule_id: scheduleId });
            else query.where({ is_default: true }).orderBy("schedule_id");
        })
        .first<{ schedule_id: string; timezone: string; is_24x7: boolean } | undefined>();

    if (!scheduleRow) {
        return null;
    }

    const entries = await db.table('business_hours_entries')
        .where({ schedule_id: scheduleRow.schedule_id })
        .select('day_of_week', 'start_time', 'end_time', 'is_enabled');

    const holidays = await db.table('holidays')
        .where({ tenant })
        .where(builder => {
            builder.whereNull('schedule_id').orWhere('schedule_id', scheduleRow.schedule_id);
        })
        .select('holiday_date', 'is_recurring');

    return {
        timezone: scheduleRow.timezone,
        is_24x7: scheduleRow.is_24x7,
        entries: entries.map((entry) => ({
            day_of_week: Number(entry.day_of_week),
            start_time: String(entry.start_time),
            end_time: String(entry.end_time),
            is_enabled: Boolean(entry.is_enabled),
        })),
        holidays: holidays.flatMap((holiday) => {
            let holidayDate: string | null;
            // LEVERAGE: pattern holiday-date-normalize — keep DB DATE conversion at this loader boundary.
            try {
                holidayDate = toCalendarDateString(holiday.holiday_date);
            } catch {
                holidayDate = null;
            }
            return holidayDate ? [{
                holiday_date: holidayDate,
                is_recurring: Boolean(holiday.is_recurring),
            }] : [];
        }),
    };
}

/**
 * Resolve the pool a (client, service, date) draw depletes, including the
 * line's billing period derivation inputs. This is the scope-resolution gate
 * callers use instead of a `configuration_type='Bucket'` config lookup.
 *
 * @returns the resolved draw and the active contract line's billing period, or
 *          null when the service draws from no bucket (plain hourly billing).
 */
export async function resolveBucketDraw(
    trx: Knex.Transaction,
    clientId: string,
    serviceCatalogId: string,
    date: ISO8601String,
    preferredContractLineId?: string | null,
    explicitTenant?: string | null
): Promise<BucketDraw | null> {
    const tenant = await resolveTenant(trx, explicitTenant);

    const db = tenantDb(trx, tenant);
    const targetDate = toPlainDate(date);
    const targetDateISO = toISODate(targetDate);

    // Find the active client-owned contract lines that cover the target date.
    const clientPlanQuery = db.table('client_contracts as cc');
    db.tenantJoin(clientPlanQuery, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
    db.tenantJoin(clientPlanQuery, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');

    const clientPlans = await clientPlanQuery
        .where('cc.client_id', clientId)
        .andWhere('cc.is_active', true)
        .andWhere('cc.start_date', '<=', targetDateISO)
        .andWhere(function() {
            this.where('cc.end_date', '>=', targetDateISO)
                .orWhereNull('cc.end_date');
        })
        .andWhere(function() {
            // A removed line serves no new draw, but time pinned to it must still
            // reach its pool so that editing or deleting that time reverses it.
            this.where('cl.is_active', true);
            if (preferredContractLineId) this.orWhere('cl.contract_line_id', preferredContractLineId);
        })
        .select(
            'cc.client_contract_id',
            'cl.contract_line_id as client_contract_line_id',
            'cl.contract_line_id',
            'cc.start_date',
            'cl.billing_frequency',
            'cl.cadence_owner',
         )
        .orderBy('cc.start_date', 'desc');

    if (!clientPlans || clientPlans.length === 0) {
        return null;
    }

    // Resolve the pool for every active line so we can prefer the line whose
    // bucket actually serves this service (membership, then line catch-all).
    interface LineMatch {
        plan: (typeof clientPlans)[number];
        bucket: BucketRow;
        multiplier: number;
    }
    const matches: LineMatch[] = [];
    for (const plan of clientPlans) {
        const resolved = await resolveBucketForLine(trx, tenant, plan.contract_line_id, serviceCatalogId, async () => {
            const period = await calculatePeriod(trx, tenant, clientId, plan.contract_line_id, date);
            return period ? toISODate(period.periodStart) : targetDateISO;
        });
        if (resolved) {
            matches.push({ plan, bucket: resolved.bucket, multiplier: resolved.multiplier });
        }
    }

    if (matches.length === 0) {
        return null;
    }

    // Prefer the entry's own line when provided and it actually holds the bucket
    // — this keeps the write path and reconcile reading the same pool.
    if (preferredContractLineId) {
        const preferred = matches.find((m) => m.plan.contract_line_id === preferredContractLineId);
        if (preferred) {
            matches.length = 1;
            matches[0] = preferred;
        }
    }

    // Conflicting-assignment guard: two distinct active assignments both serving
    // a pool for this service on this date → refuse rather than guess.
    const distinctAssignments = new Set(matches.map((m) => m.plan.client_contract_id));
    if (distinctAssignments.size > 1) {
        const matchedAssignments = Array.from(distinctAssignments);
        throw new BucketUsageError(
            'AMBIGUOUS_ASSIGNMENT',
            `Ambiguous bucket usage assignment resolution for client ${clientId}, service ${serviceCatalogId}, date ${targetDateISO}. `
            + `Matched assignments: ${matchedAssignments.join(', ')}. `
            + 'Provide explicit assignment identity before bucket billing.',
            {
                tenant,
                clientId,
                serviceCatalogId,
                date: targetDateISO,
                matchedAssignments,
            },
        );
    }

    const { plan, bucket, multiplier } = matches[0];

    return {
        bucketId: bucket.bucket_id,
        contractLineId: plan.contract_line_id,
        clientContractLineId: plan.client_contract_line_id,
        clientContractId: plan.client_contract_id,
        serviceId: serviceCatalogId,
        memberMultiplier: multiplier,
        coversAllServices: bucket.covers_all_services,
        allowRollover: bucket.allow_rollover,
        totalMinutes: toBucketNumber(bucket.total_minutes, 'contract_line_buckets.total_minutes'),
        overageRate: toBucketNumber(bucket.overage_rate, 'contract_line_buckets.overage_rate'),
        afterHoursMultiplier: toBucketNumber(bucket.after_hours_multiplier, 'contract_line_buckets.after_hours_multiplier') || null,
        businessHoursScheduleId: bucket.business_hours_schedule_id ?? null,
    };
}

/**
 * Calculates the billing period start and end dates for a given client, service, and date,
 * based on the active contract line and its frequency.
 *
 * @param trx Knex transaction object.
 * @param tenant The tenant identifier.
 * @param clientId The ID of the client.
 * @param contractLineId The ID of the contract line (resolved via the scope rule).
 * @param date The target date (ISO8601 string) for which to find the period.
 * @returns An object containing period start/end, plan ID, and frequency, or null if no suitable plan is found.
 */
export async function calculatePeriod(
    trx: Knex | Knex.Transaction,
    tenant: string,
    clientId: string,
    contractLineId: string,
    date: ISO8601String,
    historicalAssignmentId?: string
): Promise<PeriodInfo | null> {
    const targetDate = toPlainDate(date);
    const targetDateISO = toISODate(targetDate);

    console.debug(`[calculatePeriod] Inputs: tenant=${tenant}, clientId=${clientId}, contractLineId=${contractLineId}, date=${date}, targetDateISO=${targetDateISO}`);

    const db = tenantDb(trx, tenant);

    const clientPlanQuery = db.table('client_contracts as cc');
    db.tenantJoin(clientPlanQuery, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
    db.tenantJoin(clientPlanQuery, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');
    // The bucket period follows the cadence the line is BILLED on, so the
    // client's cycle is read with the plan (LEFT: a missing client row leaves the
    // cycle unknown rather than dropping the plan).
    db.tenantJoin(clientPlanQuery, 'clients as cli', 'cli.client_id', 'cc.client_id', { type: 'left' });

    // Only historical readers select a specific, possibly terminated assignment.
    // Draws and current balances must still resolve an active assignment.
    if (historicalAssignmentId) clientPlanQuery.where('cc.client_contract_id', historicalAssignmentId);
    else clientPlanQuery.where('cc.is_active', true);

    const clientPlan = await clientPlanQuery
        .where('cc.client_id', clientId)
        .andWhere('cl.contract_line_id', contractLineId)
        .andWhere('cc.start_date', '<=', targetDateISO)
        .andWhere(function() {
            this.where('cc.end_date', '>=', targetDateISO)
                .orWhereNull('cc.end_date');
        })
        .select(
            'cc.client_contract_id',
            'cl.contract_line_id as client_contract_line_id',
            'cl.contract_line_id',
            'cc.start_date',
            'cl.billing_frequency',
            'cl.cadence_owner',
            'cli.client_id as owning_client_id',
            'cli.billing_cycle as client_billing_cycle',
         )
        .orderBy('cc.start_date', 'desc')
        .first<{
            client_contract_id: string;
            client_contract_line_id: string;
            contract_line_id: string;
            start_date: ISO8601String;
            billing_frequency: string;
            cadence_owner: 'client' | 'contract' | null;
            owning_client_id: string | null;
            client_billing_cycle: string | null;
        } | undefined>();

    if (!clientPlan) {
        console.warn(`[calculatePeriod] No active contract line found. tenant=${tenant}, clientId=${clientId}, contractLineId=${contractLineId}, date=${date}, targetDateISO=${targetDateISO}`);
        return null;
    }

    /**
     * The cadence this line actually bills on, from the SHARED resolution every
     * other reader uses: under client cadence the engine derives the periods from
     * `clients.billing_cycle`, or from the cycle of the billing profile the line
     * is invoiced on, and never reads `contract_lines.billing_frequency`,
     * so a preserved legacy mismatch (quarterly stored on a monthly client) would
     * otherwise give this module quarterly bucket windows and a quarterly
     * rollover lookup while the engine, the screens and the simulator all use the
     * client's month. Under contract cadence the line's own frequency governs, as
     * before.
     */
    const profileCycles = clientPlan.cadence_owner === 'contract'
        ? null
        : await loadLineCycleOverrides(trx, tenant, { clientIds: [clientId], contractLineIds: [contractLineId] });
    const billedFrequency =
        effectiveBillingCadence(clientPlan, profileCycles?.get(contractLineId) ?? clientPlan.client_billing_cycle)
        ?? clientPlan.billing_frequency;

    const recurringObligation = {
        obligationId: clientPlan.cadence_owner === 'contract'
            ? clientPlan.contract_line_id
            : clientPlan.client_contract_line_id,
        cadenceOwner: clientPlan.cadence_owner ?? 'client',
    };

    const matchingRecurringServicePeriod = await db.table('recurring_service_periods')
        .where({
            obligation_id: recurringObligation.obligationId,
            cadence_owner: recurringObligation.cadenceOwner,
        })
        .whereNotNull('service_period_start')
        .whereNotNull('service_period_end')
        .whereNotIn('lifecycle_state', ['archived', 'superseded'])
        .andWhere('service_period_start', '<=', targetDateISO)
        .andWhere('service_period_end', '>', targetDateISO)
        .orderBy('service_period_start', 'desc')
        .orderBy('revision', 'desc')
        .first<{
            schedule_key: string;
            service_period_start: ISO8601String;
            service_period_end: ISO8601String;
        } | undefined>(
            'schedule_key',
            'service_period_start',
            'service_period_end',
        );

    if (matchingRecurringServicePeriod) {
        const periodStart = toPlainDate(matchingRecurringServicePeriod.service_period_start);
        const periodEndExclusive = toPlainDate(matchingRecurringServicePeriod.service_period_end);
        const periodEnd = periodEndExclusive.subtract({ days: 1 });

        console.debug(
            `[calculatePeriod] Using recurring service-period window: start=${periodStart.toString()}, end=${periodEnd.toString()}, schedule=${matchingRecurringServicePeriod.schedule_key}`
        );

        return {
            periodStart,
            periodEnd,
            planId: clientPlan.contract_line_id,
            billingFrequency: billedFrequency,
            source: 'recurring_service_period',
            recurringScheduleKey: matchingRecurringServicePeriod.schedule_key,
            // Recorded bucket windows still take precedence over this window.
            storedFrequencyWindow: null,
        };
    }

    const planStartDate = toPlainDate(clientPlan.start_date);
    let frequency = billedFrequency;

    let billedWindow: UsageWindow | null;
    let storedFrequencyWindow: UsageWindow | null;
    try {
        if (recurringObligation.cadenceOwner === 'client') {
            if (!clientPlan.owning_client_id) {
                throw new Error('Client not found');
            }
            const schedule = await resolveRecurringLineSchedule(trx, tenant, {
                clientId,
                clientCycle: (clientPlan.client_billing_cycle ?? 'monthly') as BillingCycleType,
                contractLineId: clientPlan.contract_line_id,
            });
            frequency = schedule.billingCycle;
            // Use an existing window from the canonical client calendar first.
            // Otherwise use the same anchor/default rules as client invoicing;
            // the assignment start must never become a client schedule anchor.
            const cycleQuery = () => db.table('client_billing_cycles')
                .where({ client_id: clientId, is_active: true })
                .andWhere('period_start_date', '<=', targetDateISO)
                .andWhere('period_end_date', '>', targetDateISO)
                .orderBy('period_start_date', 'desc');
            let cycle = await cycleQuery().where({ billing_profile_id: schedule.billingProfileId })
                .first<{ period_start_date: ISO8601String; period_end_date: ISO8601String }>();
            // Pre-profile windows belong only to the default invoice calendar.
            if (!cycle && schedule.isDefaultProfile) {
                cycle = await cycleQuery().where({ billing_profile_id: null }).first();
            }
            if (cycle) {
                billedWindow = {
                    periodStart: toPlainDate(cycle.period_start_date),
                    periodEnd: toPlainDate(cycle.period_end_date).subtract({ days: 1 }),
                    billingFrequency: frequency,
                };
            } else {
                const settings = await db.table('client_billing_settings')
                    .where({ client_id: clientId })
                    .select('billing_cycle_anchor_day_of_month', 'billing_cycle_anchor_month_of_year',
                        'billing_cycle_anchor_day_of_week', 'billing_cycle_anchor_reference_date')
                    .first();
                const billingCycle = schedule.billingCycle;
                const referenceDate = settings?.billing_cycle_anchor_reference_date;
                const anchor = normalizeAnchorSettingsForCycle(billingCycle, {
                    dayOfMonth: settings?.billing_cycle_anchor_day_of_month,
                    monthOfYear: settings?.billing_cycle_anchor_month_of_year,
                    dayOfWeek: settings?.billing_cycle_anchor_day_of_week,
                    referenceDate: referenceDate instanceof Date
                        ? `${dbDateObjectToDateOnly(referenceDate)}T00:00:00Z`
                        : referenceDate ?? null,
                });
                let reference = targetDate;
                const rolling = (billingCycle === 'weekly' && !anchor.dayOfWeek)
                    || (billingCycle === 'bi-weekly' && !anchor.referenceDate);
                if (rolling) {
                    const previousQuery = () => db.table('client_billing_cycles')
                        .where({ client_id: clientId, is_active: true })
                        .andWhere('period_end_date', '<=', targetDateISO)
                        .orderBy('period_end_date', 'desc');
                    let previous = await previousQuery()
                        .where({ billing_profile_id: schedule.billingProfileId }).first();
                    if (!previous && schedule.isDefaultProfile) {
                        previous = await previousQuery().where({ billing_profile_id: null }).first();
                    }
                    if (previous) {
                        // Cycle creation continues from the last exclusive end,
                        // including when the previous window was a partial one.
                        const previousEnd = toPlainDate(previous.period_end_date);
                        const days = billingCycle === 'weekly' ? 7 : 14;
                        const elapsed = previousEnd.until(targetDate).days;
                        reference = previousEnd.add({ days: Math.floor(elapsed / days) * days });
                    }
                }
                const period = getBillingPeriodForDate(`${reference}T00:00:00Z`, billingCycle, anchor);
                billedWindow = {
                    periodStart: toPlainDate(period.periodStartDate),
                    periodEnd: toPlainDate(period.periodEndDate).subtract({ days: 1 }),
                    billingFrequency: billingCycle,
                };
            }
        } else {
            billedWindow = derivePlanAnchorWindow(planStartDate, targetDate, frequency);
        }
        // A preserved legacy mismatch bills on the client's cycle but recorded
        // its bucket usage on the stored frequency's window, so that window is
        // carried alongside for the identity check the caller makes.
        const storedFrequency = canonicalCadenceName(clientPlan.billing_frequency);
        storedFrequencyWindow = storedFrequency !== null && storedFrequency !== canonicalCadenceName(frequency)
            ? derivePlanAnchorWindow(planStartDate, targetDate, storedFrequency)
            : null;
    } catch (error) {
        console.error(`[calculatePeriod] Error calculating period dates: ${error}`);
        throw error;
    }

    if (!billedWindow) {
        throw new BucketUsageError(
            'UNSUPPORTED_BILLING_FREQUENCY',
            `Unsupported billing frequency for bucket period calculation: ${frequency}`,
            {
                tenant,
                clientId,
                serviceCatalogId: contractLineId,
                contractLineId,
                billingFrequency: frequency,
                date: targetDateISO,
            },
        );
    }

    console.debug(`[calculatePeriod] Calculated period: start=${billedWindow.periodStart.toString()}, end=${billedWindow.periodEnd.toString()}`);

    return {
        ...billedWindow,
        planId: clientPlan.contract_line_id,
        source: recurringObligation.cadenceOwner === 'client' ? 'client_schedule' : 'plan_anchor',
        recurringScheduleKey: null,
        storedFrequencyWindow,
    };
}

/**
 * The window of `frequency` that contains `targetDate`, stepped out from the
 * plan's start date. Null for a cadence this module cannot step.
 *
 * Used for contract cadence and recovering recorded legacy usage windows only.
 * New client-cadence windows are calculated from the client's schedule above.
 */
function derivePlanAnchorWindow(
    planStartDate: Temporal.PlainDate,
    targetDate: Temporal.PlainDate,
    frequency: string,
): UsageWindow | null {
    const stepMonths = (monthsPerPeriod: number): UsageWindow => {
        // Whole-month durations truncate toward zero before the anchor. Use
        // calendar months, then compare the actual boundary to include dates
        // before a recovered history anchor (including partial months).
        const monthsDiff = (targetDate.year - planStartDate.year) * 12
            + targetDate.month - planStartDate.month;
        let periodsDiff = Math.floor(monthsDiff / monthsPerPeriod);
        let periodStart = planStartDate.add({ months: periodsDiff * monthsPerPeriod });
        if (Temporal.PlainDate.compare(periodStart, targetDate) > 0) {
            periodsDiff -= 1;
            periodStart = planStartDate.add({ months: periodsDiff * monthsPerPeriod });
        }
        // Derive both boundaries from the anchor: adding to a constrained
        // February date would lose a month-end or leap-day anchor.
        const nextPeriodStart = planStartDate.add({ months: (periodsDiff + 1) * monthsPerPeriod });
        return {
            periodStart,
            periodEnd: nextPeriodStart.subtract({ days: 1 }),
            billingFrequency: frequency,
        };
    };

    switch (frequency) {
        case 'weekly':
        case 'bi-weekly':
        case 'bi_weekly': {
            const daysPerPeriod = frequency === 'weekly' ? 7 : 14;
            const daysDiff = targetDate.since(planStartDate, { largestUnit: 'day' }).days;
            const periodsDiff = Math.floor(daysDiff / daysPerPeriod);
            const periodStart = planStartDate.add({ days: periodsDiff * daysPerPeriod });
            return {
                periodStart,
                periodEnd: periodStart.add({ days: daysPerPeriod }).subtract({ days: 1 }),
                billingFrequency: frequency,
            };
        }
        case 'monthly':
            return stepMonths(1);
        case 'quarterly':
            return stepMonths(3);
        case 'semi-annually':
        case 'semi_annually':
            return stepMonths(6);
        case 'annually':
            return stepMonths(12);
        default:
            return null;
    }
}

/**
 * The start of the period immediately before `periodStart` on a given cadence.
 *
 * Rollover steps back exactly one period, and a client-cadence line stores the
 * CLIENT's billing cycle, so every cycle a client can be billed on has to be
 * here — not just monthly/quarterly/annually. Returns null for a cadence this
 * module does not know, so the caller raises its own typed error.
 */
function previousPeriodStartFor(
    periodStart: Temporal.PlainDate,
    billingFrequency: string,
): Temporal.PlainDate | null {
    switch (billingFrequency) {
        case 'weekly':
            return periodStart.subtract({ days: 7 });
        case 'bi-weekly':
        case 'bi_weekly':
            return periodStart.subtract({ days: 14 });
        case 'monthly':
            return periodStart.subtract({ months: 1 });
        case 'quarterly':
            return periodStart.subtract({ months: 3 });
        case 'semi-annually':
        case 'semi_annually':
            return periodStart.subtract({ months: 6 });
        case 'annually':
            return periodStart.subtract({ years: 1 });
        default:
            return null;
    }
}

/**
 * Keeps a bucket on the usage window its minutes are already recorded on.
 * Read-only: reporting uses this same reconciliation for unmaterialized periods.
 *
 * A client-cadence line whose stored frequency differs from its client's cycle
 * is BILLED on the cycle — the engine never reads the stored label — so the
 * bucket window follows the cycle too. But rows written before that reading was
 * corrected carry the stored frequency's window, and `bucket_usage` is unique on
 * (tenant, bucket_id, period_start): recomputing the window over them would
 * either collide with such a row (aborting the time entry save that reconciles
 * the draw) or open a second record across days already counted. So a recorded
 * window that covers the date is reused exactly as it stands, and while any
 * recorded row still overlaps the cycle's window the bucket keeps recording on
 * the established window. Contiguous plan-anchored history keeps that window
 * until usage has a gap; allowance and invoice periods can remain misaligned. This check also runs after the stored
 * frequency is confirmed as the client's cycle: the recorded dates, not the
 * current frequency label, determine whether history needs protecting.
 */
export async function resolveRecordedUsageWindow(
    db: ReturnType<typeof tenantDb>,
    tenant: string,
    bucketId: string,
    targetDate: Temporal.PlainDate,
    billedWindow: UsageWindow,
    storedFrequencyWindow: UsageWindow | null,
    // Billing writes use the physical pool key. Read-only client projections
    // must only reuse or infer cadence from their own ledger.
    clientId?: string,
): Promise<{ reuse: IBucketUsage; window?: undefined } | { reuse?: undefined; window: UsageWindow }> {
    const history = () => {
        const query = db.table('bucket_usage').where({ tenant, bucket_id: bucketId });
        return clientId === undefined ? query : query.where('client_id', clientId);
    };
    const overlappingRecords = await history()
        .andWhere('period_start', '<=', toISODate(billedWindow.periodEnd))
        .andWhere('period_end', '>=', toISODate(billedWindow.periodStart))
        .orderBy('period_start', 'asc')
        .select('*');

    const covering = (overlappingRecords as IBucketUsage[]).find((record) => {
        const recordStart = toPlainDate(record.period_start);
        const recordEnd = toPlainDate(record.period_end);
        return Temporal.PlainDate.compare(recordStart, targetDate) <= 0
            && Temporal.PlainDate.compare(targetDate, recordEnd) <= 0;
    });

    if (covering) {
        console.debug(`[findOrCreateCurrentBucketUsageRecord] Reusing recorded usage window ${covering.period_start} — ${covering.period_end} for bucket ${bucketId}`);
        return { reuse: covering };
    }

    if (overlappingRecords.length > 0) {
        // A label confirmation may have erased the old frequency. Recover its
        // window from recorded boundaries instead of opening the client period
        // over existing usage (e.g. a quarter over January's monthly bucket).
        let establishedWindow = storedFrequencyWindow;
        if (!establishedWindow) {
            const lastRecord = overlappingRecords[overlappingRecords.length - 1] as IBucketUsage;
            const anchor = toPlainDate(lastRecord.period_start);
            const end = toPlainDate(lastRecord.period_end);
            const frequency = ['weekly', 'bi-weekly', 'monthly', 'quarterly', 'semi-annually', 'annually']
                .find((candidate) => derivePlanAnchorWindow(anchor, anchor, candidate)?.periodEnd.equals(end));
            if (frequency) {
                establishedWindow = derivePlanAnchorWindow(anchor, targetDate, frequency);
            } else {
                // A clipped first period cannot identify a cadence. Continue
                // after recorded history, clipped to this invoice window. The
                // containment and overlap checks below still protect every row.
                const lastEnd = (overlappingRecords as IBucketUsage[])
                    .map((record) => toPlainDate(record.period_end))
                    .reduce((latest, value) => Temporal.PlainDate.compare(value, latest) > 0 ? value : latest);
                establishedWindow = {
                    periodStart: lastEnd.add({ days: 1 }),
                    periodEnd: billedWindow.periodEnd,
                    billingFrequency: billedWindow.billingFrequency,
                };
            }
        }

        // Check the entire proposed window, including dates outside the billed
        // window. Never create a second usage record over recorded minutes.
        const conflicts = establishedWindow
            ? await history()
                .andWhere('period_start', '<=', toISODate(establishedWindow.periodEnd))
                .andWhere('period_end', '>=', toISODate(establishedWindow.periodStart))
                .select('*')
            : overlappingRecords;
        if (!establishedWindow
            || Temporal.PlainDate.compare(establishedWindow.periodStart, targetDate) > 0
            || Temporal.PlainDate.compare(targetDate, establishedWindow.periodEnd) > 0
            || conflicts.length > 0) {
            throw new BucketUsageError(
                'BUCKET_USAGE_PERIOD_CONFLICT',
                `Cannot open a bucket usage period over recorded history for bucket ${bucketId}`,
                { tenant, bucketId, date: toISODate(targetDate) },
            );
        }
        return { window: establishedWindow };
    }

    return { window: billedWindow };
}


/**
 * Finds the bucket usage record for a specific client, service, and date.
 * If a record for the corresponding billing period doesn't exist, it creates one,
 * calculating potential rollover minutes from the previous period if applicable.
 *
 * @param trx The Knex transaction object.
 * @param clientId The ID of the client.
 * @param serviceCatalogId The ID of the service catalog item.
 * @param date The date (ISO8601 string) falling within the desired usage period.
 * @returns A promise resolving to the found or created IBucketUsage record.
 * @throws Error if the tenant context cannot be determined, if the billing period cannot be calculated,
 *         if the required bucket configuration is missing, or if the database insertion fails.
 */
export async function findOrCreateCurrentBucketUsageRecord(
    trx: Knex.Transaction,
    clientId: string,
    serviceCatalogId: string,
    date: ISO8601String,
    preferredContractLineId?: string | null,
    explicitTenant?: string | null
): Promise<IBucketUsage> {

    const tenant = await resolveTenant(trx, explicitTenant);

    // 1. Resolve the pool via the scope rule (membership, else line catch-all),
    //    preferring the entry's own line when one is supplied.
    const draw = await resolveBucketDraw(trx, clientId, serviceCatalogId, date, preferredContractLineId, tenant);

    if (!draw) {
        throw new BucketUsageError(
            'NO_ACTIVE_CONTRACT_LINE',
            `Could not determine active contract line/bucket pool for client ${clientId}, service ${serviceCatalogId}, date ${date}`,
            { tenant, clientId, serviceCatalogId, date },
        );
    }

    // 2. Determine Billing Period and Active Plan
    const periodInfo = await calculatePeriod(trx, tenant, clientId, draw.contractLineId, date);

    if (!periodInfo) {
        throw new BucketUsageError(
            'NO_ACTIVE_CONTRACT_LINE',
            `Could not determine active contract line/period for client ${clientId}, service ${serviceCatalogId}, date ${date}`,
            { tenant, clientId, serviceCatalogId, date },
        );
    }

    let { source, recurringScheduleKey } = periodInfo;
    let { periodStart, periodEnd, billingFrequency } = periodInfo;

    const db = tenantDb(trx, tenant);

    // 3. Find Existing Record for the Calculated Period (keyed by bucket_id)
    const existingRecord = await db.table('bucket_usage')
        .where({
            tenant,
            bucket_id: draw.bucketId,
            period_start: toISODate(periodStart),
            period_end: toISODate(periodEnd),
        })
        .first<IBucketUsage | undefined>();

    if (existingRecord) {
        return existingRecord;
    }

    // 3b. History survives frequency confirmation and service-period changes.
    const recorded = await resolveRecordedUsageWindow(
        db,
        tenant,
        draw.bucketId,
        toPlainDate(date),
        periodInfo,
        periodInfo.storedFrequencyWindow,
    );
    if (recorded.reuse) {
        return recorded.reuse;
    }
    if (!recorded.window.periodStart.equals(periodStart) || !recorded.window.periodEnd.equals(periodEnd)) {
        // Rollover must follow the established usage cadence too.
        source = 'plan_anchor';
        recurringScheduleKey = null;
    }
    ({ periodStart, periodEnd, billingFrequency } = recorded.window);

    const periodStartISO = toISODate(periodStart);
    const periodEndISO = toISODate(periodEnd);

    let rolledOverMinutes = 0;

    // 4. Calculate Rollover Minutes if Enabled (pool totals from contract_line_buckets)
    if (draw.allowRollover) {
        let prevPeriodEnd: Temporal.PlainDate;
        let prevPeriodStart: Temporal.PlainDate;
        const previousPeriodStartOrThrow = (): Temporal.PlainDate => {
            const previous = previousPeriodStartFor(periodStart, billingFrequency);
            if (previous === null) {
                throw new BucketUsageError(
                    'UNSUPPORTED_BILLING_FREQUENCY',
                    `Unsupported billing frequency encountered during rollover calculation: ${billingFrequency}`,
                    { tenant, clientId, contractLineId: draw.contractLineId, serviceCatalogId, billingFrequency, date },
                );
            }
            return previous;
        };

        try {
            if (source === 'recurring_service_period' && recurringScheduleKey) {
                const previousRecurringServicePeriod = await db.table('recurring_service_periods')
                    .where({
                        schedule_key: recurringScheduleKey,
                    })
                    .whereNotNull('service_period_start')
                    .whereNotNull('service_period_end')
                    .whereNotIn('lifecycle_state', ['archived', 'superseded'])
                    .andWhere('service_period_end', '<=', periodStartISO)
                    .orderBy('service_period_end', 'desc')
                    .orderBy('revision', 'desc')
                    .first<{
                        service_period_start: ISO8601String;
                        service_period_end: ISO8601String;
                    } | undefined>(
                        'service_period_start',
                        'service_period_end'
                    );

                if (previousRecurringServicePeriod) {
                    prevPeriodStart = toPlainDate(previousRecurringServicePeriod.service_period_start);
                    prevPeriodEnd = toPlainDate(previousRecurringServicePeriod.service_period_end).subtract({ days: 1 });
                } else {
                    prevPeriodEnd = periodStart.subtract({ days: 1 });
                    prevPeriodStart = previousPeriodStartOrThrow();
                }
            } else {
                prevPeriodEnd = periodStart.subtract({ days: 1 });
                prevPeriodStart = previousPeriodStartOrThrow();
            }
        } catch (error) {
            console.error(`Error calculating previous period dates: ${error}`);
            throw error;
        }

        const prevPeriodStartISO = toISODate(prevPeriodStart);
        const prevPeriodEndISO = toISODate(prevPeriodEnd);

        // Find the usage record for the previous period (keyed by bucket_id)
        const previousRecord = await db.table('bucket_usage')
            .where({
                tenant,
                bucket_id: draw.bucketId,
                period_start: prevPeriodStartISO,
                period_end: prevPeriodEndISO,
            })
            .first<IBucketUsage | undefined>()
            // A preserved allowance can start on the old cadence. Its closing
            // boundary, not a start derived from the new cadence, establishes
            // adjacency. Do not carry allowance across an unrecorded gap.
            ?? await db.table('bucket_usage')
                .where({
                    tenant,
                    bucket_id: draw.bucketId,
                    period_end: toISODate(periodStart.subtract({ days: 1 })),
                })
                .orderBy('period_start', 'desc')
                .first<IBucketUsage | undefined>();

        if (previousRecord) {
            const totalMinutesInPeriod = draw.totalMinutes;
            const minutesUsedInPrevPeriod = previousRecord.minutes_used;
            const unusedMinutes = totalMinutesInPeriod - minutesUsedInPrevPeriod;
            rolledOverMinutes = Math.max(0, unusedMinutes);
        }
    }

    // 5. Insert the New Bucket Usage Record (keyed by bucket_id)
    const newRecordData = {
        tenant: tenant,
        client_id: clientId,
        contract_line_id: draw.contractLineId,
        service_catalog_id: serviceCatalogId,
        bucket_id: draw.bucketId,
        period_start: periodStartISO,
        period_end: periodEndISO,
        minutes_used: 0,
        overage_minutes: 0,
        rolled_over_minutes: rolledOverMinutes,
    };

    try {
        const insertedRecords = await db.table<IBucketUsage>('bucket_usage')
            .insert(newRecordData)
            .returning('*');

        if (!insertedRecords || insertedRecords.length === 0) {
            throw new Error("Database insertion failed to return the new bucket usage record.");
        }

        return insertedRecords[0];

    } catch (error) {
        console.error(`Error inserting bucket usage record: ${error}`);
        throw new Error(`Failed to insert new bucket usage record. DB Error: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * Atomically updates the minutes_used and overage_minutes for a specific bucket usage record.
 * The delta is a WEIGHTED numeric value (weighted minutes), not raw wall-clock minutes.
 *
 * @param trx The Knex transaction object.
 * @param bucketUsageId The ID of the bucket_usage record to update.
 * @param weightedMinutesDelta The change in weighted minutes (positive for addition, negative for subtraction).
 * @throws Error if the bucket usage record or its configuration is not found, or if the update fails.
 */
export async function updateBucketUsageMinutes(
    trx: Knex.Transaction,
    bucketUsageId: string,
    weightedMinutesDelta: number,
    explicitTenant?: string | null
): Promise<void> {
    if (weightedMinutesDelta === 0) {
        return;
    }

    const tenant = await resolveTenant(trx, explicitTenant);

    const db = tenantDb(trx, tenant);
    const currentUsageQuery = db.table('bucket_usage as bu');
    db.tenantJoin(currentUsageQuery, 'contract_line_buckets as clb', 'clb.bucket_id', 'bu.bucket_id');

    const currentUsage = await currentUsageQuery
        .where('bu.usage_id', bucketUsageId)
        .select(
            'bu.minutes_used',
            'bu.rolled_over_minutes',
            'clb.total_minutes'
        )
        .first<{ minutes_used: DbNumeric; rolled_over_minutes: DbNumeric; total_minutes: DbNumeric } | undefined>();

    if (!currentUsage) {
        throw new Error(`Bucket usage record with ID ${bucketUsageId} or its pool not found.`);
    }

    const newMinutesUsed = toBucketNumber(currentUsage.minutes_used, 'bucket_usage.minutes_used') + weightedMinutesDelta;

    const totalAvailableMinutes =
        toBucketNumber(currentUsage.total_minutes, 'contract_line_buckets.total_minutes')
        + toBucketNumber(currentUsage.rolled_over_minutes, 'bucket_usage.rolled_over_minutes');

    const newOverageMinutes = Math.max(0, newMinutesUsed - totalAvailableMinutes);

    const updateCount = await db.table('bucket_usage')
        .where({
            usage_id: bucketUsageId,
        })
        .update({
            minutes_used: newMinutesUsed,
            overage_minutes: newOverageMinutes,
        });

    if (updateCount === 0) {
        throw new Error(`Failed to update bucket usage record with ID ${bucketUsageId}. Record might not exist or tenant mismatch.`);
    }

    console.log(`Updated bucket usage ${bucketUsageId}: minutes_used=${newMinutesUsed}, overage_minutes=${newOverageMinutes}`);
}


/**
 * What the minutes_used and overage_minutes of a bucket usage record should be: the billable time
 * entries and usage tracking records within its period, weighted with the bucket's CURRENT config.
 * Reads only; `reconcileBucketUsageRecord` stores the result.
 */
export async function calculateBucketUsageRecord(
   trx: Knex.Transaction,
   bucketUsageId: string,
   explicitTenant?: string | null
 ): Promise<{ minutesUsed: number; overageMinutes: number; timeEntriesWeighted: number; usageTrackingWeighted: number }> {
   const tenant = await resolveTenant(trx, explicitTenant);

   const db = tenantDb(trx, tenant);

   const usageRecordQuery = db.table('bucket_usage as bu');
   db.tenantJoin(usageRecordQuery, 'contract_line_buckets as clb', 'clb.bucket_id', 'bu.bucket_id');

   const usageRecord = await usageRecordQuery
       .where('bu.usage_id', bucketUsageId)
       .select(
           'bu.client_id',
           'bu.service_catalog_id',
           'bu.contract_line_id',
           'bu.bucket_id',
           'bu.period_start',
           'bu.period_end',
           'bu.rolled_over_minutes',
           'clb.total_minutes',
           'clb.allow_rollover',
           'clb.covers_all_services',
           'clb.after_hours_multiplier',
           'clb.business_hours_schedule_id'
       )
       .first<{
           client_id: string;
           service_catalog_id: string;
           contract_line_id: string;
           bucket_id: string;
           period_start: ISO8601String;
           period_end: ISO8601String;
           rolled_over_minutes: DbNumeric;
           total_minutes: DbNumeric;
           allow_rollover: boolean;
           covers_all_services: boolean;
           after_hours_multiplier: DbNumeric;
           business_hours_schedule_id: string | null;
       } | undefined>();

   if (!usageRecord) {
       throw new Error(`Bucket usage record with ID ${bucketUsageId} or its pool not found in tenant ${tenant}.`);
   }

   const {
       contract_line_id,
       bucket_id,
       period_start,
       period_end,
       total_minutes,
   } = usageRecord;

   // Load the after-hours rule for the bucket's current config.
   const afterHoursRule = await loadAfterHoursRuleForBucket(trx, tenant, bucket_id);

   // Load the bucket's member rows (multiplier overrides). For a member-scoped
   // pool the draw set is exactly these services; for a catch-all pool the draw
   // set is EVERY service on the line, with members acting as overrides.
   const members = await db.table('contract_line_bucket_services')
       .where({ tenant, bucket_id })
       .select('service_id', 'burn_multiplier');

   const memberMultiplierByService = new Map<string, number>();
   for (const member of members) {
       memberMultiplierByService.set(
           member.service_id,
           toBucketNumber(member.burn_multiplier, 'contract_line_bucket_services.burn_multiplier'),
       );
   }

   const periodStartDate = toISODate(toPlainDate(period_start));
   const periodEndDate = toISODate(toPlainDate(period_end));

   const periodStartTs = new Date(`${periodStartDate}T00:00:00.000Z`);
   const periodEndExclusive = new Date(`${periodEndDate}T00:00:00.000Z`);
   periodEndExclusive.setUTCDate(periodEndExclusive.getUTCDate() + 1);

   // 3. Sum weighted time entries: entries on the line whose service draws from
   //    this bucket, with start_time inside the period, each run through the
   //    weighted calculator with that service's multiplier + the after-hours rule.
   let timeEntriesWeighted = 0;

   // Membership on another pool beats the catch-all (no double-draw): when this
   // is a catch-all, exclude services that are explicit members of a different
   // bucket on the same line.
   let servicesClaimedByOtherBuckets: Set<string> | null = null;
   let lineConfiguredServices: Set<string> | null = null;
   if (usageRecord.covers_all_services) {
       const otherMembers = await db.table('contract_line_bucket_services')
           .where({ tenant, contract_line_id })
           .whereNot('bucket_id', bucket_id)
           .select('service_id');
       servicesClaimedByOtherBuckets = new Set(otherMembers.map((m) => m.service_id));
       // The catch-all draw set is the services the LINE actually offers
       // (contract_line_service_configuration) — an entry for a service not
       // configured on this line must not inflate this pool's usage.
       lineConfiguredServices = await loadLineConfiguredServiceIds(trx, tenant, contract_line_id, periodStartDate);
   }

   if (usageRecord.covers_all_services) {
       // Catch-all: every billable entry on the line draws (except services that
       // are explicit members of another pool); members override the multiplier.
       const entries = await db.table('time_entries')
           .where({ tenant, contract_line_id })
           .whereRaw(commercialTimeEntrySql('time_entries'))
           .where('start_time', '>=', periodStartTs)
           .where('start_time', '<', periodEndExclusive)
           .select('entry_id', 'service_id', 'start_time', 'end_time', 'billable_duration');

       for (const entry of entries) {
           if (servicesClaimedByOtherBuckets?.has(entry.service_id)) continue;
           if (!lineConfiguredServices?.has(entry.service_id)) continue;
           const multiplier = memberMultiplierByService.get(entry.service_id) ?? 1;
           const duration = toBucketNumber(entry.billable_duration, 'time_entries.billable_duration');
           if (duration <= 0) continue;

           const result = computeWeightedMinutes(
               {
                   startTime: entry.start_time instanceof Date ? entry.start_time : new Date(entry.start_time),
                   endTime: entry.end_time instanceof Date ? entry.end_time : new Date(entry.end_time),
                   billableDuration: duration,
               },
               multiplier,
               afterHoursRule,
           );
           timeEntriesWeighted += result.weightedMinutes;
       }
   } else {
       // Member-scoped: only entries for the bucket's member services draw.
       const serviceIds = Array.from(memberMultiplierByService.keys());
       if (serviceIds.length > 0) {
           const entries = await db.table('time_entries')
               .where({ tenant, contract_line_id })
               .whereRaw(commercialTimeEntrySql('time_entries'))
               .whereIn('service_id', serviceIds)
               .where('start_time', '>=', periodStartTs)
               .where('start_time', '<', periodEndExclusive)
               .select('entry_id', 'service_id', 'start_time', 'end_time', 'billable_duration');

           for (const entry of entries) {
               const multiplier = memberMultiplierByService.get(entry.service_id) ?? 1;
               const duration = toBucketNumber(entry.billable_duration, 'time_entries.billable_duration');
               if (duration <= 0) continue;

               const result = computeWeightedMinutes(
                   {
                       startTime: entry.start_time instanceof Date ? entry.start_time : new Date(entry.start_time),
                       endTime: entry.end_time instanceof Date ? entry.end_time : new Date(entry.end_time),
                       billableDuration: duration,
                   },
                   multiplier,
                   afterHoursRule,
               );
               timeEntriesWeighted += result.weightedMinutes;
           }
       }
   }

   // 4. Sum weighted usage tracking: quantities at member multiplier (usage
   //    draws have no time span — no after-hours proration).
   let usageTrackingWeighted = 0;

   if (usageRecord.covers_all_services) {
       const usageRecords = await db.table('usage_tracking')
           .where({ tenant, contract_line_id })
           .where('usage_date', '>=', periodStartTs)
           .where('usage_date', '<', periodEndExclusive)
           .select('service_id', 'quantity');

       for (const usage of usageRecords) {
           if (servicesClaimedByOtherBuckets?.has(usage.service_id)) continue;
           if (!lineConfiguredServices?.has(usage.service_id)) continue;
           const multiplier = memberMultiplierByService.get(usage.service_id) ?? 1;
           usageTrackingWeighted += toBucketNumber(usage.quantity, 'usage_tracking.quantity') * multiplier;
       }
   } else {
       const serviceIds = Array.from(memberMultiplierByService.keys());
       if (serviceIds.length > 0) {
           const usageRecords = await db.table('usage_tracking')
               .where({ tenant, contract_line_id })
               .whereIn('service_id', serviceIds)
               .where('usage_date', '>=', periodStartTs)
               .where('usage_date', '<', periodEndExclusive)
               .select('service_id', 'quantity');

           for (const usage of usageRecords) {
               const multiplier = memberMultiplierByService.get(usage.service_id) ?? 1;
               usageTrackingWeighted += toBucketNumber(usage.quantity, 'usage_tracking.quantity') * multiplier;
           }
       }
   }

   // 5. Calculate total minutes used and overage
   const totalMinutesUsed = timeEntriesWeighted + usageTrackingWeighted;
   const totalAvailableMinutes =
       toBucketNumber(total_minutes, 'contract_line_buckets.total_minutes')
       + toBucketNumber(usageRecord.rolled_over_minutes, 'bucket_usage.rolled_over_minutes');
   const newOverageMinutes = Math.max(0, totalMinutesUsed - totalAvailableMinutes);

   return { minutesUsed: totalMinutesUsed, overageMinutes: newOverageMinutes, timeEntriesWeighted, usageTrackingWeighted };
}

/**
 * Recalculates and updates the minutes_used and overage_minutes for a specific bucket usage record
 * based on the sum of associated billable time entries and usage tracking records within its period,
 * recomputed through the weighted burn calculator with the bucket's CURRENT config (re-weighting on
 * reconcile is the intended behavior for in-flight periods).
 *
 * @param trx The Knex transaction object.
 * @param bucketUsageId The ID of the bucket_usage record to reconcile.
 * @throws Error if the tenant context cannot be determined, the record or its pool is not found,
 *         or if the database queries/update fail.
 */
export async function reconcileBucketUsageRecord(
   trx: Knex.Transaction,
   bucketUsageId: string,
   explicitTenant?: string | null
 ): Promise<void> {
   console.log(`Starting reconciliation for bucket usage ID: ${bucketUsageId}`);

   const tenant = await resolveTenant(trx, explicitTenant);
   const { minutesUsed: totalMinutesUsed, overageMinutes: newOverageMinutes, timeEntriesWeighted, usageTrackingWeighted } =
       await calculateBucketUsageRecord(trx, bucketUsageId, tenant);
   console.log(`Reconciliation: Found ${timeEntriesWeighted} weighted minutes from time entries.`);
   console.log(`Reconciliation: Found ${usageTrackingWeighted} weighted minutes from usage tracking.`);
   console.log(`Reconciliation: Calculated total_minutes_used = ${totalMinutesUsed}, new_overage_minutes = ${newOverageMinutes}`);

   // 6. Update Bucket Usage Record
   const updateCount = await tenantDb(trx, tenant).table('bucket_usage')
       .where({
           usage_id: bucketUsageId,
       })
       .update({
           minutes_used: totalMinutesUsed,
           overage_minutes: newOverageMinutes,
       });

   if (updateCount === 0) {
       throw new Error(`Failed to update bucket usage record ID ${bucketUsageId} during reconciliation.`);
   }

   console.log(`Successfully reconciled bucket usage ID: ${bucketUsageId}. New minutes_used: ${totalMinutesUsed}, overage_minutes: ${newOverageMinutes}`);
}

/**
 * Per-service weighted burn contributions for a pool within a period — the draw
 * set and math `reconcileBucketUsageRecord` uses, exposed so the billing engine
 * can attribute pool overage to the services that actually burned it.
 *
 * Draw set (identical to the reconciliation):
 *  - member-scoped pool: the pool's member services;
 *  - catch-all pool: the services configured on the line
 *    (`contract_line_service_configuration`), with members acting as multiplier
 *    overrides, minus services claimed by another pool's explicit membership.
 */
export interface PoolPeriodContribution {
    serviceId: string;
    weightedMinutes: number;
}

export async function computePoolContributionsByService(
    connection: Knex | Knex.Transaction,
    tenant: string,
    opts: {
        /** Optional report scope when a contract line is shared across clients. */
        clientId?: string;
        bucketId: string;
        contractLineId: string;
        coversAllServices: boolean;
        periodStart: Date;
        periodEndExclusive: Date;
    },
): Promise<PoolPeriodContribution[]> {
    const db = tenantDb(connection, tenant);

    const members = await db.table('contract_line_bucket_services')
        .where({ tenant, bucket_id: opts.bucketId })
        .select('service_id', 'burn_multiplier');
    const memberMultiplierByService = new Map<string, number>();
    for (const member of members) {
        memberMultiplierByService.set(
            member.service_id,
            toBucketNumber(member.burn_multiplier, 'contract_line_bucket_services.burn_multiplier'),
        );
    }

    let servicesClaimedByOtherBuckets: Set<string> | null = null;
    let lineConfiguredServices: Set<string> | null = null;
    if (opts.coversAllServices) {
        const otherMembers = await db.table('contract_line_bucket_services')
            .where({ tenant, contract_line_id: opts.contractLineId })
            .whereNot('bucket_id', opts.bucketId)
            .select('service_id');
        servicesClaimedByOtherBuckets = new Set(otherMembers.map((m) => m.service_id));
        lineConfiguredServices = await loadLineConfiguredServiceIds(connection, tenant, opts.contractLineId, opts.periodStart.toISOString().slice(0, 10));
    }

    const afterHoursRule = await loadAfterHoursRuleForBucket(connection as Knex.Transaction, tenant, opts.bucketId);

    const isLineScoped = opts.coversAllServices;
    const memberServiceIds = Array.from(memberMultiplierByService.keys());
    const canDraw = (serviceId: string): boolean => {
        if (servicesClaimedByOtherBuckets?.has(serviceId)) return false;
        if (isLineScoped) return Boolean(lineConfiguredServices?.has(serviceId));
        return true;
    };

    const contributions = new Map<string, number>();
    const addContribution = (serviceId: string, weightedMinutes: number) => {
        contributions.set(serviceId, (contributions.get(serviceId) ?? 0) + weightedMinutes);
    };

    // Time entries: entries on the line inside the period, each run through the
    // weighted calculator with that service's multiplier + the after-hours rule.
    if (isLineScoped || memberServiceIds.length > 0) {
        const entriesQuery = db.table('time_entries')
            .where({ tenant, contract_line_id: opts.contractLineId })
            .whereRaw(commercialTimeEntrySql('time_entries'))
            .where('start_time', '>=', opts.periodStart)
            .where('start_time', '<', opts.periodEndExclusive);
        if (!isLineScoped) {
            entriesQuery.whereIn('service_id', memberServiceIds);
        }
        if (opts.clientId) includeOnlyClientTimeEntries(db, entriesQuery, opts.clientId);
        const entries = await entriesQuery.select('service_id', 'start_time', 'end_time', 'billable_duration');
        for (const entry of entries) {
            if (!canDraw(entry.service_id)) continue;
            const multiplier = memberMultiplierByService.get(entry.service_id) ?? 1;
            const duration = toBucketNumber(entry.billable_duration, 'time_entries.billable_duration');
            if (duration <= 0) continue;
            const result = computeWeightedMinutes(
                {
                    startTime: entry.start_time instanceof Date ? entry.start_time : new Date(entry.start_time),
                    endTime: entry.end_time instanceof Date ? entry.end_time : new Date(entry.end_time),
                    billableDuration: duration,
                },
                multiplier,
                afterHoursRule,
            );
            addContribution(entry.service_id, result.weightedMinutes);
        }
    }

    // Usage tracking: quantities at member multiplier (no time span).
    if (isLineScoped || memberServiceIds.length > 0) {
        const usageQuery = db.table('usage_tracking')
            .where({ tenant, contract_line_id: opts.contractLineId })
            .where('usage_date', '>=', opts.periodStart)
            .where('usage_date', '<', opts.periodEndExclusive);
        if (!isLineScoped) {
            usageQuery.whereIn('service_id', memberServiceIds);
        }
        if (opts.clientId) usageQuery.where('client_id', opts.clientId);
        const usageRows = await usageQuery.select('service_id', 'quantity');
        for (const usage of usageRows) {
            if (!canDraw(usage.service_id)) continue;
            const multiplier = memberMultiplierByService.get(usage.service_id) ?? 1;
            addContribution(usage.service_id, toBucketNumber(usage.quantity, 'usage_tracking.quantity') * multiplier);
        }
    }

    return Array.from(contributions.entries())
        .map(([serviceId, weightedMinutes]) => ({ serviceId, weightedMinutes }));
}

/**
 * Settle the pool ledger for time that belongs to a repaired configuration.
 *
 * The contract line service repair makes a service count as configured from
 * its start date. Time entered for it before the repair was never drawn from a
 * pool, and a pool row another service created in the same period holds only
 * that service's minutes. Billing takes the repaired service's time off the
 * hourly charge once a pool covers it, so the pool period must hold it first:
 * every recorded minute is on the hourly charge or in the ledger, never
 * neither and never both.
 *
 * For each repaired service's entries inside the window this finds or creates
 * the pool period row the save path would have used, then rebuilds that row
 * from the recorded time with `calculateBucketUsageRecord`: the same
 * period-aware configured-service set and weighting as any other
 * reconciliation. A row that already matches is not written. The caller passes
 * only repaired services whose repair is in effect for the period, so earlier
 * periods are never reconciled into the new behaviour.
 *
 * Returns the usage ids whose stored totals changed.
 */
export async function reconcileRepairedPoolDraws(
    trx: Knex.Transaction,
    tenant: string,
    opts: {
        clientId: string;
        contractLineId: string;
        repairedServiceIds: readonly string[];
        periodStart: Date;
        periodEndExclusive: Date;
    },
): Promise<string[]> {
    if (opts.repairedServiceIds.length === 0) return [];
    const db = tenantDb(trx, tenant);
    const entriesQuery = db.table('time_entries')
        .where({ tenant, contract_line_id: opts.contractLineId })
        .whereRaw(commercialTimeEntrySql('time_entries'))
        .whereIn('service_id', [...opts.repairedServiceIds])
        .where('start_time', '>=', opts.periodStart)
        .where('start_time', '<', opts.periodEndExclusive)
        .where('billable_duration', '>', 0);
    // Only the billed client's time: a shared line's other clients are not settled here.
    includeOnlyClientTimeEntries(db, entriesQuery, opts.clientId);
    const entries = await entriesQuery.select('service_id', 'start_time');

    const usageIds = new Set<string>();
    const seen = new Set<string>();
    for (const entry of entries) {
        const instant = entry.start_time instanceof Date ? entry.start_time : new Date(String(entry.start_time));
        const key = `${entry.service_id}:${instant.toISOString().slice(0, 10)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
            const record = await findOrCreateCurrentBucketUsageRecord(
                trx, opts.clientId, entry.service_id, instant.toISOString(), opts.contractLineId, tenant,
            );
            usageIds.add(record.usage_id);
        } catch (error) {
            // A service no pool covers has no ledger to settle.
            if (error instanceof BucketUsageError && error.code === 'NO_ACTIVE_CONTRACT_LINE') continue;
            throw error;
        }
    }

    const changed: string[] = [];
    for (const usageId of usageIds) {
        const stored = await db.table('bucket_usage').where({ usage_id: usageId })
            .first<{ minutes_used: DbNumeric; overage_minutes: DbNumeric }>('minutes_used', 'overage_minutes');
        const calculated = await calculateBucketUsageRecord(trx, usageId, tenant);
        if (
            stored
            && toBucketNumber(stored.minutes_used, 'bucket_usage.minutes_used') === calculated.minutesUsed
            && toBucketNumber(stored.overage_minutes, 'bucket_usage.overage_minutes') === calculated.overageMinutes
        ) continue;
        await reconcileBucketUsageRecord(trx, usageId, tenant);
        changed.push(usageId);
        changed.push(...await carryRolloverForward(trx, tenant, usageId));
    }
    return changed;
}

/**
 * Has the pool period already been invoiced? A recurring service period of the
 * line that overlaps it is billed or linked to an invoice, or the line's time
 * in it is flagged invoiced. Tenant is in every predicate.
 */
async function isPoolPeriodInvoiced(
    trx: Knex.Transaction,
    tenant: string,
    row: { contract_line_id: string; client_id: string | null; period_start: unknown; period_end: unknown },
): Promise<boolean> {
    const db = tenantDb(trx, tenant);
    const startISO = toISODate(toPlainDate(row.period_start as ISO8601String));
    const endExclusive = toISODate(toPlainDate(row.period_end as ISO8601String).add({ days: 1 }));
    const billedPeriod = await db.table('recurring_service_periods')
        .where({ tenant, obligation_id: row.contract_line_id })
        .where(function () {
            this.where('lifecycle_state', 'billed').orWhereNotNull('invoice_charge_detail_id');
        })
        .where('service_period_start', '<', endExclusive)
        .where('service_period_end', '>', startISO)
        .first('record_id');
    if (billedPeriod) return true;
    const invoicedQuery = db.table('time_entries')
        .where({ tenant, contract_line_id: row.contract_line_id, invoiced: true })
        .where('start_time', '>=', new Date(`${startISO}T00:00:00.000Z`))
        .where('start_time', '<', new Date(`${endExclusive}T00:00:00.000Z`));
    if (row.client_id) includeOnlyClientTimeEntries(db, invoicedQuery, row.client_id);
    return Boolean(await invoicedQuery.first('entry_id'));
}

/**
 * A corrected period changes what it leaves unused, so the next period's
 * rollover allowance has to follow. Walk forward through the contiguous later
 * periods of the same pool: each open period takes `max(0, included - used)`
 * of the one before it and is recalculated. The walk stops at the first period
 * that is already invoiced (it is never altered, so nothing after it moves) and
 * at the first period whose allowance already matches (idempotent: a second
 * reconciliation writes nothing). Returns the usage ids it changed.
 */
async function carryRolloverForward(
    trx: Knex.Transaction,
    tenant: string,
    usageId: string,
): Promise<string[]> {
    const db = tenantDb(trx, tenant);
    const load = async (id: string) => {
        const query = db.table('bucket_usage as bu');
        db.tenantJoin(query, 'contract_line_buckets as clb', 'clb.bucket_id', 'bu.bucket_id');
        return query.where('bu.usage_id', id).first(
            'bu.usage_id', 'bu.bucket_id', 'bu.client_id', 'bu.contract_line_id', 'bu.period_start', 'bu.period_end',
            'bu.minutes_used', 'bu.rolled_over_minutes', 'clb.total_minutes', 'clb.allow_rollover',
        );
    };
    let previous = await load(usageId);
    if (!previous || !previous.allow_rollover) return [];
    const changed: string[] = [];
    for (;;) {
        const candidate = await db.table('bucket_usage')
            .where({ tenant, bucket_id: previous.bucket_id })
            .where('period_start', '>', previous.period_start)
            .orderBy('period_start', 'asc')
            .first('usage_id', 'client_id', 'contract_line_id', 'period_start', 'period_end', 'rolled_over_minutes');
        if (!candidate) break;
        const adjacent = toISODate(toPlainDate(candidate.period_start))
            === toISODate(toPlainDate(previous.period_end).add({ days: 1 }));
        if (!adjacent) break;
        if (await isPoolPeriodInvoiced(trx, tenant, candidate)) break;
        const expected = Math.max(
            0,
            toBucketNumber(previous.total_minutes, 'contract_line_buckets.total_minutes')
            - toBucketNumber(previous.minutes_used, 'bucket_usage.minutes_used'),
        );
        if (toBucketNumber(candidate.rolled_over_minutes, 'bucket_usage.rolled_over_minutes') === expected) break;
        await db.table('bucket_usage').where({ usage_id: candidate.usage_id }).update({ rolled_over_minutes: expected });
        await reconcileBucketUsageRecord(trx, candidate.usage_id, tenant);
        changed.push(candidate.usage_id);
        previous = await load(candidate.usage_id);
        if (!previous) break;
    }
    return changed;
}
