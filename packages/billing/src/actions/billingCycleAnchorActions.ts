'use server'

import { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';

import type { BillingCycleType } from '@alga-psa/types';
import type { ISO8601String } from '@alga-psa/types';
import {
  ensureUtcMidnightIsoDate,
  getAnchorDefaultsForCycle,
  getBillingPeriodForDate,
  getNextBillingBoundaryAfter,
  normalizeAnchorSettingsForCycle,
  validateAnchorSettingsForCycle,
  type BillingCycleAnchorSettingsInput,
  type NormalizedBillingCycleAnchorSettings
} from '../lib/billing/billingCycleAnchors';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { CONTRACTS_BILLING_AREA } from '../lib/billing/billingAreaPermission';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  CLIENT_CADENCE_SCHEDULE_CONTEXT,
  type ClientCadenceScheduleContext
} from '@shared/billingClients/clientCadenceScheduleContext';
import { ensureClientBillingSettingsRow } from '@shared/billingClients/billingSettings';
import { applyClientCadenceChange } from '@alga-psa/shared/billingClients';
import { getClientLineBillingCycle, getContractLineBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceLineFrequency';

function isDateObject(val: unknown): val is Date {
  return Object.prototype.toString.call(val) === '[object Date]';
}

function normalizeDbIsoUtcMidnight(value: unknown): ISO8601String {
  if (typeof value === 'string') {
    return ensureUtcMidnightIsoDate(value);
  }
  if (isDateObject(value)) {
    return ensureUtcMidnightIsoDate(value.toISOString());
  }
  return ensureUtcMidnightIsoDate(String(value));
}

export type ClientBillingCycleAnchorConfig = {
  billingCycle: BillingCycleType;
  anchor: NormalizedBillingCycleAnchorSettings;
  cadenceContext: ClientCadenceScheduleContext;
  /** Only when a contract was named: the cycle a new line of it bills on, which its billing profile may set. */
  newLineBillingCycle?: BillingCycleType;
};

/** The contract a line is being added to: a stored one, or the profile chosen for a new one. */
export interface NewLineContract {
  contractId?: string | null;
  contractProfileId?: string | null;
}

type BillingCycleAnchorActionError = ActionMessageError | ActionPermissionError;

export const getClientBillingCycleAnchor = withAuth(async (
  user,
  { tenant },
  clientId: string,
  contract?: NewLineContract
): Promise<ClientBillingCycleAnchorConfig | BillingCycleAnchorActionError> => {
  if (!await hasPermission(user as any, 'billing', 'read', undefined, CONTRACTS_BILLING_AREA)) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();
  if (!tenant) {
    return actionError('No tenant context. Please refresh and try again.', 'msp/billing:errors.context.noTenantContext');
  }

  const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const client = await tenantDb(trx, tenant).table('clients')
      .where({ client_id: clientId })
      .first()
      .select('billing_cycle');
    if (!client) {
      return actionError('Client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.client.notFoundRefresh');
    }

    const settings = await tenantDb(trx, tenant).table('client_billing_settings')
      .where({ client_id: clientId })
      .first()
      .select(
        'billing_cycle_anchor_day_of_month',
        'billing_cycle_anchor_month_of_year',
        'billing_cycle_anchor_day_of_week',
        'billing_cycle_anchor_reference_date'
      );

    const billingCycle = (client.billing_cycle ?? 'monthly') as BillingCycleType;
    const normalized = normalizeAnchorSettingsForCycle(billingCycle, {
      dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? null,
      monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? null,
      dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? null,
      referenceDate: settings?.billing_cycle_anchor_reference_date
        ? normalizeDbIsoUtcMidnight(settings.billing_cycle_anchor_reference_date)
        : null
    });

    const profiles = { contractProfileId: contract?.contractProfileId };
    const newLineBillingCycle = contract && (contract.contractId
      ? await getContractLineBillingCycle(trx, tenant, contract.contractId, profiles)
      : await getClientLineBillingCycle(trx, tenant, clientId, profiles));

    return {
      billingCycle,
      anchor: normalized,
      cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT,
      ...(newLineBillingCycle ? { newLineBillingCycle: newLineBillingCycle as BillingCycleType } : {}),
    } satisfies ClientBillingCycleAnchorConfig;
  });

  return result;
});

export type UpdateClientBillingCycleAnchorInput = {
  clientId: string;
  billingCycle: BillingCycleType;
  anchor: BillingCycleAnchorSettingsInput;
};

export const updateClientBillingCycleAnchor = withAuth(async (
  user,
  { tenant },
  input: UpdateClientBillingCycleAnchorInput
): Promise<{ success: true } | BillingCycleAnchorActionError> => {
  if (!await hasPermission(user as any, 'billing', 'update')) {
    return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
  }
  const { knex } = await createTenantKnex();
  if (!tenant) {
    return actionError('No tenant context. Please refresh and try again.', 'msp/billing:errors.context.noTenantContext');
  }

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      // Anchor edits go through the same shared layer as cycle changes so the
      // scalar, anchor, cycle windows, and service-period ledger never drift.
      await applyClientCadenceChange(trx, tenant, {
        clientId: input.clientId,
        billingCycle: input.billingCycle,
        anchor: input.anchor,
      });
    });
  } catch (error) {
    if (error instanceof Error && /client.*not found/i.test(error.message)) {
      return actionError('Client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.client.notFoundRefresh');
    }
    throw error;
  }

  return { success: true };
});

