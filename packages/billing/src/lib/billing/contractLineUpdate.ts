import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
    DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
    resolveRecurringAuthoringPolicy,
} from '@shared/billingClients/recurringAuthoringPolicy';
import {
    normalizeLiveRecurringStorage,
    normalizeTemplateRecurringStorage,
} from '@shared/billingClients/recurrenceStorageModel';
import type { IContractLine } from '@alga-psa/types';
import { actionError, permissionError, getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY,
  isBundledServiceRateNotAllowedError,
} from '@alga-psa/shared/billingClients/bundledServiceRateError';
import { ContractLineTimingNotAllowedError } from '@shared/billingClients/contractLineTimingRule';
import { isClientCadenceFrequencyNotAllowedError } from '@shared/billingClients/clientCadenceFrequencyRule';
import { getContractLineBillingCycle } from '@shared/billingClients/clientCadenceLineFrequency';
import {
    describeContractLineDeactivationRefusal,
    getContractLineDeactivationRefusal,
} from '@shared/billingClients/contractLineDeactivationGuard';
import {
    retireContractLineServicePeriods,
    retirePeriodsOfInactiveLine,
} from '@shared/billingClients/contractLineBillingRetirement';
import { lockTenantBilling } from './billingMutationLock';
import { FixedMemberRatePairError } from '@shared/billingClients/fixedMemberRate';
import ContractLine from '../../models/contractLine';
import { updateContractTemplateLineInTransaction } from '../../repositories/contractTemplateLineRepository';
import { isRecurringUnitRevisionError } from './recurringUnitRevisionError';
import { validateContractLineWindow, normalizeContractLineDate } from './contractLineWindow';
import { clientCadenceFrequencyActionError } from './clientCadenceFrequencyActionError';

export async function getProtectedContractLinePeriods(trx: Knex | Knex.Transaction, tenant: string, contractLineId: string, lockRows = false) {
    const db = tenantDb(trx, tenant);
    const periods: Array<{ start: string; end: string }> = [];
    const normalizedPeriod = (startValue: unknown, endValue: unknown) => {
        const start = normalizeContractLineDate(startValue);
        const end = normalizeContractLineDate(endValue);
        return start && end ? { start, end } : null;
    };
    let claimsQuery = db.table('recurring_service_periods')
        .where('obligation_id', contractLineId)
        .select('lifecycle_state', 'service_period_start as start', 'service_period_end as end');
    if (lockRows && 'forUpdate' in claimsQuery) claimsQuery = claimsQuery.forUpdate();
    const allClaims = await claimsQuery;
    const claimed = allClaims.filter((p: any) => p.lifecycle_state === 'billed' || p.lifecycle_state === 'locked');
    periods.push(...claimed.flatMap((p: any) => {
        const period = normalizedPeriod(p.start, p.end);
        return period ? [period] : [];
    }));

    // Detail rows are the canonical line-level invoice relationship. Joining
    // through configuration keeps draft invoices in scope without treating an
    // unrelated line on the same contract as history for this line.
    const detailQuery = db.table('invoice_charge_details as iid');
    db.tenantJoin(detailQuery, 'contract_line_service_configuration as clsc', 'iid.config_id', 'clsc.config_id');
    db.tenantJoin(detailQuery, 'invoice_charges as ic', 'iid.item_id', 'ic.item_id');
    const details = await detailQuery.where('clsc.contract_line_id', contractLineId)
        .whereNotNull('iid.service_period_start').whereNotNull('iid.service_period_end')
        .select('iid.service_period_start as start', 'iid.service_period_end as end');
    periods.push(...details.flatMap((p: any) => {
        const period = normalizedPeriod(p.start, p.end);
        return period ? [period] : [];
    }));
    return {
        earliestStart: periods.length ? periods.map(p => p.start).sort()[0] : null,
        latestEnd: periods.length ? periods.map(p => p.end).sort().at(-1)! : null,
    };
}

export const PROTECTED_CONTRACT_LINE_CADENCE_LOCKED_CODE = 'PROTECTED_CONTRACT_LINE_CADENCE_LOCKED';

/**
 * Refusal for moving a line that has already been invoiced or claimed between
 * the client's billing schedule and the contract's own one.
 *
 * The cadence owner decides where the line's service periods come from, so
 * changing it on a billed line re-shapes the windows it invoices — exactly what
 * the protected-history rule exists to prevent. The frequency LABEL of a
 * client-cadence line may still be confirmed: the engine never reads it there,
 * so storing the client's cycle clears the mismatch flag and moves nothing that
 * was or will be invoiced.
 */
