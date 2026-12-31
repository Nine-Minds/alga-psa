'use server'

import { Knex } from 'knex';
import { resolveEffectiveBillingTiming } from '@alga-psa/shared/billingClients/contractLineTimingRule';
import { Temporal } from '@js-temporal/polyfill';
import { createTenantKnex, tenantDb, resolveEffectiveTimeZone } from '@alga-psa/db';
import { ISO8601String, type IInactiveLineWorkNotice, type ILateHourlyTimeNotice } from '@alga-psa/types';
import { commercialTimeEntrySql } from '@alga-psa/types';
import { toPlainDate, toISODate } from '@alga-psa/core';
import { whereLiveClientCadenceRecurringLine } from '@alga-psa/shared/billingClients/liveClientCadenceRecurringLine';
import { resolveInvoiceProfileScope } from '../lib/billing/billingProfileInvoiceScope';
import { resolveRecurringLineLandingProfile, type InvoiceProfileScope } from '@alga-psa/shared/billingClients/invoiceProfileScope';
import { resolveInvoiceDueDate } from '../lib/billing/invoiceDueDate';
import { withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
    IBillingCharge,
    IBucketCharge,
    IPrepaidBlockCharge,
    IUsageBasedCharge,
    ITimeBasedCharge,
    IFixedPriceCharge,
    BillingCycleType,
    DuePosition,
    IClientContractLineCycle,
    IRecurringDueWorkInvoiceCandidate,
    IRecurringDueWorkMaterializationGap,
    IRecurringDueWorkPaginatedResponse,
    IRecurringDueWorkRow,
    IRecurringScopedDuePeriodSelection,
    RecurringDueWorkChargeType,
    RECURRING_RANGE_SEMANTICS,
} from '@alga-psa/types';
import { DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES } from '@alga-psa/types';
import { fetchPrepaidBlockIssuanceDueWorkRows } from '../lib/prepaidBlockDueWork';
import { findRecurringInvoiceBillingCycles } from '../lib/billing/recurringInvoiceBillingCycle';
import { assignUnresolvedWorkToWindows, type UnresolvedWork } from '../lib/billing/unresolvedWorkWindows';
import { recurringInvoiceScopeKey } from '../lib/billing/recurringInvoiceScopeKey';
import { resolvePrepaidBlockBusinessDate } from '../lib/prepaidBlockDates';
import { TaxService } from '../services/taxService';
import { calculatePreviewTaxAfterDiscounts, type AutomaticDiscountInput, type TaxableChargeInput } from '../lib/billing/taxAfterDiscounts';
import { fetchStrandedArrearsOnlyLineGaps } from './arrearsOnlyLineGaps';
import { ITaxCalculationResult } from '@alga-psa/types';
import {
    buildRecurringDueWorkRow,
} from '@alga-psa/shared/billingClients/recurringDueWork';
import { groupDueServicePeriodsForInvoiceCandidates } from '@alga-psa/shared/billingClients/recurringTiming';
import { evaluateCalendarMonthEndEarlyCloseEligibility } from '@alga-psa/shared/billingClients/calendarMonthEndClosePolicy';
import {
    listCanonicalClientCadenceWindowPeriods,
    listUnmaterializedClientCadenceWindowLineIds,
} from '../lib/billing/clientCadenceWindowMaterialization';
import {
    buildClientCadenceDueSelectionInput,
    buildContractCadenceDueSelectionInput,
} from '@alga-psa/shared/billingClients/recurringRunExecutionIdentity';
import {
    buildRecurringServicePeriodPeriodKey,
    buildRecurringServicePeriodScheduleKey,
} from '@alga-psa/shared/billingClients/recurringServicePeriodKeys';
import { loadLineCycleOverridesByClient } from '@alga-psa/shared/billingClients/billingProfileCadence';
import {
    loadClientCadenceLineRules,
    isClientCadenceLineExpectedInWindow,
} from '@alga-psa/shared/billingClients/clientCadenceScheduleRegeneration';
import { BillingEngine, createFixedChargePreviewSession } from '../lib/billing/billingEngine';
import { findLateApprovedHourlyTime } from '../lib/billing/lateHourlyTime';
import { findUnbilledWorkOnInactiveLines } from '../lib/billing/inactiveLineWork';
import {
    isProbeOutcomeNoBillableActivity,
    probeRecurringBillableActivity,
    type BillableActivityProbeTarget,
} from '../lib/billing/recurringBillableActivityProbe';
import {
    detectRecurringApprovalBlockers,
    detectRecurringApprovalWarnings,
    detectStalePendingPrepaidBlockWarnings,
    formatApprovalBlockedReason,
    type RecurringApprovalBlockerCounts,
    type RecurringApprovalWarnings,
} from './recurringApprovalBlockers';
import {
    permissionError,
    type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

// Types for paginated billing periods
export interface BillingPeriodWithMeta extends IClientContractLineCycle {
    client_name: string;
    period_start_date: ISO8601String;
    period_end_date: ISO8601String;
    can_generate: boolean;
    is_early: boolean;
    /** False once a cycle change retired the window. */
    is_active?: boolean;
}

export interface BillingPeriodDateRange {
    from?: ISO8601String;
    to?: ISO8601String;
}

export interface FetchBillingPeriodsOptions {
    page?: number;
    pageSize?: number;
    searchTerm?: string;
    dateRange?: BillingPeriodDateRange;
}

export interface PaginatedBillingPeriodsResult {
    periods: BillingPeriodWithMeta[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
}

export interface FetchRecurringDueWorkOptions extends FetchBillingPeriodsOptions {
    /**
     * Case-insensitive substring filter on the invoice candidate's client name,
     * applied to the full candidate set before pagination. Deliberately separate
     * from `searchTerm`, which narrows the candidate billing periods that also
     * drive `materializationGaps` and cadence-gap blocking.
     */
    clientName?: string;
    /** Only this client's work, its materialization gaps included; narrowed in SQL. */
    clientId?: string;
    /** One candidate per invoice: obligations that cannot share an invoice are never listed together. */
    splitByInvoiceScope?: boolean;
}
export type PaginatedRecurringDueWorkResult = IRecurringDueWorkPaginatedResponse;
export type RecurringDueWorkMaterializationGap = IRecurringDueWorkMaterializationGap;

interface PersistedRecurringDueWorkDbRow {
    record_id: string;
    schedule_key: string;
    period_key: string;
    lifecycle_state: string;
    reason_code?: string | null;
    cadence_owner: 'client' | 'contract';
    due_position: DuePosition;
    service_period_start: ISO8601String;
    service_period_end: ISO8601String;
    activity_window_start?: ISO8601String | null;
    activity_window_end?: ISO8601String | null;
    invoice_window_start: ISO8601String;
    invoice_window_end: ISO8601String;
    client_id: string;
    client_name: string;
    billing_cycle_id?: string | null;
    contract_id?: string | null;
    contract_name?: string | null;
    contract_line_id?: string | null;
    contract_line_name?: string | null;
    contract_line_type?: string | null;
    charge_family?: string | null;
    is_system_managed_default?: boolean | null;
    client_contract_id?: string | null;
    po_required?: boolean | null;
    currency_code?: string | null;
    tax_source?: string | null;
    export_shape_key?: string | null;
}

interface RecurringDueWorkGroupingMetadata {
    contractLineId?: string | null;
    clientContractId?: string | null;
    purchaseOrderScopeKey?: string | null;
    currencyCode?: string | null;
    taxSource?: string | null;
    exportShapeKey?: string | null;
}

function buildPersistedRowAttribution(row: PersistedRecurringDueWorkDbRow): NonNullable<IRecurringDueWorkRow['attribution']> {
    const missingFields: string[] = [];
    const hasContractId = Boolean(row.contract_id?.trim());
    const hasContractName = Boolean(row.contract_name?.trim());
    const hasContractLineId = Boolean(row.contract_line_id?.trim());
    const hasContractLineName = Boolean(row.contract_line_name?.trim());
    const hasSystemManagedMarker = row.is_system_managed_default === true;

    if (!hasContractId) {
        missingFields.push('contractId');
    }
    if (!hasContractName) {
        missingFields.push('contractName');
    }
    if (!hasContractLineId) {
        missingFields.push('contractLineId');
    }
    if (!hasContractLineName) {
        missingFields.push('contractLineName');
    }

    const isComplete = missingFields.length === 0;
    const source: 'explicit_contract' | 'system_managed_default_contract' | null =
        hasContractId || hasContractLineId || hasContractName || hasContractLineName
            ? (hasSystemManagedMarker ? 'system_managed_default_contract' : 'explicit_contract')
            : null;

    return {
        source,
        label: source === 'system_managed_default_contract'
            ? 'System-managed default contract'
            : source === 'explicit_contract'
                ? 'Explicit contract'
                : null,
        isComplete,
        missingFields,
    };
}

function buildBackfillSuppressionKey(input: {
    clientId: string;
    billingCycleId?: string | null;
    servicePeriodStart: ISO8601String;
    servicePeriodEnd: ISO8601String;
    invoiceWindowStart: ISO8601String;
    invoiceWindowEnd: ISO8601String;
}) {
    const servicePeriodStart = normalizeDateOnly(input.servicePeriodStart);
    const servicePeriodEnd = normalizeDateOnly(input.servicePeriodEnd);
    const invoiceWindowStart = normalizeDateOnly(input.invoiceWindowStart);
    const invoiceWindowEnd = normalizeDateOnly(input.invoiceWindowEnd);

    if (!servicePeriodStart || !servicePeriodEnd || !invoiceWindowStart || !invoiceWindowEnd) {
        return null;
    }

    return [
        input.clientId,
        input.billingCycleId ?? '',
        servicePeriodStart,
        servicePeriodEnd,
        invoiceWindowStart,
        invoiceWindowEnd,
    ].join('|');
}

function buildUnresolvedRowAttribution(): NonNullable<IRecurringDueWorkRow['attribution']> {
    return {
        source: 'unresolved',
        label: 'Unresolved work',
        isComplete: true,
        missingFields: [],
    };
}

type ClientBillingMetadata = {
    currencyCode: string | null;
    taxSource: string | null;
};

interface ClientCadenceRecurringLineActivityRow {
    client_id: string;
    client_contract_line_id: string;
    contract_id: string;
    start_date?: ISO8601String | null;
    end_date?: ISO8601String | null;
    cadence_owner?: 'client' | 'contract' | null;
    billing_frequency?: string | null;
    billing_timing?: string | null;
    contract_line_type?: string | null;
}

type BillingQueryExecutor = Knex | Knex.Transaction;

function applyBillingPeriodSearchAndDateFilters(
    query: Knex.QueryBuilder,
    options: Pick<FetchBillingPeriodsOptions, 'searchTerm' | 'dateRange'>,
    params: {
        clientNameColumn: string;
        dateColumn: string;
    },
) {
    const { searchTerm = '', dateRange } = options;

    if (searchTerm.trim()) {
        const searchPattern = `%${searchTerm.trim().toLowerCase()}%`;
        query.whereRaw(`LOWER(${params.clientNameColumn}) LIKE ?`, [searchPattern]);
    }

    if (dateRange?.from) {
        query.whereRaw(`DATE(${params.dateColumn}) >= ?`, [dateRange.from]);
    }
    if (dateRange?.to) {
        query.whereRaw(`DATE(${params.dateColumn}) <= ?`, [dateRange.to]);
    }

    return query;
}

function normalizeDateOnly(value?: unknown) {
    if (!value) {
        return null;
    }

    if (value instanceof Date) {
        return value.toISOString().slice(0, 10) as ISO8601String;
    }

    return String(value).slice(0, 10) as ISO8601String;
}

function rangesOverlap(input: {
    rangeStart?: ISO8601String | null;
    rangeEnd?: ISO8601String | null;
    windowStart: ISO8601String;
    windowEnd: ISO8601String;
}) {
    const rangeStart = normalizeDateOnly(input.rangeStart);
    const rangeEnd = normalizeDateOnly(input.rangeEnd);
    const windowStart = normalizeDateOnly(input.windowStart);
    const windowEnd = normalizeDateOnly(input.windowEnd);

    if (!windowStart || !windowEnd) {
        return false;
    }

    if (rangeStart && rangeStart >= windowEnd) {
        return false;
    }

    if (rangeEnd && rangeEnd < windowStart) {
        return false;
    }

    return true;
}

function buildAvailableBillingPeriodsBaseQuery(
    trx: BillingQueryExecutor,
    tenant: string,
    options: FetchRecurringDueWorkOptions,
) {
    const db = tenantDb(trx, tenant);
    const query = db.table('client_billing_cycles as cbc');
    db.tenantJoin(query, 'clients as c', 'c.client_id', 'cbc.client_id');
    db.tenantJoin(query, 'invoices as i', 'i.billing_cycle_id', 'cbc.billing_cycle_id', { type: 'left' });

    query
        .whereNotNull('cbc.period_end_date')
        .whereNull('i.invoice_id');
    if (options.clientId) {
        query.where('cbc.client_id', options.clientId);
    }

    return applyBillingPeriodSearchAndDateFilters(query, options, {
        clientNameColumn: 'c.client_name',
        dateColumn: 'cbc.period_end_date',
    });
}

async function fetchAvailableBillingPeriodsUnpaginated(
    trx: BillingQueryExecutor,
    tenant: string,
    options: FetchRecurringDueWorkOptions,
): Promise<BillingPeriodWithMeta[]> {
    const currentDate = toISODate(Temporal.Now.plainDateISO());
    const currentPlainDate = toPlainDate(currentDate);

    const periods = await buildAvailableBillingPeriodsBaseQuery(trx, tenant, options)
        .select(
            'cbc.client_id',
            'c.client_name',
            'cbc.billing_cycle_id',
            'cbc.billing_cycle',
            'cbc.period_start_date',
            'cbc.period_end_date',
            'cbc.effective_date',
            'cbc.is_active',
            'cbc.tenant'
        )
        .orderBy('cbc.period_end_date', 'desc')
        .orderBy('cbc.period_start_date', 'desc')
        .orderBy('cbc.billing_cycle_id', 'asc');

    return periods.map((period: any): BillingPeriodWithMeta => {
        const normalizedPeriodStartDate = normalizeDateOnly(period.period_start_date) ?? '' as ISO8601String;
        const normalizedPeriodEndDate = normalizeDateOnly(period.period_end_date) ?? '' as ISO8601String;
        const normalizedEffectiveDate = normalizeDateOnly(period.effective_date)
            ?? normalizedPeriodStartDate;
        const normalizedPeriod = {
            ...period,
            period_start_date: normalizedPeriodStartDate,
            period_end_date: normalizedPeriodEndDate,
            effective_date: normalizedEffectiveDate,
        };

        if (!normalizedPeriodStartDate || !normalizedPeriodEndDate) {
            return {
                ...normalizedPeriod,
                can_generate: false,
                is_early: false
            };
        }

        try {
            const periodEndDate = toPlainDate(normalizedPeriodEndDate);
            return {
                ...normalizedPeriod,
                can_generate: true,
                is_early: Temporal.PlainDate.compare(periodEndDate, currentPlainDate) > 0
            };
        } catch (error) {
            return {
                ...normalizedPeriod,
                can_generate: false,
                is_early: false
            };
        }
    });
}

async function fetchPersistedRecurringDueWorkDbRows(
    trx: BillingQueryExecutor,
    tenant: string,
    options: FetchRecurringDueWorkOptions,
): Promise<PersistedRecurringDueWorkDbRow[]> {
    const dueStates = [...DEFAULT_RECURRING_SERVICE_PERIOD_DUE_SELECTION_STATES];

    const db = tenantDb(trx, tenant);
    const contractLineRowsQuery = db.table('recurring_service_periods as rsp');
    db.tenantJoin(contractLineRowsQuery, 'contract_lines as cl', 'cl.contract_line_id', 'rsp.obligation_id');
    db.tenantJoin(contractLineRowsQuery, 'contracts as ct', 'ct.contract_id', 'cl.contract_id');
    db.tenantJoin(contractLineRowsQuery, 'clients as c', 'c.client_id', 'ct.owner_client_id');
    db.tenantJoin(contractLineRowsQuery, 'client_contracts as cc', 'cc.contract_id', 'ct.contract_id', {
        type: 'left',
        on(join) {
            join.andOn('cc.client_id', '=', 'c.client_id')
                .andOn('cc.is_active', '=', trx.raw('?', [true]));
        },
    });
    db.tenantJoin(contractLineRowsQuery, 'client_tax_settings as cts', 'cts.client_id', 'c.client_id', { type: 'left' });
    db.tenantJoin(contractLineRowsQuery, 'client_billing_cycles as cbc', 'cbc.client_id', 'c.client_id', {
        type: 'left',
        on(join) {
            join.andOn('cbc.period_start_date', '=', 'rsp.invoice_window_start')
                .andOn('cbc.period_end_date', '=', 'rsp.invoice_window_end');
        },
    });
    contractLineRowsQuery
        // Deleting a draft reopens its periods, also when the line was deactivated meanwhile.
        .where('cl.is_active', true)
        .where((builder) =>
            builder.whereNull('ct.is_system_managed_default').orWhere('ct.is_system_managed_default', false),
        )
        .whereIn('rsp.lifecycle_state', dueStates)
        .whereNull('rsp.invoice_charge_detail_id')
        .select(
            'rsp.record_id',
            'rsp.schedule_key',
            'rsp.period_key',
            'rsp.lifecycle_state',
            'rsp.reason_code',
            'rsp.charge_family',
            'rsp.cadence_owner',
            'rsp.due_position',
            'rsp.service_period_start',
            'rsp.service_period_end',
            'rsp.activity_window_start',
            'rsp.activity_window_end',
            'rsp.invoice_window_start',
            'rsp.invoice_window_end',
            'c.client_id',
            'c.client_name',
            'cbc.billing_cycle_id',
            'ct.contract_id',
            'ct.contract_name',
            'ct.is_system_managed_default',
            'cl.contract_line_id',
            'cl.contract_line_name',
            'cl.contract_line_type',
            'cc.client_contract_id',
            'cc.po_required',
            'ct.currency_code',
            'cts.tax_source_override as tax_source',
        );

    if (options.clientId) {
        contractLineRowsQuery.where('c.client_id', options.clientId);
    }

    applyBillingPeriodSearchAndDateFilters(contractLineRowsQuery, options, {
        clientNameColumn: 'c.client_name',
        dateColumn: 'rsp.service_period_start',
    });

    const dueRows = await contractLineRowsQuery as PersistedRecurringDueWorkDbRow[];

    // The client_billing_cycles left-join matches on invoice window dates, so
    // duplicate cycle rows for the same period fan a single persisted
    // recurring_service_periods record out into several due-work rows that
    // share an execution identity but disagree on billing_cycle_id. One
    // persisted record is one obligation: collapse the fan-out per record_id,
    // preferring a resolved billing cycle and then the lowest id so repeated
    // reads stay deterministic.
    const rowsByRecordId = new Map<string, PersistedRecurringDueWorkDbRow>();
    for (const row of dueRows) {
        const existing = rowsByRecordId.get(row.record_id);
        if (!existing) {
            rowsByRecordId.set(row.record_id, row);
            continue;
        }

        const rowCycle = row.billing_cycle_id ?? null;
        const existingCycle = existing.billing_cycle_id ?? null;
        const rowWins = existingCycle === null
            ? rowCycle !== null
            : rowCycle !== null && rowCycle < existingCycle;
        if (rowWins) {
            rowsByRecordId.set(row.record_id, row);
        }
    }

    return Array.from(rowsByRecordId.values());
}

async function fetchClientCadenceMaterializationGaps(
    trx: BillingQueryExecutor,
    tenant: string,
    candidateBillingPeriods: BillingPeriodWithMeta[],
): Promise<RecurringDueWorkMaterializationGap[]> {
    if (candidateBillingPeriods.length === 0) {
        return [];
    }

    const clientIds = Array.from(new Set(candidateBillingPeriods.map((period) => period.client_id).filter(Boolean)));
    if (clientIds.length === 0) {
        return [];
    }

    const db = tenantDb(trx, tenant);
    const activeRecurringRowsQuery = db.table('client_contracts as cc');
    // template_contract_id is provenance only; live recurring rows belong to the
    // client-owned contract and its cloned contract_lines.
    db.tenantJoin(activeRecurringRowsQuery, 'contracts as ct', 'ct.contract_id', 'cc.contract_id');
    db.tenantJoin(activeRecurringRowsQuery, 'contract_lines as cl', 'cl.contract_id', 'ct.contract_id');

    const activeRecurringRows = await whereLiveClientCadenceRecurringLine(
        activeRecurringRowsQuery.whereIn('cc.client_id', clientIds),
    )
        .whereNotNull('cl.billing_frequency')
        .select(
            'cc.client_id',
            'cl.contract_line_id as client_contract_line_id',
            'cl.contract_id as contract_id',
            'cc.start_date',
            'cc.end_date',
            'cl.cadence_owner',
            'cl.billing_frequency',
            'cl.billing_timing',
            'cl.contract_line_type',
        ) as ClientCadenceRecurringLineActivityRow[];

    const recurringClientsById = new Map<string, ClientCadenceRecurringLineActivityRow[]>();
    for (const row of activeRecurringRows) {
        if (!row.client_id) {
            continue;
        }

        const clientRows = recurringClientsById.get(row.client_id) ?? [];
        clientRows.push(row);
        recurringClientsById.set(row.client_id, clientRows);
    }

    // Load once per client, not once per line/window. The boundary is per
    // CONTRACT: a line added to an already-billed contract starts after that
    // contract's ledger, but another contract's invoices must not hide a new
    // contract's first partial period. Must match regeneration/repair or gaps
    // never clear.
    const cycleOverridesByClient = await loadLineCycleOverridesByClient(trx, tenant, { clientIds });
    const lineRulesByClient = new Map(await Promise.all(clientIds.map(async (clientId) => [
        clientId,
        await loadClientCadenceLineRules(trx, {
            tenant,
            clientId,
            cycleOverrides: cycleOverridesByClient.get(clientId) ?? new Map(),
        }),
    ] as const)));
    const fallbackStart = new Date().toISOString();

    const materializationGaps: RecurringDueWorkMaterializationGap[] = [];
    const sortedPeriodsByClient = new Map<string, BillingPeriodWithMeta[]>();

    for (const period of candidateBillingPeriods) {
        const clientPeriods = sortedPeriodsByClient.get(period.client_id) ?? [];
        clientPeriods.push(period);
        sortedPeriodsByClient.set(period.client_id, clientPeriods);
    }

    for (const [clientId, periods] of sortedPeriodsByClient) {
        periods.sort((left, right) => left.period_start_date.localeCompare(right.period_start_date));
        sortedPeriodsByClient.set(clientId, periods);
    }

    for (const period of candidateBillingPeriods) {
        // No line is expected in a window that a cycle change retired.
        if (period.is_active === false) {
            continue;
        }
        const recurringRows = recurringClientsById.get(period.client_id) ?? [];
        const clientPeriods = sortedPeriodsByClient.get(period.client_id) ?? [];
        const currentPeriodIndex = clientPeriods.findIndex(
            (candidatePeriod) => candidatePeriod.billing_cycle_id === period.billing_cycle_id,
        );
        const lineRules = lineRulesByClient.get(period.client_id)!;

        for (const row of recurringRows) {
            // Billing profiles can bill on different cycles: a window counts only
            // for the lines on its cycle, and so does the window before it.
            const billsInWindow = (candidate: BillingPeriodWithMeta) => lineRules.billsInWindow(
                row.client_contract_line_id, candidate.period_start_date, candidate.period_end_date,
            );
            if (!billsInWindow(period)) {
                continue;
            }
            let previousPeriodIndex = currentPeriodIndex - 1;
            while (previousPeriodIndex >= 0 && !billsInWindow(clientPeriods[previousPeriodIndex])) {
                previousPeriodIndex -= 1;
            }
            const previousPeriod = clientPeriods[previousPeriodIndex] ?? null;
            const duePosition = resolveEffectiveBillingTiming(row.contract_line_type, row.billing_timing ?? 'advance');
            const servicePeriodForGap = duePosition === 'arrears' ? previousPeriod : period;
            const invoiceWindowForGap = duePosition === 'arrears' ? period : period;

            if (!servicePeriodForGap || !invoiceWindowForGap) {
                continue;
            }

            if (!rangesOverlap({
                rangeStart: row.start_date ?? null,
                rangeEnd: row.end_date ?? null,
                windowStart: servicePeriodForGap.period_start_date,
                windowEnd: servicePeriodForGap.period_end_date,
            })) {
                continue;
            }

            if (!isClientCadenceLineExpectedInWindow({
                duePosition,
                assignmentStart: row.start_date,
                assignmentEnd: row.end_date ? normalizeDateOnly(row.end_date) : null,
                billedBoundaryEnd: lineRules.billedBoundaryFor({
                    contractLineId: row.client_contract_line_id,
                    contractId: row.contract_id,
                }),
                fallbackStart,
                windowStart: invoiceWindowForGap.period_start_date,
                windowEnd: invoiceWindowForGap.period_end_date,
            })) {
                continue;
            }

            const scheduleKey = buildRecurringServicePeriodScheduleKey({
                tenant,
                obligationId: row.client_contract_line_id,
                cadenceOwner: 'client',
                duePosition: duePosition as DuePosition,
            });
            const periodKey = buildRecurringServicePeriodPeriodKey({
                start: servicePeriodForGap.period_start_date,
                end: servicePeriodForGap.period_end_date,
            });
            const selectorInput = buildClientCadenceDueSelectionInput({
                clientId: period.client_id,
                scheduleKey,
                periodKey,
                windowStart: invoiceWindowForGap.period_start_date,
                windowEnd: invoiceWindowForGap.period_end_date,
            });
            const dueWorkRow = buildRecurringDueWorkRow({
                selectorInput,
                cadenceSource: 'client_schedule',
                duePosition,
                billingCycleId: invoiceWindowForGap.billing_cycle_id ?? null,
                servicePeriodStart: servicePeriodForGap.period_start_date,
                servicePeriodEnd: servicePeriodForGap.period_end_date,
                clientName: period.client_name,
                scheduleKey,
                periodKey,
                canGenerate: false,
            });

            materializationGaps.push({
                executionIdentityKey: dueWorkRow.executionIdentityKey,
                selectionKey: dueWorkRow.selectionKey,
                clientId: dueWorkRow.clientId,
                clientName: dueWorkRow.clientName ?? null,
                scheduleKey,
                periodKey,
                billingCycleId: dueWorkRow.billingCycleId ?? null,
                invoiceWindowStart: dueWorkRow.invoiceWindowStart,
                invoiceWindowEnd: dueWorkRow.invoiceWindowEnd,
                servicePeriodStart: dueWorkRow.servicePeriodStart,
                servicePeriodEnd: dueWorkRow.servicePeriodEnd,
                reason: 'missing_service_period_materialization',
                detail:
                    "This client's billing schedule changed, so these charges are out of date and need to be rebuilt before they can be invoiced.",
            });
        }
    }

    return materializationGaps;
}

async function filterRepairableMaterializationGaps(
    trx: BillingQueryExecutor,
    tenant: string,
    gaps: RecurringDueWorkMaterializationGap[],
): Promise<RecurringDueWorkMaterializationGap[]> {
    if (gaps.length === 0) {
        return gaps;
    }

    const db = tenantDb(trx, tenant);
    const scheduleKeys = Array.from(new Set(gaps.map((gap) => gap.scheduleKey).filter(Boolean)));
    const periodKeys = Array.from(new Set(gaps.map((gap) => gap.periodKey).filter(Boolean)));

    const liveRows = await db.table('recurring_service_periods')
        .whereIn('schedule_key', scheduleKeys)
        .whereIn('period_key', periodKeys)
        .whereNotIn('lifecycle_state', ['superseded', 'archived'])
        .select('schedule_key', 'period_key') as Array<{
            schedule_key: string;
            period_key: string;
        }>;

    const liveGapKeys = new Set(
        liveRows.map((row) => `${row.schedule_key}:${row.period_key}`),
    );

    const billedRows = await db.table('recurring_service_periods')
        .whereIn('schedule_key', scheduleKeys)
        .where((builder) => {
            builder.where('lifecycle_state', 'billed')
                .orWhereNotNull('invoice_charge_detail_id');
        })
        .select('schedule_key', 'service_period_end') as Array<{
            schedule_key: string;
            service_period_end: ISO8601String | null;
        }>;

    const billedBoundaryByScheduleKey = new Map<string, ISO8601String>();
    for (const row of billedRows) {
        if (!row.service_period_end) {
            continue;
        }

        const rowBoundary = normalizeDateOnly(row.service_period_end) as ISO8601String;
        const currentBoundary = billedBoundaryByScheduleKey.get(row.schedule_key);
        if (!currentBoundary || rowBoundary > currentBoundary) {
            billedBoundaryByScheduleKey.set(row.schedule_key, rowBoundary);
        }
    }

    return gaps.filter((gap) => {
        if (liveGapKeys.has(`${gap.scheduleKey}:${gap.periodKey}`)) {
            return false;
        }

        const billedBoundary = billedBoundaryByScheduleKey.get(gap.scheduleKey);
        return !billedBoundary || gap.servicePeriodEnd > billedBoundary;
    });
}

/**
 * Stamp each contract-line row with the invoice profile it lands on, through
 * the shared attribution chain and landing rule, so the Generate grouping can
 * tell that lines headed for different invoices must not be combined.
 */
async function attachInvoiceBillingProfileIds<T extends IRecurringDueWorkRow>(
    trx: BillingQueryExecutor,
    tenant: string,
    rows: T[],
    metadataByRecordId: Map<string, RecurringDueWorkGroupingMetadata>,
): Promise<T[]> {
    const lineIdOf = (row: T): string | null =>
        (row.recordId ? metadataByRecordId.get(row.recordId)?.contractLineId : null) ?? row.contractLineId ?? null;
    const lineIds = Array.from(new Set(rows.map(lineIdOf).filter((id): id is string => Boolean(id))));
    if (lineIds.length === 0) {
        return rows;
    }
    const db = tenantDb(trx, tenant);
    const query = db.table('contract_lines as cl');
    db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'cl.contract_id');
    const assignments = await query
        .whereIn('cl.contract_line_id', lineIds)
        .where('cc.is_active', true)
        .select('cl.contract_line_id', 'cc.client_id', 'cl.billing_profile_id as line_profile_id', 'cc.billing_profile_id as contract_profile_id');
    const assignmentByLineAndClient = new Map<string, { line: string | null; contract: string | null }>(
        assignments.map((a: any) => [
            `${a.contract_line_id}|${a.client_id}`,
            { line: a.line_profile_id ?? null, contract: a.contract_profile_id ?? null },
        ] as const),
    );
    const scopeByClient = new Map<string, InvoiceProfileScope>();
    const cycleRows: Array<{ index: number; isDefaultProfile: boolean }> = [];
    const result: T[] = [];
    for (const row of rows) {
        const lineId = lineIdOf(row);
        const assignment = lineId ? assignmentByLineAndClient.get(`${lineId}|${row.clientId}`) : undefined;
        if (!assignment) {
            result.push(row);
            continue;
        }
        let scope = scopeByClient.get(row.clientId);
        if (!scope) {
            scope = await resolveInvoiceProfileScope(trx, tenant, row.clientId, null);
            scopeByClient.set(row.clientId, scope);
        }
        const invoiceBillingProfileId = resolveRecurringLineLandingProfile(
            { lineProfileId: assignment.line, contractProfileId: assignment.contract }, scope,
        );
        if (row.executionWindow.kind === 'client_cadence_window' && row.chargeType !== 'PrepaidBlock') {
            cycleRows.push({ index: result.length, isDefaultProfile: invoiceBillingProfileId === scope.billingProfileId });
        }
        result.push({ ...row, invoiceBillingProfileId });
    }
    const cycleIds = await findRecurringInvoiceBillingCycles(trx, tenant, cycleRows.map(({ index, isDefaultProfile }) => ({
        clientId: result[index].clientId,
        windowStart: result[index].invoiceWindowStart,
        windowEnd: result[index].invoiceWindowEnd,
        billingProfileId: result[index].invoiceBillingProfileId!,
        isDefaultProfile,
    })));
    cycleRows.forEach(({ index }, cycleIndex) => {
        result[index] = { ...result[index], billingCycleId: cycleIds[cycleIndex] };
    });
    return result;
}

function mapPersistedRecurringDueWorkDbRowsToRows(
    rows: PersistedRecurringDueWorkDbRow[],
    asOf: ISO8601String,
    metadataByRecordId: Map<string, RecurringDueWorkGroupingMetadata> = new Map(),
): IRecurringDueWorkRow[] {
    return rows.map((row) => {
        const metadata = metadataByRecordId.get(row.record_id);
        const invoiceWindowStart = normalizeDateOnly(row.invoice_window_start) as ISO8601String;
        const invoiceWindowEnd = normalizeDateOnly(row.invoice_window_end) as ISO8601String;
        const servicePeriodStart = normalizeDateOnly(row.service_period_start) as ISO8601String;
        const servicePeriodEnd = normalizeDateOnly(row.service_period_end) as ISO8601String;
        const selectorInput = row.cadence_owner === 'contract'
            ? buildContractCadenceDueSelectionInput({
                clientId: row.client_id,
                contractId: row.contract_id ?? null,
                contractLineId: row.contract_line_id ?? null,
                windowStart: invoiceWindowStart,
                windowEnd: invoiceWindowEnd,
                // The advance block fee shares its window with the previous period's
                // arrears hourly row of the same line; the stream keeps them distinct.
                chargeStream: row.charge_family === 'prepaid_block' ? 'prepaid_block' : null,
            })
            : buildClientCadenceDueSelectionInput({
                clientId: row.client_id,
                scheduleKey: row.schedule_key,
                periodKey: row.period_key,
                windowStart: invoiceWindowStart,
                windowEnd: invoiceWindowEnd,
            });
        const attribution = buildPersistedRowAttribution(row);
        const missingAttribution = !attribution.isComplete;
        const blockedReason = missingAttribution
            ? 'Contract attribution metadata is incomplete for one or more obligations. Review assignment data before generation.'
            : null;

        const dueWorkRow = buildRecurringDueWorkRow({
            selectorInput,
            cadenceSource: row.cadence_owner === 'contract' ? 'contract_anniversary' : 'client_schedule',
            duePosition: row.due_position,
            billingCycleId: row.billing_cycle_id ?? null,
            servicePeriodStart,
            servicePeriodEnd,
            clientName: row.client_name,
            asOf,
            scheduleKey: row.schedule_key,
            periodKey: row.period_key,
            recordId: row.record_id,
            lifecycleState: row.lifecycle_state as IRecurringDueWorkRow['lifecycleState'],
            contractName: row.contract_name ?? null,
            contractLineName: row.contract_line_name ?? null,
            purchaseOrderScopeKey: metadata?.purchaseOrderScopeKey ?? null,
            currencyCode: metadata?.currencyCode ?? null,
            taxSource: metadata?.taxSource ?? null,
            exportShapeKey: metadata?.exportShapeKey ?? null,
            canGenerate: !missingAttribution,
            attribution,
        });

        // A cadence prepaid-block row (charge_family='prepaid_block') belongs to a line of any
        // type, so the line type would mislabel it; the family is what it actually bills.
        const chargeType = row.charge_family === 'prepaid_block'
            ? 'PrepaidBlock'
            : normalizeChargeType(row.contract_line_type);
        const rowWithChargeType = (chargeType
            ? { ...dueWorkRow, chargeType }
            : dueWorkRow) as IRecurringDueWorkRow;

        return missingAttribution
            ? {
                ...rowWithChargeType,
                blockedReason,
            } as IRecurringDueWorkRow
            : rowWithChargeType;
    });
}

/**
 * Coerce the raw `contract_lines.contract_line_type` value into the known charge
 * type union, dropping anything unexpected so the UI never renders a stray tag.
 */
function normalizeChargeType(
    raw: string | null | undefined,
): RecurringDueWorkChargeType | null {
    switch (raw) {
        case 'Fixed':
        case 'Hourly':
        case 'Usage':
        case 'Bucket':
        case 'PrepaidBlock':
            return raw;
        default:
            return null;
    }
}

async function fetchClientBillingMetadataById(
    trx: BillingQueryExecutor,
    tenant: string,
    clientIds: string[],
): Promise<Map<string, ClientBillingMetadata>> {
    if (clientIds.length === 0) {
        return new Map();
    }

    const db = tenantDb(trx, tenant);
    const query = db.table('clients as c');
    db.tenantJoin(query, 'client_tax_settings as cts', 'cts.client_id', 'c.client_id', { type: 'left' });

    const rows = await query
        .whereIn('c.client_id', clientIds)
        .select(
            'c.client_id',
            'c.default_currency_code',
            'cts.tax_source_override as tax_source',
        );

    return new Map<string, ClientBillingMetadata>(
        rows.map((row: any) => [
            row.client_id,
            {
                currencyCode: row.default_currency_code ?? null,
                taxSource: row.tax_source ?? null,
            },
        ] as const),
    );
}

type PotentialUnresolvedTimeEntry = {
    entry_id: string;
    start_time: Date | string;
    end_time: Date | string;
    project_client_id?: string | null;
    ticket_client_id?: string | null;
};

type PotentialUnresolvedUsageRecord = {
    usage_id: string;
    client_id: string;
    usage_date: Date | string;
};

type BillingPeriodWindow = {
    period: BillingPeriodWithMeta;
    startMs: number;
    endMs: number;
};

function toTimestampMs(value: Date | string | null | undefined): number | null {
    if (value == null) {
        return null;
    }

    const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(timestamp) ? timestamp : null;
}

/**
 * Find billing periods that can actually contain unresolved non-contract work.
 *
 * The previous reader invoked the full billing engine once for every open
 * billing period, even though almost all periods contained no unresolved
 * source rows. Large tenants therefore paid for thousands of transactions and
 * repeated context/tax/source queries before pagination.
 *
 * These two tenant-scoped reads mirror the billing engine's coarse eligibility
 * filters. They deliberately do not reproduce pricing, deterministic contract
 * reconciliation, project-cap handling, or tax behavior; the authoritative
 * billing-engine call still performs the read-only classification and pricing
 * for each populated window.
 */
async function filterBillingPeriodsWithPotentialUnresolvedWork(
    trx: BillingQueryExecutor,
    tenant: string,
    candidateBillingPeriods: BillingPeriodWithMeta[],
): Promise<BillingPeriodWithMeta[]> {
    if (candidateBillingPeriods.length === 0) {
        return [];
    }

    const windowsByClientId = new Map<string, BillingPeriodWindow[]>();
    const periodStarts: ISO8601String[] = [];
    const periodEnds: ISO8601String[] = [];

    for (const period of candidateBillingPeriods) {
        const start = normalizeDateOnly(period.period_start_date) as ISO8601String | null;
        const end = normalizeDateOnly(period.period_end_date) as ISO8601String | null;
        const startMs = toTimestampMs(start);
        const endMs = toTimestampMs(end);
        if (!period.client_id || !start || !end || startMs == null || endMs == null) {
            continue;
        }

        const windows = windowsByClientId.get(period.client_id) ?? [];
        windows.push({ period, startMs, endMs });
        windowsByClientId.set(period.client_id, windows);
        periodStarts.push(start);
        periodEnds.push(end);
    }

    if (periodStarts.length === 0 || periodEnds.length === 0 || windowsByClientId.size === 0) {
        return [];
    }

    const earliestStart = periodStarts.reduce(
        (earliest, start) => start < earliest ? start : earliest,
    );
    const latestEnd = periodEnds.reduce(
        (latest, end) => end > latest ? end : latest,
    );
    const clientIds = Array.from(windowsByClientId.keys());
    const db = tenantDb(trx, tenant);
    const potentialTimeEntriesQuery = db.table('time_entries');
    db.tenantJoin(
        potentialTimeEntriesQuery,
        'project_tasks',
        'time_entries.work_item_id',
        'project_tasks.task_id',
        { type: 'left' },
    );
    db.tenantJoin(
        potentialTimeEntriesQuery,
        'project_phases',
        'project_tasks.phase_id',
        'project_phases.phase_id',
        { type: 'left' },
    );
    db.tenantJoin(
        potentialTimeEntriesQuery,
        'projects',
        'project_phases.project_id',
        'projects.project_id',
        { type: 'left' },
    );
    db.tenantJoin(
        potentialTimeEntriesQuery,
        'tickets',
        'time_entries.work_item_id',
        'tickets.ticket_id',
        { type: 'left' },
    );

    const [potentialTimeEntries, potentialUsageRecords] = await Promise.all([
        potentialTimeEntriesQuery
            .where('time_entries.tenant', tenant)
            .where('time_entries.invoiced', false)
            .whereRaw(commercialTimeEntrySql('time_entries'))
            .whereNull('time_entries.contract_line_id')
            .whereNotNull('time_entries.service_id')
            .where('time_entries.approval_status', 'APPROVED')
            .where('time_entries.billable_duration', '>', 0)
            .where('time_entries.start_time', '>=', earliestStart)
            .where('time_entries.end_time', '<', latestEnd)
            // Scope to the listed clients, as the usage read below does, instead of the whole tenant.
            .where((scope) => scope
                .whereIn('tickets.client_id', clientIds)
                .orWhereIn('projects.client_id', clientIds))
            .select(
                'time_entries.entry_id',
                'time_entries.start_time',
                'time_entries.end_time',
                'projects.client_id as project_client_id',
                'tickets.client_id as ticket_client_id',
            ) as Promise<PotentialUnresolvedTimeEntry[]>,
        db.table('usage_tracking')
            .where('usage_tracking.tenant', tenant)
            .whereIn('usage_tracking.client_id', clientIds)
            .where('usage_tracking.invoiced', false)
            .whereNull('usage_tracking.contract_line_id')
            .whereNotNull('usage_tracking.service_id')
            .where('usage_tracking.usage_date', '>=', earliestStart)
            .where('usage_tracking.usage_date', '<', latestEnd)
            .select(
                'usage_tracking.usage_id',
                'usage_tracking.client_id',
                'usage_tracking.usage_date',
            ) as Promise<PotentialUnresolvedUsageRecord[]>,
    ]);

    const populatedPeriods = new Set<BillingPeriodWithMeta>();
    const addMatchingPeriods = (
        clientId: string | null | undefined,
        sourceStartMs: number | null,
        sourceEndMs: number | null = sourceStartMs,
    ) => {
        if (!clientId || sourceStartMs == null || sourceEndMs == null) {
            return;
        }

        for (const window of windowsByClientId.get(clientId) ?? []) {
            if (sourceStartMs >= window.startMs && sourceEndMs < window.endMs) {
                populatedPeriods.add(window.period);
            }
        }
    };

    for (const entry of potentialTimeEntries) {
        const startMs = toTimestampMs(entry.start_time);
        const endMs = toTimestampMs(entry.end_time);
        addMatchingPeriods(entry.project_client_id, startMs, endMs);
        addMatchingPeriods(entry.ticket_client_id, startMs, endMs);
    }

    for (const record of potentialUsageRecords) {
        const usageDateMs = toTimestampMs(record.usage_date);
        addMatchingPeriods(record.client_id, usageDateMs);
    }

    return candidateBillingPeriods.filter((period) => populatedPeriods.has(period));
}

async function fetchUnresolvedNonContractDueWorkRows(
    trx: BillingQueryExecutor,
    candidateBillingPeriods: BillingPeriodWithMeta[],
    asOf: ISO8601String,
    tenant: string,
    clientMetadataById: Map<string, ClientBillingMetadata>,
    nameInvoiceProfiles?: boolean,
): Promise<IRecurringDueWorkRow[]> {
    if (candidateBillingPeriods.length === 0) {
        return [];
    }

    const populatedBillingPeriods = await filterBillingPeriodsWithPotentialUnresolvedWork(
        trx,
        tenant,
        candidateBillingPeriods,
    );
    if (populatedBillingPeriods.length === 0) {
        return [];
    }

    const billingEngine = new BillingEngine();
    const unresolvedWork: UnresolvedWork<BillingPeriodWithMeta>[] = [];

    // Keep these calls serial: each BillingEngine instance pins its own read
    // connection, and the listing must not reconcile source records as it reads.
    for (const period of populatedBillingPeriods) {
        if (!period.period_start_date || !period.period_end_date) {
            continue;
        }

        const unresolvedCharges = await billingEngine.calculateUnresolvedNonContractChargesForExecutionWindow({
            clientId: period.client_id,
            windowStart: period.period_start_date,
            windowEnd: period.period_end_date,
            clientDefaultCurrency: clientMetadataById.get(period.client_id)?.currencyCode ?? null,
        }).catch((error) => {
            if (error instanceof Error && error.message.includes('tenant context not found')) {
                return [];
            }
            throw error;
        });

        for (const charge of unresolvedCharges) {
            const kind = charge.type === 'time' ? 'time' : 'usage';
            const recordId = kind === 'time'
                ? (charge as ITimeBasedCharge).entryId
                : (charge as IUsageBasedCharge).usageId;
            if (recordId) {
                unresolvedWork.push({ kind, recordId, charge, period });
            }
        }
    }

    const assignedWork = await assignUnresolvedWorkToWindows(
        trx, tenant, unresolvedWork, candidateBillingPeriods, { nameInvoiceProfiles },
    );
    return assignedWork.map(({ kind, recordId, charge, period, invoiceBillingProfileId }) => {
        const scheduleKey = `schedule:${tenant}:unresolved:${kind}:${recordId}`;
        const periodKey = `period:${period.period_start_date}:${period.period_end_date}:unresolved:${kind}:${recordId}`;
        const selectorInput = buildClientCadenceDueSelectionInput({
            clientId: period.client_id,
            scheduleKey,
            periodKey,
            windowStart: period.period_start_date,
            windowEnd: period.period_end_date,
        });
        const metadata = clientMetadataById.get(period.client_id);

        const dueWorkRow = buildRecurringDueWorkRow({
            selectorInput,
            cadenceSource: 'client_schedule',
            duePosition: 'advance',
            billingCycleId: period.billing_cycle_id ?? null,
            servicePeriodStart: charge.servicePeriodStart ?? period.period_start_date,
            servicePeriodEnd: charge.servicePeriodEnd ?? period.period_end_date,
            clientName: period.client_name,
            asOf,
            scheduleKey,
            periodKey,
            recordId: `unresolved:${kind}:${recordId}`,
            contractName: null,
            contractLineName: kind === 'time'
                ? 'Unresolved time entry'
                : 'Unresolved usage record',
            purchaseOrderScopeKey: null,
            currencyCode: metadata?.currencyCode ?? null,
            taxSource: metadata?.taxSource ?? null,
            exportShapeKey: null,
            attribution: buildUnresolvedRowAttribution(),
        });

        return {
            ...dueWorkRow,
            ...(invoiceBillingProfileId ? { invoiceBillingProfileId } : {}),
            amountCents: charge.total,
            chargeType: kind === 'time' ? 'Hourly' : 'Usage',
        } as IRecurringDueWorkRow;
    });
}

type FixedAmountWindowGroup = {
    clientId: string;
    start: ISO8601String;
    end: ISO8601String;
    members: IRecurringDueWorkRow[];
};

/**
 * Fixed contract-line amounts are deterministic before generation (Σ service
 * base-rate × qty ± custom rate ± proration), so we surface them in the listing
 * as confirmed "known now" amounts rather than "calculated at generation". This
 * reuses the billing engine's own fixed-price calculation (single source of
 * truth) and is batched per (client, service period) to bound the query cost.
 * Best-effort: rows that can't be priced are left as pending.
 */
async function attachFixedContractLineAmountsToRows(
    rows: IRecurringDueWorkRow[],
    dbRows: PersistedRecurringDueWorkDbRow[],
): Promise<void> {
    // Client-cadence rows carry contractLineId: null (canonical identity is
    // execution-window based), so resolve the contract line + invoice window via
    // the DB row by record_id. The engine prices fixed lines off the INVOICE
    // WINDOW (it derives the covered service period itself), so we group and
    // query by window, not by service period.
    const lineIdByRecordId = new Map<string, string>();
    const invoiceWindowByRecordId = new Map<string, { start: ISO8601String; end: ISO8601String }>();
    for (const dbRow of dbRows) {
        if (!dbRow.record_id) {
            continue;
        }
        if (dbRow.contract_line_id) {
            lineIdByRecordId.set(dbRow.record_id, dbRow.contract_line_id);
        }
        if (dbRow.invoice_window_start && dbRow.invoice_window_end) {
            invoiceWindowByRecordId.set(dbRow.record_id, {
                start: normalizeDateOnly(dbRow.invoice_window_start) as ISO8601String,
                end: normalizeDateOnly(dbRow.invoice_window_end) as ISO8601String,
            });
        }
    }
    const lineIdForRow = (row: IRecurringDueWorkRow): string | undefined =>
        (row.contractLineId ?? (row.recordId ? lineIdByRecordId.get(row.recordId) : undefined)) || undefined;
    const invoiceWindowForRow = (row: IRecurringDueWorkRow) =>
        row.recordId ? invoiceWindowByRecordId.get(row.recordId) : undefined;

    const fixedRows = rows.filter(
        (row) =>
            (row as { chargeType?: string | null }).chargeType === 'Fixed'
            && Boolean(lineIdForRow(row))
            && Boolean(invoiceWindowForRow(row))
            && typeof (row as { amountCents?: number | null }).amountCents !== 'number',
    );
    if (fixedRows.length === 0) {
        return;
    }

    const engine = new BillingEngine();
    const groups = new Map<string, FixedAmountWindowGroup>();
    for (const row of fixedRows) {
        const window = invoiceWindowForRow(row)!;
        const key = `${row.clientId}|${window.start}|${window.end}`;
        let group = groups.get(key);
        if (!group) {
            group = { clientId: row.clientId, start: window.start, end: window.end, members: [] };
            groups.set(key, group);
        }
        group.members.push(row);
    }

    // One session per call: fixed lines keep the same static load inputs (and the
    // same "no base rate anywhere" verdict) in every window, so each line is
    // loaded — and skipped when unpriceable — at most once per request.
    const previewSession = createFixedChargePreviewSession();
    const priceGroup = async (group: FixedAmountWindowGroup) => {
        let amounts: Map<string, number>;
        try {
            amounts = await engine.previewFixedChargeAmountsForInvoiceWindow(
                group.clientId,
                group.start,
                group.end,
                previewSession,
            );
        } catch (error) {
            console.warn(
                `[RecurringDueWork] Fixed-charge preview failed for client ${group.clientId}, window ${group.start} to ${group.end}.`,
                error,
            );
            return;
        }
        for (const row of group.members) {
            const lineId = lineIdForRow(row);
            const amount = lineId ? amounts.get(String(lineId)) : undefined;
            if (typeof amount === 'number' && Number.isFinite(amount)) {
                (row as { amountCents?: number | null }).amountCents = amount;
            }
        }
    };

    // Windows of DIFFERENT clients price in parallel; windows of the same client
    // stay serial because the tax-context load lazily provisions that client's
    // default tax settings, and racing that write duplicates it.
    const groupsByClientId = new Map<string, FixedAmountWindowGroup[]>();
    for (const group of groups.values()) {
        const clientGroups = groupsByClientId.get(group.clientId) ?? [];
        clientGroups.push(group);
        groupsByClientId.set(group.clientId, clientGroups);
    }
    const clientBuckets = Array.from(groupsByClientId.values());
    const CLIENT_PRICING_CONCURRENCY = 4;
    let nextClientBucketIndex = 0;
    const priceNextClientBucket = async (): Promise<void> => {
        while (nextClientBucketIndex < clientBuckets.length) {
            // JavaScript runs this increment synchronously before the first await,
            // so each worker claims a distinct client bucket.
            const clientGroups = clientBuckets[nextClientBucketIndex++];
            for (const group of clientGroups) {
                await priceGroup(group);
            }
        }
    };
    await Promise.all(
        Array.from(
            { length: Math.min(CLIENT_PRICING_CONCURRENCY, clientBuckets.length) },
            () => priceNextClientBucket(),
        ),
    );
}

/**
 * A cadence Prepaid Block bills its configured block price once per service
 * period, so the listing shows it as a known amount (plan D8) instead of
 * "Calculated at generation". Proration scales the price by the period's
 * coverage ratio, which the listing does not carry; so a proration-enabled line
 * shows the amount only when the contract assignment covers the whole service
 * period (ratio 1) and otherwise stays pending. Best-effort like the fixed path.
 */
async function attachCadencePrepaidBlockAmountsToRows(
    knex: Knex,
    tenant: string,
    rows: IRecurringDueWorkRow[],
    dbRows: PersistedRecurringDueWorkDbRow[],
): Promise<void> {
    const dbRowByRecordId = new Map(
        dbRows.filter((dbRow) => dbRow.record_id).map((dbRow) => [dbRow.record_id, dbRow] as const),
    );
    const candidates = rows.flatMap((row) => {
        const dbRow = row.recordId ? dbRowByRecordId.get(row.recordId) : undefined;
        const lineId = row.contractLineId ?? dbRow?.contract_line_id;
        if (
            (row as { chargeType?: string | null }).chargeType !== 'PrepaidBlock'
            || !dbRow
            || !lineId
            || dbRow.charge_family !== 'prepaid_block'
            || typeof (row as { amountCents?: number | null }).amountCents === 'number'
        ) {
            return [];
        }
        return [{ row, dbRow, lineId: String(lineId) }];
    });
    if (candidates.length === 0) {
        return;
    }

    try {
        const lineIds = Array.from(new Set(candidates.map((candidate) => candidate.lineId)));
        const configs = await knex('contract_line_prepaid_blocks as pb')
            .join('contract_lines as cl', function () {
                this.on('cl.tenant', '=', 'pb.tenant').andOn('cl.contract_line_id', '=', 'pb.contract_line_id');
            })
            .where('pb.tenant', tenant)
            .whereIn('pb.contract_line_id', lineIds)
            .where('pb.issue_mode', 'cadence')
            .select('pb.contract_line_id', 'pb.block_price', 'cl.enable_proration') as Array<{
                contract_line_id: string;
                block_price: string | number | null;
                enable_proration: boolean | null;
            }>;
        const configByLineId = new Map(configs.map((config) => [String(config.contract_line_id), config] as const));

        const prorated = candidates.filter((candidate) => configByLineId.get(candidate.lineId)?.enable_proration);
        const contractIds = Array.from(
            new Set(prorated.map((candidate) => candidate.dbRow.contract_id).filter((id): id is string => Boolean(id))),
        );
        const assignments = contractIds.length === 0
            ? []
            : await knex('client_contracts')
                .where({ tenant })
                .whereIn('contract_id', contractIds)
                .select('contract_id', 'client_id', 'start_date', 'end_date') as Array<{
                    contract_id: string;
                    client_id: string;
                    start_date: string | Date | null;
                    end_date: string | Date | null;
                }>;

        for (const { row, dbRow, lineId } of candidates) {
            const config = configByLineId.get(lineId);
            const price = config ? Number(config.block_price) : NaN;
            if (!config || !Number.isFinite(price)) {
                continue;
            }
            if (config.enable_proration) {
                const periodStart = normalizeDateOnly(dbRow.service_period_start);
                const periodEnd = normalizeDateOnly(dbRow.service_period_end);
                const coversWholePeriod = assignments.some((assignment) => {
                    if (assignment.contract_id !== dbRow.contract_id || assignment.client_id !== dbRow.client_id) {
                        return false;
                    }
                    const start = assignment.start_date ? normalizeDateOnly(assignment.start_date as ISO8601String) : null;
                    const end = assignment.end_date ? normalizeDateOnly(assignment.end_date as ISO8601String) : null;
                    return (!start || start <= (periodStart ?? '')) && (!end || end >= (periodEnd ?? ''));
                });
                if (!coversWholePeriod) {
                    continue;
                }
            }
            (row as { amountCents?: number | null }).amountCents = price;
        }
    } catch (error) {
        console.warn('[RecurringDueWork] Cadence prepaid block amount lookup failed.', error);
    }
}

function buildRecurringDueWorkInvoiceCandidates(
    rows: IRecurringDueWorkRow[],
    metadataByRecordId: Map<string, RecurringDueWorkGroupingMetadata> = new Map(),
    asOf?: ISO8601String,
    monthEndCloseEligibilityDate?: ISO8601String,
    splitByInvoiceScope = false,
): IRecurringDueWorkInvoiceCandidate[] {
    if (rows.length === 0) {
        return [];
    }

    const rowByExecutionIdentityKey = new Map(
        rows.map((row) => [row.executionIdentityKey, row] as const),
    );

    const toScopedSelection = (row: IRecurringDueWorkRow): IRecurringScopedDuePeriodSelection => ({
            clientId: row.clientId,
            ...(row.recordId ? metadataByRecordId.get(row.recordId) : undefined),
            servicePeriod: {
                kind: 'service_period',
                cadenceOwner: row.cadenceOwner,
                duePosition: row.duePosition,
                sourceObligation: {
                    obligationId: row.executionIdentityKey,
                    chargeFamily: 'fixed',
                },
                start: row.servicePeriodStart,
                end: row.servicePeriodEnd,
                semantics: RECURRING_RANGE_SEMANTICS,
            },
            invoiceWindow: {
                kind: 'invoice_window',
                cadenceOwner: row.cadenceOwner,
                duePosition: row.duePosition,
                start: row.invoiceWindowStart,
                end: row.invoiceWindowEnd,
                semantics: RECURRING_RANGE_SEMANTICS,
            },
            clientContractId:
                (row.recordId ? metadataByRecordId.get(row.recordId)?.clientContractId : null)
                ?? row.contractId
                ?? null,
            purchaseOrderScopeKey:
                (row.recordId ? metadataByRecordId.get(row.recordId)?.purchaseOrderScopeKey : null)
                ?? row.purchaseOrderScopeKey
                ?? null,
            currencyCode:
                (row.recordId ? metadataByRecordId.get(row.recordId)?.currencyCode : null)
                ?? row.currencyCode
                ?? null,
            taxSource:
                (row.recordId ? metadataByRecordId.get(row.recordId)?.taxSource : null)
                ?? row.taxSource
                ?? null,
            exportShapeKey:
                (row.recordId ? metadataByRecordId.get(row.recordId)?.exportShapeKey : null)
                ?? row.exportShapeKey
                ?? null,
        });

    // A not-yet-due Prepaid Block member must not hold back the ready members of
    // its window (e.g. an in-advance Fixed fee): group it into its own candidate,
    // which reads as "Not yet due" with the block's due date. Other ineligible
    // members still block their group, unchanged.
    const isEarlyPrepaidBlockRow = (row: IRecurringDueWorkRow) =>
        row.chargeType === 'PrepaidBlock' && row.isEarly === true && Boolean(row.blockDueDate);
    const withKeySuffix = (suffix: string) => (group: ReturnType<typeof groupDueServicePeriodsForInvoiceCandidates>[number]) => ({
        ...group,
        groupKey: `${group.groupKey}${suffix}`,
    });
    const rowsByInvoiceScope = new Map<string, IRecurringDueWorkRow[]>();
    for (const row of rows) {
        const scopeKey = splitByInvoiceScope ? `:${recurringInvoiceScopeKey(row)}` : '';
        const scopeRows = rowsByInvoiceScope.get(scopeKey);
        if (scopeRows) scopeRows.push(row);
        else rowsByInvoiceScope.set(scopeKey, [row]);
    }
    const grouped = [...rowsByInvoiceScope].flatMap(([scopeKey, scopeRows]) => [
        ...groupDueServicePeriodsForInvoiceCandidates(
            scopeRows.filter((row) => !isEarlyPrepaidBlockRow(row)).map(toScopedSelection),
        ).map(withKeySuffix(scopeKey)),
        ...groupDueServicePeriodsForInvoiceCandidates(
            scopeRows.filter(isEarlyPrepaidBlockRow).map(toScopedSelection),
        ).map(withKeySuffix(`${scopeKey}:prepaid-block-not-yet-due`)),
    ]);

    const candidates = grouped
        .map((candidate): IRecurringDueWorkInvoiceCandidate | null => {
            // Members are the atomic execution units the UI renders and submits;
            // a duplicated execution identity here becomes two identical child
            // rows and a double-submitted selection, so dedupe by identity even
            // if the source rows carried duplicates.
            const members = candidate.dueSelections
                .map((selection) => rowByExecutionIdentityKey.get(selection.servicePeriod.sourceObligation.obligationId))
                .filter((row): row is IRecurringDueWorkRow => Boolean(row))
                .filter((row, index, allRows) =>
                    allRows.findIndex((other) => other.executionIdentityKey === row.executionIdentityKey) === index,
                );

            if (members.length === 0) {
                return null;
            }

            const firstMember = members[0];
            // Client identity is safe from any member: the grouping key is
            // client + invoice window, so every member shares the client. The
            // contract identity is NOT: a window can span multiple contracts
            // (the 'single_contract' split reason), so presenting members[0]'s
            // contract as THE contract would be arbitrary. Attribute it from
            // the members' actual shared scope instead — only a unanimous
            // contract is named.
            const distinctContractIds = Array.from(new Set(
                members
                    .map((member) => member.contractId ?? null)
                    .filter((contractId): contractId is string => Boolean(contractId)),
            ));
            const unanimousContractId = distinctContractIds.length === 1 ? distinctContractIds[0] : null;
            const unanimousContractName = unanimousContractId
                ? (members.find((member) => member.contractId === unanimousContractId)?.contractName ?? null)
                : null;
            const servicePeriodStart = members
                .map((member) => member.servicePeriodStart)
                .sort()[0] as ISO8601String;
            const servicePeriodEnd = members
                .map((member) => member.servicePeriodEnd)
                .sort()
                .slice(-1)[0] as ISO8601String;
            const cadenceSources = Array.from(new Set(members.map((member) => member.cadenceSource))).sort();
            const canGenerate = members.every((member) => member.canGenerate);
            // A candidate is "not yet due" (rather than blocked) when the only
            // reason it cannot generate is that its invoice window has not opened
            // yet — every member is early, and none has a real data problem.
            const everyMemberEarly = members.length > 0 && members.every((member) => member.isEarly === true);
            const anyAttributionIncomplete = members.some((member) => member.attribution?.isComplete === false);
            const notYetDue = !canGenerate && everyMemberEarly && !anyAttributionIncomplete;
            // A Prepaid Block opens on its issuance due date, which can fall well
            // after its invoice window starts; other rows open with their window.
            const availableOnDate = notYetDue
                ? (members
                    .map((member) => (member.chargeType === 'PrepaidBlock'
                        ? member.blockDueDate
                        : undefined) ?? member.invoiceWindowStart)
                    .sort()[0] ?? null)
                : null;
            // Month-end early close: every member is a calendar-month arrears
            // period whose final calendar day is TODAY on the account's effective
            // billing calendar. It now genuinely is in lock-step with the
            // server-side policy re-validation the generation action runs — both
            // resolve "today" with the same timezone function — and it is
            // deliberately independent of `asOf` (the user's date-range search
            // end), which would otherwise hide the flag on the one valid day or
            // invent it early for future-dated searches.
            const monthEndAsOfDate = monthEndCloseEligibilityDate
                ?? (asOf ? String(asOf).slice(0, 10) : undefined);
            const monthEndCloseEligible = members.length > 0 && members.every((member) =>
                evaluateCalendarMonthEndEarlyCloseEligibility({
                    duePosition: member.duePosition,
                    cadenceSource: member.cadenceSource,
                    servicePeriodStart: member.servicePeriodStart,
                    servicePeriodEnd: member.servicePeriodEnd,
                    invoiceWindowStart: member.invoiceWindowStart,
                    asOfDate: monthEndAsOfDate,
                }).eligible,
            );
            const explicitContractCount = members.filter(
                (member) => member.attribution?.source === 'explicit_contract',
            ).length;
            const systemManagedDefaultContractCount = members.filter(
                (member) => member.attribution?.source === 'system_managed_default_contract',
            ).length;
            const unresolvedCount = members.filter(
                (member) => member.attribution?.source === 'unresolved',
            ).length;
            const missingAttributionCount = members.filter(
                (member) => member.attribution?.isComplete === false,
            ).length;
            const labels = Array.from(
                new Set(
                    members
                        .map((member) => member.attribution?.label?.trim())
                        .filter((label): label is string => Boolean(label)),
                ),
            ).sort();

            return {
                candidateKey: `invoice-candidate:${candidate.groupKey}`,
                clientId: firstMember.clientId,
                clientName: firstMember.clientName ?? null,
                windowStart: candidate.windowStart,
                windowEnd: candidate.windowEnd,
                windowLabel: `${candidate.windowStart} to ${candidate.windowEnd}`,
                servicePeriodStart,
                servicePeriodEnd,
                servicePeriodLabel: `${servicePeriodStart} to ${servicePeriodEnd}`,
                cadenceOwners: [...candidate.cadenceOwners],
                cadenceSources,
                contractId: unanimousContractId,
                contractName: unanimousContractName,
                purchaseOrderScopeKey: candidate.purchaseOrderScopeKey ?? null,
                currencyCode: candidate.currencyCode ?? null,
                taxSource: candidate.taxSource ?? null,
                exportShapeKey: candidate.exportShapeKey ?? null,
                splitReasons: [...candidate.splitReasons],
                memberCount: members.length,
                canGenerate,
                notYetDue,
                availableOnDate,
                monthEndCloseEligible,
                blockedReason: canGenerate || notYetDue
                    ? null
                    : 'One or more included obligations are not eligible for generation.',
                attributionSummary: {
                    explicitContractCount,
                    systemManagedDefaultContractCount,
                    unresolvedCount,
                    missingAttributionCount,
                    labels,
                },
                members,
            } satisfies IRecurringDueWorkInvoiceCandidate;
        })
        .filter((candidate): candidate is IRecurringDueWorkInvoiceCandidate => Boolean(candidate));

    return candidates.sort((left, right) => {
            if (left.windowEnd !== right.windowEnd) {
                return right.windowEnd.localeCompare(left.windowEnd);
            }
            if (left.windowStart !== right.windowStart) {
                return right.windowStart.localeCompare(left.windowStart);
            }
            if ((left.clientName ?? '') !== (right.clientName ?? '')) {
                return (left.clientName ?? '').localeCompare(right.clientName ?? '');
            }

            return left.candidateKey.localeCompare(right.candidateKey);
        });
}

/**
 * Confirms provisionally month-end-eligible candidates against the CANONICAL
 * window — the same materialization helpers the generation action enforces.
 *
 * The member-level policy check in buildRecurringDueWorkInvoiceCandidates sees
 * only the dateRange-filtered rows, so it can flag a window whose remaining
 * periods (an advance period due next month, an active line whose schedule
 * change was never rebuilt) would make generation refuse the close. Any such
 * candidate must not present an actionable close button: eligibility requires
 * that every ACTIVE line is materialized for the window, every canonical
 * period passes the month-end policy, and the candidate's members cover the
 * complete canonical window (a partial member list would send generation a
 * partial selection, which it rejects).
 */
async function revalidateMonthEndCloseEligibilityAgainstCanonicalWindow(
    knex: Knex,
    tenant: string,
    invoiceCandidates: IRecurringDueWorkInvoiceCandidate[],
    monthEndCloseEligibilityDate: string,
): Promise<IRecurringDueWorkInvoiceCandidate[]> {
    const revalidated: IRecurringDueWorkInvoiceCandidate[] = [];
    for (const candidate of invoiceCandidates) {
        if (!candidate.monthEndCloseEligible) {
            revalidated.push(candidate);
            continue;
        }

        const windowParams = {
            knex,
            tenant,
            clientId: candidate.clientId,
            windowStart: candidate.windowStart,
            windowEnd: candidate.windowEnd,
        };
        const missingLineIds = await listUnmaterializedClientCadenceWindowLineIds(windowParams);
        let eligible = missingLineIds.length === 0;

        if (eligible) {
            const canonicalPeriods = await listCanonicalClientCadenceWindowPeriods(windowParams);
            const memberIdentityKeys = new Set(
                candidate.members
                    .filter((member) => member.scheduleKey && member.periodKey)
                    .map((member) => `${member.scheduleKey}::${member.periodKey}`),
            );
            eligible = canonicalPeriods.length > 0
                && canonicalPeriods.every((period) =>
                    memberIdentityKeys.has(`${period.scheduleKey}::${period.periodKey}`)
                    && evaluateCalendarMonthEndEarlyCloseEligibility({
                        duePosition: period.duePosition,
                        cadenceSource: 'client_schedule',
                        servicePeriodStart: period.servicePeriodStart,
                        servicePeriodEnd: period.servicePeriodEnd,
                        invoiceWindowStart: period.invoiceWindowStart,
                        asOfDate: monthEndCloseEligibilityDate,
                    }).eligible);
        }

        revalidated.push(eligible ? candidate : { ...candidate, monthEndCloseEligible: false });
    }

    return revalidated;
}

function applyClientCadenceMaterializationGapBlocks(
    invoiceCandidates: IRecurringDueWorkInvoiceCandidate[],
    materializationGaps: RecurringDueWorkMaterializationGap[],
): IRecurringDueWorkInvoiceCandidate[] {
    if (invoiceCandidates.length === 0 || materializationGaps.length === 0) {
        return invoiceCandidates;
    }

    const blockedExecutionIdentityKeys = new Set(
        materializationGaps.map((gap) => gap.executionIdentityKey),
    );
    const blockedSelectionKeys = new Set(
        materializationGaps.map((gap) => gap.selectionKey),
    );
    const blockedSchedulePeriodKeys = new Set(
        materializationGaps.map((gap) =>
            `${gap.clientId}:${gap.scheduleKey}:${gap.periodKey}:${gap.invoiceWindowStart}:${gap.invoiceWindowEnd}`,
        ),
    );
    // Gaps describe obligations that have NO persisted row, so they can never
    // match a candidate member key one-to-one. A candidate window is partially
    // materialized when any gap targets the same client + invoice window.
    const blockedClientWindowKeys = new Set(
        materializationGaps.map((gap) =>
            `${gap.clientId}:${normalizeDateOnly(gap.invoiceWindowStart)}:${normalizeDateOnly(gap.invoiceWindowEnd)}`,
        ),
    );

    return invoiceCandidates.map((candidate) => {
        const isClientCadenceCandidate = candidate.cadenceOwners.includes('client');
        if (!isClientCadenceCandidate) {
            return candidate;
        }

        const candidateWindowKey = `${candidate.clientId}:${normalizeDateOnly(candidate.windowStart)}:${normalizeDateOnly(candidate.windowEnd)}`;
        const hasBlockedMember = blockedClientWindowKeys.has(candidateWindowKey)
            || candidate.members.some((member) => {
                if (blockedExecutionIdentityKeys.has(member.executionIdentityKey)) {
                    return true;
                }
                if (blockedSelectionKeys.has(member.selectionKey)) {
                    return true;
                }
                if (!member.scheduleKey || !member.periodKey) {
                    return false;
                }

                const memberSchedulePeriodKey = `${candidate.clientId}:${member.scheduleKey}:${member.periodKey}:${member.invoiceWindowStart}:${member.invoiceWindowEnd}`;
                return blockedSchedulePeriodKeys.has(memberSchedulePeriodKey);
            });

        if (!hasBlockedMember) {
            return candidate;
        }

        return {
            ...candidate,
            canGenerate: false,
            notYetDue: false,
            availableOnDate: null,
            monthEndCloseEligible: false,
            blockedReason:
                'Recurring service periods are partially materialized for this window. Repair service periods before generation.',
        };
    });
}

function applyRecurringApprovalBlocksToInvoiceCandidates(
    invoiceCandidates: IRecurringDueWorkInvoiceCandidate[],
    blockedEntryCountsByExecutionIdentityKey: RecurringApprovalBlockerCounts,
): IRecurringDueWorkInvoiceCandidate[] {
    if (invoiceCandidates.length === 0 || blockedEntryCountsByExecutionIdentityKey.size === 0) {
        return invoiceCandidates.map((candidate) => ({
            ...candidate,
            approvalBlockedEntryCount: 0,
            hasApprovalBlockers: false,
            members: candidate.members.map((member) => ({
                ...member,
                approvalBlockedEntryCount: member.approvalBlockedEntryCount ?? 0,
            })),
        }));
    }

    return invoiceCandidates.map((candidate) => {
        const members = candidate.members.map((member) => {
            const blockedEntryCount =
                blockedEntryCountsByExecutionIdentityKey.get(member.executionIdentityKey) ?? 0;

            if (blockedEntryCount <= 0) {
                return {
                    ...member,
                    approvalBlockedEntryCount: 0,
                };
            }

            return {
                ...member,
                canGenerate: false,
                blockedReason: formatApprovalBlockedReason(blockedEntryCount),
                approvalBlockedEntryCount: blockedEntryCount,
            };
        });
        const approvalBlockedEntryCount = members.reduce(
            (sum, member) => sum + (member.approvalBlockedEntryCount ?? 0),
            0,
        );

        if (approvalBlockedEntryCount <= 0) {
            return {
                ...candidate,
                members,
                approvalBlockedEntryCount: 0,
                hasApprovalBlockers: false,
            };
        }

        return {
            ...candidate,
            members,
            canGenerate: false,
            notYetDue: false,
            availableOnDate: null,
            monthEndCloseEligible: false,
            blockedReason: formatApprovalBlockedReason(approvalBlockedEntryCount),
            approvalBlockedEntryCount,
            hasApprovalBlockers: true,
        };
    });
}

function applyRecurringApprovalWarningsToInvoiceCandidates(
    invoiceCandidates: IRecurringDueWorkInvoiceCandidate[],
    warningsByExecutionIdentityKey: RecurringApprovalWarnings,
): IRecurringDueWorkInvoiceCandidate[] {
    return invoiceCandidates.map((candidate) => {
        const members = candidate.members.map((member) => ({
            ...member,
            warnings: warningsByExecutionIdentityKey.get(member.executionIdentityKey) ?? [],
        }));
        const warnings = Array.from(new Map(
            members.flatMap((member) => member.warnings ?? [])
                .map((warning) => [warning.code, warning]),
        ).values());
        return { ...candidate, members, warnings };
    });
}

// Type Guards
export async function isFixedPriceCharge(charge: IBillingCharge): Promise<boolean> {
    return charge.type === 'fixed';
}

export async function isTimeBasedCharge(charge: IBillingCharge): Promise<boolean> {
    return charge.type === 'time';
}

export async function isUsageBasedCharge(charge: IBillingCharge): Promise<boolean> {
    return charge.type === 'usage';
}

export async function isBucketCharge(charge: IBillingCharge): Promise<boolean> {
    return charge.type === 'bucket';
}

export async function isPrepaidBlockCharge(charge: IBillingCharge): Promise<boolean> {
    return charge.type === 'prepaid_block';
}

// Charge Helpers
export async function getChargeQuantity(charge: IBillingCharge): Promise<number> {
    // Need to await the results of the async type guards
    if (await isBucketCharge(charge)) return (charge as IBucketCharge).overageHours;
    if (await isFixedPriceCharge(charge) || await isUsageBasedCharge(charge)) return (charge as IFixedPriceCharge | IUsageBasedCharge).quantity ?? 0; // Handle potential undefined quantity
    if (await isTimeBasedCharge(charge)) return (charge as ITimeBasedCharge).duration ?? 0; // Handle potential undefined duration
    if (await isPrepaidBlockCharge(charge)) return (charge as IPrepaidBlockCharge).quantity;
    return 1;
}

export async function getChargeUnitPrice(charge: IBillingCharge): Promise<number> {
    // Need to await the result of the async type guard
    if (await isBucketCharge(charge)) return (charge as IBucketCharge).overageRate;
    if (await isPrepaidBlockCharge(charge)) return (charge as IPrepaidBlockCharge).rate;
    return charge.rate;
}

/**
 * Gets the tax rate for a given region and date.
 * Uses the business rule for date ranges where:
 * - start_date is inclusive (>=)
 * - end_date is exclusive (>)
 * This ensures that when one tax rate ends and another begins,
 * there is no overlap or gap in coverage.
 */
export const getClientTaxRate = withAuth(async (
    user,
    { tenant },
    taxRegion: string,
    date: ISO8601String
): Promise<number | ActionPermissionError> => {
    if (!await hasPermission(user as any, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const { knex } = await createTenantKnex();
    const taxRates = await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await tenantDb(trx, tenant).table('tax_rates')
            .where({
                region_code: taxRegion, // Changed from region
                tenant
            })
            .andWhere('start_date', '<=', date)
            .andWhere(function () {
                this.whereNull('end_date')
                    .orWhere('end_date', '>', date);
            })
            .select('tax_percentage');
    });

    // Parse the string percentage from DB and ensure numerical addition
    const totalTaxRate = taxRates.reduce((sum, rate) => sum + parseFloat(rate.tax_percentage), 0);
    return totalTaxRate;
});

export const getAvailableBillingPeriods = withAuth(async (
    user,
    { tenant },
    options: FetchBillingPeriodsOptions = {}
): Promise<PaginatedBillingPeriodsResult | ActionPermissionError> => {
    if (!await hasPermission(user as any, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const {
        page = 1,
        pageSize = 10,
        searchTerm = '',
        dateRange
    } = options;

    console.log(`Starting getAvailableBillingPeriods: page=${page}, pageSize=${pageSize}, search="${searchTerm}", dateRange=${JSON.stringify(dateRange)}`);

    const { knex } = await createTenantKnex();
    const currentDate = toISODate(Temporal.Now.plainDateISO());

    try {
        const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
            // Build base query
            const buildBaseQuery = () => {
                const db = tenantDb(trx, tenant);
                const query = db.table('client_billing_cycles as cbc');
                db.tenantJoin(query, 'clients as c', 'c.client_id', 'cbc.client_id');
                db.tenantJoin(query, 'invoices as i', 'i.billing_cycle_id', 'cbc.billing_cycle_id', { type: 'left' });

                query
                    .whereNotNull('cbc.period_end_date')
                    .whereNull('i.invoice_id');

                // Apply search filter
                if (searchTerm.trim()) {
                    const searchPattern = `%${searchTerm.trim().toLowerCase()}%`;
                    query.whereRaw('LOWER(c.client_name) LIKE ?', [searchPattern]);
                }

                // Apply date range filter (filter by period_end_date range)
                // Cast to DATE to ensure proper date-only comparison if column is timestamp
                if (dateRange?.from) {
                    query.whereRaw('DATE(cbc.period_end_date) >= ?', [dateRange.from]);
                }
                if (dateRange?.to) {
                    query.whereRaw('DATE(cbc.period_end_date) <= ?', [dateRange.to]);
                }

                return query;
            };

            // Get total count
            const countResult = await buildBaseQuery()
                .count('cbc.billing_cycle_id as count')
                .first();
            const total = parseInt(String(countResult?.count || '0'), 10);

            if (total === 0) {
                return {
                    periods: [],
                    total: 0,
                    page,
                    pageSize,
                    totalPages: 0
                };
            }

            // Calculate pagination
            const offset = (page - 1) * pageSize;
            const totalPages = Math.ceil(total / pageSize);

            // Fetch paginated data
            const periods = await buildBaseQuery()
                .select(
                    'cbc.client_id',
                    'c.client_name',
                    'cbc.billing_cycle_id',
                    'cbc.billing_cycle',
                    'cbc.period_start_date',
                    'cbc.period_end_date',
                    'cbc.effective_date',
                    'cbc.tenant'
                )
                .orderBy('cbc.period_end_date', 'desc')
                .limit(pageSize)
                .offset(offset) as unknown as Array<Omit<BillingPeriodWithMeta, 'can_generate' | 'is_early'>>;

            // Process periods with flags
            const currentPlainDate = toPlainDate(currentDate);
            const periodsWithFlags: BillingPeriodWithMeta[] = periods.map((period) => {
                if (!period.period_start_date || !period.period_end_date) {
                    return {
                        ...period,
                        can_generate: false,
                        is_early: false
                    };
                }

                const can_generate = true;
                let is_early = false;

                try {
                    const periodEndDate = toPlainDate(period.period_end_date);
                    is_early = Temporal.PlainDate.compare(periodEndDate, currentPlainDate) > 0;
                } catch (error) {
                    return {
                        ...period,
                        can_generate: false,
                        is_early: false
                    };
                }

                return {
                    ...period,
                    can_generate,
                    is_early
                };
            });

            return {
                periods: periodsWithFlags,
                total,
                page,
                pageSize,
                totalPages
            };
        });

        console.log(`Fetched ${result.periods.length} periods (page ${page}/${result.totalPages}, total: ${result.total})`);
        return result;

    } catch (_error) {
        console.error('Error in getAvailableBillingPeriods:', _error);
        throw _error;
    }
});

async function attachNoBillableActivityFlagsToCandidates(
    knex: Knex,
    tenant: string,
    candidates: IRecurringDueWorkInvoiceCandidate[],
    persistedDbRows: PersistedRecurringDueWorkDbRow[],
): Promise<IRecurringDueWorkInvoiceCandidate[]> {
    if (candidates.length === 0) {
        return candidates;
    }

    const dbRowByRecordId = new Map(
        persistedDbRows.map((row) => [row.record_id, row] as const),
    );
    const targets: BillableActivityProbeTarget[] = [];

    for (const candidate of candidates) {
        if (
            !candidate.canGenerate
            || candidate.notYetDue === true
            || (candidate.approvalBlockedEntryCount ?? 0) > 0
        ) {
            continue;
        }
        for (const member of candidate.members) {
            const dbRow = member.recordId ? dbRowByRecordId.get(member.recordId) : undefined;
            const contractLineId = dbRow?.contract_line_id ?? member.contractLineId ?? null;
            if (
                !member.canGenerate
                || member.isEarly
                || member.dueState !== 'due'
                || (member.approvalBlockedEntryCount ?? 0) > 0
                || !contractLineId
                || !member.recordId
                || member.attribution?.source === 'unresolved'
            ) {
                continue;
            }
            const chargeFamily = dbRow?.charge_family ?? null;
            const probeHourly = chargeFamily === 'hourly' || (chargeFamily === null && member.chargeType === 'Hourly');
            const probeUsage = chargeFamily === 'usage' || (chargeFamily === null && member.chargeType === 'Usage');
            if (!probeHourly && !probeUsage) {
                continue;
            }
            const activityStart =
                normalizeDateOnly(dbRow?.activity_window_start ?? dbRow?.service_period_start ?? member.servicePeriodStart)
                ?? member.servicePeriodStart;
            const activityEndExclusive =
                normalizeDateOnly(dbRow?.activity_window_end ?? dbRow?.service_period_end ?? member.servicePeriodEnd)
                ?? member.servicePeriodEnd;
            targets.push({
                targetKey: member.executionIdentityKey,
                clientId: member.clientId,
                contractLineId,
                probeHourly,
                probeUsage,
                servicePeriodStart: activityStart as ISO8601String,
                servicePeriodEndExclusive: activityEndExclusive as ISO8601String,
            });
        }
    }

    if (targets.length === 0) {
        return candidates;
    }

    const outcomeByKey = await probeRecurringBillableActivity(knex, tenant, targets);
    if (outcomeByKey.size === 0) {
        return candidates;
    }

    return candidates.map((candidate) => {
        const nextMembers = candidate.members.map((member) => {
            const outcome = outcomeByKey.get(member.executionIdentityKey);
            if (isProbeOutcomeNoBillableActivity(outcome)) {
                return { ...member, noBillableActivity: true };
            }
            return member;
        });

        const candidateNoBillableActivity =
            candidate.canGenerate
            && candidate.notYetDue !== true
            && (candidate.approvalBlockedEntryCount ?? 0) === 0
            && nextMembers.length > 0
            && nextMembers.every((member) => member.noBillableActivity === true);

        if (!candidateNoBillableActivity && nextMembers.every((member, i) => member === candidate.members[i])) {
            return candidate;
        }

        return {
            ...candidate,
            ...(candidateNoBillableActivity ? { noBillableActivity: true } : {}),
            members: nextMembers,
        };
    });
}

export const getAvailableRecurringDueWork = withAuth(async (
    user,
    { tenant },
    options: FetchRecurringDueWorkOptions = {},
): Promise<PaginatedRecurringDueWorkResult | ActionPermissionError> => {
    if (!await hasPermission(user as any, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const {
        page = 1,
        pageSize = 10,
    } = options;
    const { knex } = await createTenantKnex();
    const asOf = options.dateRange?.to ?? toISODate(Temporal.Now.plainDateISO());
    // Month-end early-close eligibility is defined on the account's effective
    // billing calendar — the same timezone-resolution function the generation
    // action re-validates with — never on the user's search window end and never
    // on the server host's clock. Resolve it once per listing so the flag and the
    // server-side gate cannot disagree about which day is the final calendar day.
    const effectiveTimeZone = await resolveEffectiveTimeZone(knex, tenant);
    const monthEndCloseEligibilityDate = Temporal.Now.instant()
      .toZonedDateTimeISO(effectiveTimeZone)
      .toPlainDate()
      .toString();

    try {
        // candidateBillingPeriods and persistedDbRows both derive straight from
        // `options`, so fetch them concurrently. clientMetadataById and
        // rawMaterializationGaps both depend only on candidateBillingPeriods, so they
        // run concurrently once it resolves. knex is a pooled connection (no shared
        // transaction here), so these parallel queries are safe.
        const [candidateBillingPeriods, persistedDbRows] = await Promise.all([
            fetchAvailableBillingPeriodsUnpaginated(knex, tenant, options),
            fetchPersistedRecurringDueWorkDbRows(knex, tenant, options),
        ]);
        const [clientMetadataById, rawMaterializationGaps] = await Promise.all([
            fetchClientBillingMetadataById(
                knex,
                tenant,
                Array.from(
                    new Set(candidateBillingPeriods.map((period) => period.client_id).filter(Boolean)),
                ),
            ),
            fetchClientCadenceMaterializationGaps(
                knex,
                tenant,
                candidateBillingPeriods,
            ),
        ]);
        const groupingMetadataByRecordId = new Map<string, RecurringDueWorkGroupingMetadata>(
            persistedDbRows.map((row) => [
                row.record_id,
                {
                    contractLineId: row.contract_line_id ?? null,
                    clientContractId: row.client_contract_id ?? row.contract_id ?? null,
                    purchaseOrderScopeKey: row.po_required ? row.client_contract_id ?? null : null,
                    currencyCode: row.currency_code ?? null,
                    taxSource: row.tax_source ?? null,
                    exportShapeKey: row.export_shape_key ?? null,
                },
            ] as const),
        );
        const persistedRows = mapPersistedRecurringDueWorkDbRowsToRows(
            persistedDbRows,
            asOf,
            groupingMetadataByRecordId,
        );
        const persistedIdentityKeys = new Set(
            persistedRows.map((row) => row.executionIdentityKey),
        );
        const repairableMaterializationGaps = await filterRepairableMaterializationGaps(
            knex,
            tenant,
            rawMaterializationGaps,
        );
        const materializationGaps = repairableMaterializationGaps.filter(
            (gap) => !persistedIdentityKeys.has(gap.executionIdentityKey),
        );
        const backfillSuppressionKeys = new Set(
            materializationGaps
                .map((gap) =>
                    buildBackfillSuppressionKey({
                        clientId: gap.clientId,
                        billingCycleId: gap.billingCycleId ?? null,
                        servicePeriodStart: gap.servicePeriodStart,
                        servicePeriodEnd: gap.servicePeriodEnd,
                        invoiceWindowStart: gap.invoiceWindowStart,
                        invoiceWindowEnd: gap.invoiceWindowEnd,
                    }),
                )
                .filter((key): key is string => Boolean(key)),
        );
        const readyPersistedRows = await attachInvoiceBillingProfileIds(knex, tenant, persistedRows.filter((row) => {
            const dbRow = row.recordId
                ? persistedDbRows.find((candidate) => candidate.record_id === row.recordId)
                : null;
            if (!dbRow || dbRow.reason_code !== 'backfill_materialization') {
                return true;
            }

            const suppressionKey = buildBackfillSuppressionKey({
                clientId: dbRow.client_id,
                billingCycleId: dbRow.billing_cycle_id ?? null,
                servicePeriodStart: dbRow.service_period_start,
                servicePeriodEnd: dbRow.service_period_end,
                invoiceWindowStart: dbRow.invoice_window_start,
                invoiceWindowEnd: dbRow.invoice_window_end,
            });
            return !suppressionKey || !backfillSuppressionKeys.has(suppressionKey);
        }), groupingMetadataByRecordId);
        const unresolvedNonContractRows = await fetchUnresolvedNonContractDueWorkRows(
            knex,
            candidateBillingPeriods,
            asOf,
            tenant,
            clientMetadataById,
            options.splitByInvoiceScope,
        );
        // Scheduled Prepaid Block issuances: dated one-off in-advance rows that
        // share the contract's invoice window (and grouping scope) with its Fixed rows.
        // Readiness uses the tenant business date (not the user's range end), the same
        // source as the issuance due dates and the billing engine's not-due-until guard.
        const prepaidBlockRows = await attachInvoiceBillingProfileIds(knex, tenant, await fetchPrepaidBlockIssuanceDueWorkRows(knex, {
            tenant,
            asOf: await resolvePrepaidBlockBusinessDate(knex, tenant) as ISO8601String,
            clientTaxSourceById: new Map(
                Array.from(clientMetadataById.entries()).map(([clientId, meta]) => [clientId, meta.taxSource] as const),
            ),
            options,
            groupingMetadataByRecordId,
        }), groupingMetadataByRecordId);
        const invoiceCandidates = buildRecurringDueWorkInvoiceCandidates(
            [...readyPersistedRows, ...unresolvedNonContractRows, ...prepaidBlockRows],
            groupingMetadataByRecordId,
            asOf,
            monthEndCloseEligibilityDate,
            options.splitByInvoiceScope,
        );
        const blockedInvoiceCandidates = applyClientCadenceMaterializationGapBlocks(
            invoiceCandidates,
            materializationGaps,
        );
        const approvalBlockedEntryCountsByExecutionIdentityKey = await detectRecurringApprovalBlockers({
            knex,
            tenant,
            rows: [...readyPersistedRows, ...unresolvedNonContractRows, ...prepaidBlockRows].map((row) => ({
                executionIdentityKey: row.executionIdentityKey,
                clientId: row.clientId,
                servicePeriodStart: row.servicePeriodStart,
                servicePeriodEnd: row.servicePeriodEnd,
                contractLineId: row.contractLineId ?? null,
                scheduleKey: row.scheduleKey ?? null,
            })),
        });
        const approvalWarningRows = [...readyPersistedRows, ...unresolvedNonContractRows, ...prepaidBlockRows].map((row) => ({
                executionIdentityKey: row.executionIdentityKey,
                clientId: row.clientId,
                servicePeriodStart: row.servicePeriodStart,
                servicePeriodEnd: row.servicePeriodEnd,
                contractLineId: row.contractLineId ?? null,
                scheduleKey: row.scheduleKey ?? null,
            }));
        const projectApprovalWarnings = await detectRecurringApprovalWarnings({
            knex,
            tenant,
            rows: approvalWarningRows,
        });
        const stalePrepaidBlockWarnings = await detectStalePendingPrepaidBlockWarnings({
            knex,
            tenant,
            rows: approvalWarningRows,
        });
        const approvalWarningsByExecutionIdentityKey = new Map(projectApprovalWarnings);
        for (const [key, extra] of stalePrepaidBlockWarnings) {
            approvalWarningsByExecutionIdentityKey.set(key, [...(approvalWarningsByExecutionIdentityKey.get(key) ?? []), ...extra]);
        }
        const approvalBlockedInvoiceCandidates = applyRecurringApprovalBlocksToInvoiceCandidates(
            blockedInvoiceCandidates,
            approvalBlockedEntryCountsByExecutionIdentityKey,
        );
        const warnedInvoiceCandidates = applyRecurringApprovalWarningsToInvoiceCandidates(
            approvalBlockedInvoiceCandidates,
            approvalWarningsByExecutionIdentityKey,
        );
        // Client filter runs on the full candidate set, before total/pagination.
        // materializationGaps are intentionally left unfiltered.
        const normalizedClientName = (options.clientName ?? '').trim().toLowerCase();
        const filteredInvoiceCandidates = normalizedClientName.length > 0
            ? warnedInvoiceCandidates.filter((candidate) =>
                (candidate.clientName ?? '').toLowerCase().includes(normalizedClientName))
            : warnedInvoiceCandidates;
        const total = filteredInvoiceCandidates.length;
        const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
        const offset = (page - 1) * pageSize;
        const visibleInvoiceCandidates = filteredInvoiceCandidates.slice(offset, offset + pageSize);
        // Surface deterministic fixed-line amounts as confirmed "known now" values.
        // Pricing runs AFTER pagination and on the visible candidates' own member
        // objects: the approval block/warning passes above clone members, so the
        // pre-pagination rows are no longer the ones we return. Nothing between
        // candidate building and here reads amountCents.
        await attachFixedContractLineAmountsToRows(
            visibleInvoiceCandidates.flatMap((candidate) => candidate.members),
            persistedDbRows,
        );
        await attachCadencePrepaidBlockAmountsToRows(
            knex,
            tenant,
            visibleInvoiceCandidates.flatMap((candidate) => candidate.members),
            persistedDbRows,
        );
        // Month-end close is only offered when generation would accept it; a
        // partially-listed or partially-materialized window must not present
        // an actionable close button. Runs on the visible page only — the flag
        // is a UI affordance and the action re-validates server-side anyway.
        const canonicalizedInvoiceCandidates =
            await revalidateMonthEndCloseEligibilityAgainstCanonicalWindow(
                knex,
                tenant,
                visibleInvoiceCandidates,
                monthEndCloseEligibilityDate,
            );
        // Probe ended hourly/usage-only windows on the current page in one batched
        // query so empty periods are surfaced up front as "No billable activity".
        const probedInvoiceCandidates = await attachNoBillableActivityFlagsToCandidates(
            knex,
            tenant,
            canonicalizedInvoiceCandidates,
            persistedDbRows,
        );

        // Leftovers of an old advance schedule on Hourly/Usage lines strand work but never block
        // invoicing of other windows, so they are appended after the block/suppression passes above.
        const strandedArrearsOnlyGaps = (await fetchStrandedArrearsOnlyLineGaps(knex, tenant))
            .filter((gap) => !options.clientId || gap.clientId === options.clientId);

        return {
            invoiceCandidates: probedInvoiceCandidates,
            materializationGaps: [...materializationGaps, ...strandedArrearsOnlyGaps],
            total,
            page,
            pageSize,
            totalPages,
        };
    } catch (error) {
        console.error('Error in getAvailableRecurringDueWork:', error);
        throw error;
    }
});

/**
 * Due date for an invoice dated `invoiceDate`, from the effective payment terms
 * of `billingProfileId` — or of the client's default profile when no profile
 * is given. Either way the profile inherits the client's terms unless it
 * overrides them.
 */
export const getDueDate = withAuth(async (
    user,
    { tenant },
    clientId: string,
    invoiceDate: ISO8601String,
    billingProfileId?: string | null
): Promise<ISO8601String | ActionPermissionError> => {
    if (!await hasPermission(user as any, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const { knex } = await createTenantKnex();
    return withTransaction(knex, async (trx: Knex.Transaction) =>
        resolveInvoiceDueDate(trx, tenant, clientId, invoiceDate, billingProfileId)
    );
});


/**
 * Gets the next billing date based on the current billing cycle.
 * The returned date serves as both:
 * 1. The exclusive end date for the current period (< this date)
 * 2. The inclusive start date for the next period (>= this date)
 * This ensures continuous coverage with no gaps or overlaps between billing periods.
 */
export const getNextBillingDate = withAuth(async (
    user,
    { tenant },
    clientId: string,
    currentEndDate: ISO8601String
): Promise<ISO8601String | ActionPermissionError> => {
    if (!await hasPermission(user as any, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }

    const { knex } = await createTenantKnex();
    const client = await withTransaction(knex, async (trx: Knex.Transaction) => {
        return await tenantDb(trx, tenant).table('client_billing_cycles')
            .where({
                client_id: clientId,
                tenant
            })
            .select('billing_cycle')
            .first();
    });

    const billingCycle = (client?.billing_cycle || 'monthly') as BillingCycleType;

    // Convert to PlainDate for consistent date arithmetic
    const currentDate = toPlainDate(currentEndDate);
    let nextDate;

    switch (billingCycle) {
        case 'weekly':
            nextDate = currentDate.add({ days: 7 });
            break;
        case 'bi-weekly':
            nextDate = currentDate.add({ days: 14 });
            break;
        case 'monthly':
            nextDate = currentDate.add({ months: 1 });
            break;
        case 'quarterly':
            nextDate = currentDate.add({ months: 3 });
            break;
        case 'semi-annually':
            nextDate = currentDate.add({ months: 6 });
            break;
        case 'annually':
            nextDate = currentDate.add({ years: 1 });
            break;
        default:
            nextDate = currentDate.add({ months: 1 });
    }

    // Return a PlainDate ISO string (YYYY-MM-DD) instead of a timestamp
    // This avoids timezone issues when parsing later
    return toISODate(nextDate);
});

export async function calculatePreviewTax(
    charges: IBillingCharge[],
    clientId: string,
    cycleEnd: ISO8601String,
    defaultTaxRegion: string,
    currencyCode: string,
    adjustments?: {
        discounts: AutomaticDiscountInput[];
        /** Line id each charge's discount allocation resolves to (by charge index). */
        chargeItemIds: string[];
    }
): Promise<number> {
    const { getCurrentUserAsync } = await import('../lib/authHelpers');
    const currentUser = await getCurrentUserAsync();
    if (!currentUser || !await hasPermission(currentUser as any, 'billing', 'read')) {
        throw new Error('Permission denied');
    }

    return calculatePreviewTaxAfterDiscounts(
        charges as unknown as TaxableChargeInput[],
        clientId,
        cycleEnd,
        defaultTaxRegion,
        currencyCode,
        adjustments
    );
}

export async function calculateChargeDetails(
    charge: IBillingCharge,
    clientId: string,
    endDate: ISO8601String,
    taxService: TaxService,
    defaultTaxRegion: string,
    currencyCode: string
): Promise<{ netAmount: number; taxCalculationResult: ITaxCalculationResult }> {
    let netAmount: number;

    // Use type guards to access specific properties safely
    // Need to await the result of the async type guard
    if (await isBucketCharge(charge)) {
        netAmount = (charge as IBucketCharge).overageHours > 0 ? Math.ceil(charge.total) : 0;
    } else {
        netAmount = Math.ceil(charge.total);
    }

    // Calculate tax only for taxable items with positive amounts
    const taxCalculationResult = charge.is_taxable !== false && netAmount > 0
        ? await taxService.calculateTax(
            clientId,
            netAmount,
            endDate,
            charge.tax_region || defaultTaxRegion,
            true,
            currencyCode
        )
        : { taxAmount: 0, taxRate: 0 };

    return { netAmount, taxCalculationResult };
}

/**
 * Approved hourly time dated inside a service period an issued invoice already
 * closed: what will bill on the next invoice, and what is outside the lookback.
 * Also the time and usage no invoice will read, because its contract line is inactive.
 */
export const getLateApprovedHourlyTime = withAuth(async (
    user,
    { tenant },
    options: { clientId?: string } = {},
): Promise<Array<ILateHourlyTimeNotice | IInactiveLineWorkNotice> | ActionPermissionError> => {
    if (!await hasPermission(user as any, 'billing', 'read')) {
        return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
    }
    const { knex } = await createTenantKnex();
    const scope = { clientId: options?.clientId };
    return [
        ...await findLateApprovedHourlyTime(knex, tenant, scope),
        ...await findUnbilledWorkOnInactiveLines(knex, tenant, scope),
    ];
});