export type BillingCyclePeriodPreview = {
  periodStartDate: ISO8601String;
  periodEndDate: ISO8601String;
};

export type BillingCyclePeriodPreviewResult = {
  cadenceContext: ClientCadenceScheduleContext;
  periods: BillingCyclePeriodPreview[];
};

export const previewBillingPeriodsForSchedule = withAuth(async (
  user,
  { tenant },
  billingCycle: BillingCycleType,
  anchor: BillingCycleAnchorSettingsInput,
  options: { count?: number; referenceDate?: ISO8601String } = {}
): Promise<BillingCyclePeriodPreviewResult | BillingCycleAnchorActionError> => {
  try {
    validateAnchorSettingsForCycle(billingCycle, anchor);
  } catch (error) {
    if (error instanceof Error) {
      return actionError(error.message);
    }
    throw error;
  }
  const normalized = normalizeAnchorSettingsForCycle(billingCycle, anchor);

  const count = Math.max(1, Math.min(options.count ?? 3, 12));
  const referenceDate = ensureUtcMidnightIsoDate(
    options.referenceDate ?? (new Date().toISOString().split('T')[0] + 'T00:00:00Z')
  );

  const firstPeriod = getBillingPeriodForDate(referenceDate, billingCycle, normalized);
  const periods: BillingCyclePeriodPreview[] = [
    { periodStartDate: firstPeriod.periodStartDate, periodEndDate: firstPeriod.periodEndDate }
  ];

  for (let i = 1; i < count; i++) {
    const previous = periods[periods.length - 1];
    const nextEnd = getNextBillingBoundaryAfter(previous.periodStartDate, billingCycle, normalized);
    const nextNext = getNextBillingBoundaryAfter(nextEnd, billingCycle, normalized);
    periods.push({ periodStartDate: nextEnd, periodEndDate: nextNext });
  }

  return {
    cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT,
    periods
  };
});

export const previewClientBillingPeriods = withAuth(async (
  user,
  { tenant },
  clientId: string,
  options: { count?: number; referenceDate?: ISO8601String } = {}
): Promise<BillingCyclePeriodPreviewResult | BillingCycleAnchorActionError> => {
  if (!await hasPermission(user as any, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();
  if (!tenant) {
    return actionError('No tenant context. Please refresh and try again.', 'msp/billing:errors.context.noTenantContext');
  }

  const count = Math.max(1, Math.min(options.count ?? 3, 12));
  const referenceDate = ensureUtcMidnightIsoDate(
    options.referenceDate ?? (new Date().toISOString().split('T')[0] + 'T00:00:00Z')
  );

  const config = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const client = await tenantDb(trx, tenant).table('clients')
      .where({ client_id: clientId })
      .first()
      .select('billing_cycle');
    if (!client) {
      return actionError('Client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.client.notFoundRefresh');
    }

    const settings = await tenantDb(trx, tenant).table('client_billing_settings')
      .where({ client_id: clientId })
      .first()
      .select(
        'billing_cycle_anchor_day_of_month',
        'billing_cycle_anchor_month_of_year',
        'billing_cycle_anchor_day_of_week',
        'billing_cycle_anchor_reference_date'
      );

    const billingCycle = (client.billing_cycle ?? 'monthly') as BillingCycleType;
    const defaults = getAnchorDefaultsForCycle(billingCycle);
    const normalized = normalizeAnchorSettingsForCycle(billingCycle, {
      dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? defaults.dayOfMonth,
      monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? defaults.monthOfYear,
      dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? defaults.dayOfWeek,
      referenceDate: settings?.billing_cycle_anchor_reference_date
        ? normalizeDbIsoUtcMidnight(settings.billing_cycle_anchor_reference_date)
        : defaults.referenceDate
    });

    return { billingCycle, anchor: normalized } as const;
  });

  const firstPeriod = getBillingPeriodForDate(referenceDate, config.billingCycle, config.anchor);
  const periods: BillingCyclePeriodPreview[] = [
    { periodStartDate: firstPeriod.periodStartDate, periodEndDate: firstPeriod.periodEndDate }
  ];

  for (let i = 1; i < count; i++) {
    const previous = periods[periods.length - 1];
    const nextEnd = getNextBillingBoundaryAfter(previous.periodStartDate, config.billingCycle, config.anchor);
    const nextNext = getNextBillingBoundaryAfter(nextEnd, config.billingCycle, config.anchor);
    periods.push({ periodStartDate: nextEnd, periodEndDate: nextNext });
  }

  return {
    cadenceContext: CLIENT_CADENCE_SCHEDULE_CONTEXT,
    periods
  };
});

export { ensureClientBillingSettingsRow };