export class ProtectedContractLineCadenceError extends Error {
    readonly code = PROTECTED_CONTRACT_LINE_CADENCE_LOCKED_CODE;
    readonly statusCode = 409;

    constructor() {
        super(
            'This contract line has already been invoiced or claimed, so the schedule it bills on cannot change. '
            + 'Its billing frequency can still be confirmed as the billing cycle it bills on.',
        );
        this.name = 'ProtectedContractLineCadenceError';
    }
}

/** Cross-bundle safe check (the class can exist in more than one module graph). */
export function isProtectedContractLineCadenceError(error: unknown): boolean {
    return (
        error instanceof ProtectedContractLineCadenceError
        || (
            typeof error === 'object'
            && error !== null
            && (error as { code?: unknown }).code === PROTECTED_CONTRACT_LINE_CADENCE_LOCKED_CODE
        )
    );
}

/**
 * Refuses a cadence-owner change on a line with billed or claimed history,
 * however the request is shaped (an unchanged value is not a change). Called by
 * every write path that can set `cadence_owner`.
 */
export async function assertProtectedContractLineCadenceUnchanged(
    trx: Knex | Knex.Transaction,
    tenant: string,
    contractLineId: string,
    stored: { cadence_owner?: IContractLine['cadence_owner'] | null },
    requested: { cadence_owner?: IContractLine['cadence_owner'] | null },
): Promise<void> {
    const storedOwner = stored.cadence_owner ?? 'client';
    if (requested.cadence_owner === undefined || requested.cadence_owner === null) return;
    if (requested.cadence_owner === storedOwner) return;
    const protectedPeriods = await getProtectedContractLinePeriods(trx, tenant, contractLineId);
    if (protectedPeriods.earliestStart || protectedPeriods.latestEnd) {
        throw new ProtectedContractLineCadenceError();
    }
}

export async function getActiveContractLineAssignmentWindow(
    trx: Knex | Knex.Transaction,
    tenant: string,
    contractId: string,
): Promise<{ start: string | null; end: string | null }> {
    const db = tenantDb(trx, tenant);
    const query = db.table('client_contracts as cc');
    db.tenantJoin(query, 'contracts as c', 'c.contract_id', 'cc.contract_id');
    const assignment = await query.where({ 'cc.contract_id': contractId, 'cc.is_active': true })
        .first('cc.start_date', 'cc.end_date');
    return {
        start: normalizeContractLineDate(assignment?.start_date),
        end: normalizeContractLineDate(assignment?.end_date),
    };
}

/**
 * A stored contract-line rate is a recurring charge, never a credit. Negative
 * values are rejected at every write path and by a database check; recurring
 * credits are authored only through configured discounts.
 */
export function assertNonNegativeContractLineRate(value: unknown, label = 'Rate'): void {
    if (value === null || value === undefined) return;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) {
        throw new Error(`${label} must be zero or greater.`);
    }
}

export async function assertContractLineIsAuthorable(
    trx: Knex.Transaction,
    tenant: string,
    contractLineId: string,
): Promise<void> {
    const db = tenantDb(trx, tenant);
    const query = db.table('contract_lines as cl');
    db.tenantJoin(query, 'contracts as c', 'cl.contract_id', 'c.contract_id');

    const contract = await query
        .andWhere('cl.contract_line_id', contractLineId)
        .first('c.is_system_managed_default as is_system_managed_default') as { is_system_managed_default?: boolean } | undefined;

    if (contract?.is_system_managed_default === true) {
        throw new Error('System-managed default contracts are attribution-only; contract-line authoring is disabled.');
    }
}

export interface ContractLineUpdateOutcome {
    line: IContractLine;
    /** Column names written, for analytics. */
    updatedFields: string[];
    /** True when the line is a contract template line (no service periods to rebuild). */
    isTemplate: boolean;
    /**
     * True when only invoice text changed. Text is presentation, not billing
     * data: callers must not rematerialize service periods for it (the line
     * may already be invoiced).
     */
    presentationOnly: boolean;
}

const INVOICE_TEXT_KEYS = new Set(['invoice_line_description', 'invoice_line_subtitle']);

/** Blank invoice text means "use the default" (the line name / no subtitle). */
const normalizeInvoiceText = (value: unknown): string | null | undefined =>
    value === undefined ? undefined : typeof value === 'string' ? value.trim() || null : null;

/**
 * The line-field update of `updateContractLine`, run on a caller-owned
 * transaction and WITHOUT rematerializing service periods: the caller decides
 * when (and once) to rebuild them. Callers must already have checked permission.
 */
export async function updateContractLineInTransaction(
    trx: Knex.Transaction,
    tenant: string,
    planId: string,
    updateData: Partial<IContractLine>,
    mode: 'auto' | 'live' = 'auto',
): Promise<ContractLineUpdateOutcome> {
    // Template lines live in contract_template_lines, not contract_lines. Without this
    // branch the live lookup below reports the template line as not found and any
    // line-level edit (timing, cadence, rounding) is lost.
    const existingTemplateLine = mode === 'auto' && await tenantDb(trx, tenant).table('contract_template_lines')
        .where({ template_line_id: planId })
        .first('template_id', 'template_line_id');
    if (existingTemplateLine) {
        const result = await updateContractTemplateLineInTransaction(
            trx,
            tenant,
            String(existingTemplateLine.template_id),
            planId,
            {
                contract_line_name: updateData.contract_line_name,
                billing_frequency: updateData.billing_frequency,
                is_active: updateData.is_active,
                invoice_line_description: updateData.invoice_line_description,
                invoice_line_subtitle: updateData.invoice_line_subtitle,
                minimum_billable_time: updateData.minimum_billable_time,
                round_up_to_nearest: updateData.round_up_to_nearest,
                cadence_owner: updateData.cadence_owner,
                billing_timing: updateData.billing_timing,
                custom_rate: updateData.custom_rate,
                enable_proration: updateData.enable_proration,
                billing_cycle_alignment: (updateData as { billing_cycle_alignment?: 'start' | 'end' | 'prorated' }).billing_cycle_alignment,
            },
        );
        const templateLine = {
            contract_line_id: result.line.template_line_id,
            contract_line_name: result.line.template_line_name,
            billing_frequency: result.line.billing_frequency,
            is_custom: true,
            contract_id: result.line.template_id,
            tenant,
            display_order: result.line.display_order,
            custom_rate: result.line.custom_rate,
            billing_timing: result.line.billing_timing,
            cadence_owner: result.line.cadence_owner,
            contract_line_type: result.line.line_type,
            service_category: result.line.service_category,
            is_active: result.line.is_active,
            enable_proration: result.line.enable_proration,
            billing_cycle_alignment: result.line.billing_cycle_alignment,
            invoice_line_description: result.line.invoice_line_description,
            invoice_line_subtitle: result.line.invoice_line_subtitle,
            minimum_billable_time: result.line.minimum_billable_time,
            round_up_to_nearest: result.line.round_up_to_nearest,
            created_at: result.line.created_at,
            updated_at: result.line.updated_at,
        } as IContractLine;
        return { line: templateLine, updatedFields: result.updatedFields, isTemplate: true, presentationOnly: false };
    }

    // Match membership writes before taking a tuple lock or firing the PostgreSQL trigger.
    await lockTenantBilling(trx, tenant);
    await tenantDb(trx, tenant).table('contract_lines')
        .where('contract_line_id', planId).forUpdate().first('contract_line_id');
    const existingPlan = await ContractLine.findById(trx, planId);
    if (!existingPlan) {
        // Handle case where plan is not found before update attempt
        throw new Error(`Contract Line with ID ${planId} not found.`);
    }
    await assertContractLineIsAuthorable(trx, tenant, planId);
    await retirePeriodsOfInactiveLine(trx, tenant, existingPlan);

    // Invoice text only: write it and stop. It must not re-resolve recurring
    // policy or touch the line window.
    const patchKeys = Object.keys(updateData).filter((key) => key !== 'tenant' && (updateData as Record<string, unknown>)[key] !== undefined);
    if (patchKeys.length > 0 && patchKeys.every((key) => INVOICE_TEXT_KEYS.has(key))) {
        const textPatch: Record<string, unknown> = {};
        for (const key of patchKeys) textPatch[key] = normalizeInvoiceText((updateData as Record<string, unknown>)[key]);
        const [textUpdated] = await tenantDb(trx, tenant).table('contract_lines')
            .where({ contract_line_id: planId })
            .update({ ...textPatch, updated_at: trx.fn.now() })
            .returning('*');
        return { line: normalizeLiveRecurringStorage(textUpdated), updatedFields: patchKeys, isTemplate: false, presentationOnly: true };
    }

    // Remove tenant field if present in updateData to prevent override
    const { tenant: _, ...safeUpdateData } = updateData;
    assertNonNegativeContractLineRate(safeUpdateData.custom_rate);
    if (existingPlan.contract_id) {
        const windowError = await validateContractLineWindow(
            trx,
            tenant,
            existingPlan.contract_id,
            {
                start_date: safeUpdateData.start_date,
                end_date: safeUpdateData.end_date,
            },
            {
                start_date: existingPlan.start_date,
                end_date: existingPlan.end_date,
            },
        );
        if (windowError) {
            throw new Error(windowError);
        }
    }
    if ('start_date' in safeUpdateData) {
        safeUpdateData.start_date = normalizeContractLineDate(safeUpdateData.start_date);
    }
    if ('end_date' in safeUpdateData) {
        safeUpdateData.end_date = normalizeContractLineDate(safeUpdateData.end_date);
    }
    if (safeUpdateData.is_active === false && existingPlan.is_active !== false) {
        const refusal = await getContractLineDeactivationRefusal(trx, tenant, planId);
        if (refusal) throw new Error(describeContractLineDeactivationRefusal(refusal, 'deactivate'));
    }
    const protectedPeriods = await getProtectedContractLinePeriods(trx, tenant, planId, true);
    const persistedStart = normalizeContractLineDate(existingPlan.start_date);
    const persistedEnd = normalizeContractLineDate(existingPlan.end_date);
    const proposedStart = 'start_date' in safeUpdateData
        ? normalizeContractLineDate(safeUpdateData.start_date)
        : persistedStart;
    const proposedEnd = 'end_date' in safeUpdateData
        ? normalizeContractLineDate(safeUpdateData.end_date)
        : persistedEnd;
    const updatesWindow = 'start_date' in safeUpdateData || 'end_date' in safeUpdateData;
    if (updatesWindow && existingPlan.contract_id && (protectedPeriods.earliestStart || protectedPeriods.latestEnd)) {
        const assignmentWindow = await getActiveContractLineAssignmentWindow(trx, tenant, existingPlan.contract_id);
        const effectiveStart = proposedStart ?? assignmentWindow.start;
        const effectiveEnd = proposedEnd ?? assignmentWindow.end;
        if (protectedPeriods.earliestStart && effectiveStart && effectiveStart > protectedPeriods.earliestStart) {
            throw new Error(`Protected line start date must be on or before ${protectedPeriods.earliestStart} because that is the earliest protected service-period start.`);
        }
        if (protectedPeriods.latestEnd && effectiveEnd && effectiveEnd < protectedPeriods.latestEnd) {
            throw new Error(`Protected line end date must be on or after ${protectedPeriods.latestEnd} because that is the latest protected service-period end.`);
        }
    }
    // A billed line bills on the cadence it was invoiced on. The frequency label
    // may still be confirmed (the policy below normalizes it), but the owner
    // cannot move.
    if (
        (safeUpdateData.cadence_owner ?? null) !== null
        && safeUpdateData.cadence_owner !== (existingPlan.cadence_owner ?? 'client')
        && (protectedPeriods.earliestStart || protectedPeriods.latestEnd)
    ) {
        throw new ProtectedContractLineCadenceError();
    }
    if (typeof safeUpdateData.invoice_line_description === 'string') {
        safeUpdateData.invoice_line_description = safeUpdateData.invoice_line_description.trim() || null;
    }
    if (typeof safeUpdateData.invoice_line_subtitle === 'string') {
        safeUpdateData.invoice_line_subtitle = safeUpdateData.invoice_line_subtitle.trim() || null;
    }
    // Under client cadence the engine bills one CLIENT period at a time and
    // never reads the line's frequency, so the policy normalizes it to the
    // client's cycle for anything this request authors. A request that repeats
    // the stored values of a legacy mismatched line is not a change: it saves
    // and its frequency is left byte-identical.
    const clientBillingCycle =
        'cadence_owner' in safeUpdateData || 'billing_frequency' in safeUpdateData
            ? await getContractLineBillingCycle(trx, tenant, existingPlan.contract_id, { contractLineId: planId })
            : null;
    const recurringAuthoringPolicy = resolveRecurringAuthoringPolicy({
        // Post-update type: a type change to Hourly/Usage resets inherited advance.
        lineType: safeUpdateData.contract_line_type ?? existingPlan.contract_line_type ?? null,
        cadenceOwner: safeUpdateData.cadence_owner,
        fallbackCadenceOwner: existingPlan.cadence_owner ?? DEFAULT_RECURRING_AUTHORING_CADENCE_OWNER,
        billingTiming: safeUpdateData.billing_timing,
        fallbackBillingTiming: existingPlan.billing_timing,
        billingFrequency: safeUpdateData.billing_frequency,
        fallbackBillingFrequency: existingPlan.billing_frequency,
        clientBillingCycle,
    });
    safeUpdateData.cadence_owner = recurringAuthoringPolicy.cadenceOwner;
    safeUpdateData.billing_timing = recurringAuthoringPolicy.billingTiming;
    if (recurringAuthoringPolicy.billingFrequency !== null
        && recurringAuthoringPolicy.billingFrequency !== existingPlan.billing_frequency) {
        safeUpdateData.billing_frequency = recurringAuthoringPolicy.billingFrequency;
    } else {
        delete safeUpdateData.billing_frequency;
    }

    // If the plan is hourly, remove only the per-service hourly_rate field
    // minimum_billable_time and round_up_to_nearest are now contract-line-level
    if (existingPlan.contract_line_type === 'Hourly') {
        delete safeUpdateData.hourly_rate;
    }

    // Proceed with the update using the potentially modified data
    // Ensure ContractLine.update handles empty updateData gracefully if all fields were removed
    const plan = await ContractLine.update(trx, planId, safeUpdateData);
    if (safeUpdateData.is_active === false) await retireContractLineServicePeriods(trx, tenant, planId);
    const enrichedPlan: IContractLine = normalizeLiveRecurringStorage(plan);

    return { line: enrichedPlan, updatedFields: Object.keys(safeUpdateData), isTemplate: false, presentationOnly: false };
}

export type ContractLineActionError = ActionMessageError | ActionPermissionError;

export function contractLineActionErrorFrom(error: unknown): ContractLineActionError | null {
    if (isBundledServiceRateNotAllowedError(error)) {
      return actionError(error.message, BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY, { service: error.serviceName });
    }

    if (error instanceof Error && error.message.startsWith('Permission denied:')) {
        return permissionError(error.message, getActionErrorMessageKey(error));
    }

    if (isRecurringUnitRevisionError(error)) {
        return actionError(error.message);
    }

    if (error instanceof Error) {
        if (error.message.includes('not found')) {
            return actionError('The selected contract line is no longer available. Please refresh and try again.', 'msp/contract-lines:errors.line.unavailable');
        }
        if (error.message === 'System-managed default contracts are attribution-only; contract-line authoring is disabled.') {
            return actionError(error.message);
        }
        if (error instanceof ContractLineTimingNotAllowedError) {
            return actionError(error.message, 'msp/contract-lines:errors.line.advanceTimingNotAllowed');
        }
        if (isProtectedContractLineCadenceError(error)) {
            return actionError(error.message, 'msp/contracts:contractLines.errors.protectedCadenceOwner');
        }
        if (isClientCadenceFrequencyNotAllowedError(error)) {
            return clientCadenceFrequencyActionError(error);
        }
        if (error.message.startsWith('Cannot update fixed') || error.message.startsWith('Cannot deactivate this contract line')) {
            return actionError(error.message);
        }
        if (error.message.includes('must be zero or greater')) {
            return actionError(error.message);
        }
        if (error.message.startsWith('Protected line start date') || error.message.startsWith('Protected line end date')) {
            const start = error.message.startsWith('Protected line start date');
            return actionError(error.message, start
                ? 'msp/contracts:contractLines.errors.protectedStartDate'
                : 'msp/contracts:contractLines.errors.protectedEndDate',
                { boundary: error.message.match(/on or (?:before|after) ([0-9-]+)/)?.[1] ?? '' });
        }
        if (error.message.startsWith('Line start date') || error.message.startsWith('Line end date')) return actionError(error.message);
    }

    const dbError = error as { code?: string; column?: string };
    if (dbError?.code === '22P02') {
        return actionError('One of the selected contract line values is invalid. Please refresh and try again.', 'msp/contract-lines:errors.line.invalidValue');
    }
    if (dbError?.code === '23502') {
        return dbError.column
          ? actionError(
              `Missing required contract line field: ${dbError.column}.`,
              'msp/contract-lines:errors.line.missingFieldNamed',
              { field: dbError.column },
            )
          : actionError('Missing required contract line field.', 'msp/contract-lines:errors.line.missingField');
    }
    if (dbError?.code === '23503') {
        return actionError('The selected contract or contract line no longer exists. Please refresh and try again.', 'msp/contract-lines:errors.line.referenceMissing');
    }
    if (dbError?.code === '23505') {
        return actionError('This contract line change conflicts with an existing record. Please refresh and try again.', 'msp/contract-lines:errors.line.conflict');
    }
    if (
        dbError?.code === '23514' ||
        error instanceof FixedMemberRatePairError ||
        (error as { name?: string } | null)?.name === 'FixedMemberRatePairError'
    ) {
        return actionError('One of the contract line values is not allowed. Please review the form and try again.', 'msp/contract-lines:errors.line.notAllowed');
    }

    return null;
}
