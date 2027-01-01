'use server'

import type { Knex } from 'knex';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';
import { isMspPrincipalUserType } from '@alga-psa/types';
import type { ISO8601String } from '@alga-psa/types';
import {
  ensureUtcMidnightIsoDate,
  normalizeAnchorSettingsForCycle,
  type BillingCycleAnchorSettingsInput,
  type NormalizedBillingCycleAnchorSettings
} from '../lib/billing/billingCycleAnchors';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { MspPermissionError } from '@alga-psa/authorization/rbac';
import { updateAuthorizedClientBillingSchedule } from '@alga-psa/shared/billingClients/clientBillingMutations';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  previewClientCadenceScheduleChange,
  type ClientCadenceChangePreview,
} from '@alga-psa/shared/billingClients';
import { profileBillingCycle } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';

import type { PreviewClientCadenceChangeInput } from '@alga-psa/shared/billingClients/clientCadencePeriodValue';

export type { PreviewClientCadenceChangeInput };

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

export type ClientBillingScheduleConfig = {
  billingCycle: BillingCycleType;
  anchor: NormalizedBillingCycleAnchorSettings;
};

type BillingScheduleActionError = ActionMessageError | ActionPermissionError;

export const getClientBillingScheduleSummaries = withAuth(async (
  user,
  { tenant },
  clientIds: string[]
): Promise<Record<string, ClientBillingScheduleConfig> | BillingScheduleActionError> => {
  if (!await hasPermission(user as any, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  if (clientIds.length === 0) {
    return {};
  }

  const { knex } = await createTenantKnex();

  const rows = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const db = tenantDb(trx, tenant);
    const query = db.table('clients as c');
    db.tenantJoin(query, 'client_billing_settings as s', 's.client_id', 'c.client_id', { type: 'left' });
    db.tenantJoin(query, 'client_billing_profiles as p', 'p.client_id', 'c.client_id', {
      type: 'left',
      on: (join) => join.andOn('p.is_default', '=', trx.raw('true')),
    });

    return await query
      .whereIn('c.client_id', clientIds)
      .select({
        client_id: 'c.client_id',
        billing_cycle: 'c.billing_cycle',
        profile_billing_cycle: 'p.billing_cycle',
        billing_cycle_anchor_day_of_month: 's.billing_cycle_anchor_day_of_month',
        billing_cycle_anchor_month_of_year: 's.billing_cycle_anchor_month_of_year',
        billing_cycle_anchor_day_of_week: 's.billing_cycle_anchor_day_of_week',
        billing_cycle_anchor_reference_date: 's.billing_cycle_anchor_reference_date',
      });
  });

  const summaries: Record<string, ClientBillingScheduleConfig> = {};
  for (const row of rows) {
    // The default profile's own cycle is the one the client's invoices follow.
    const billingCycle = profileBillingCycle(row.profile_billing_cycle)
      ?? ((row.billing_cycle ?? 'monthly') as BillingCycleType);
    summaries[row.client_id] = {
      billingCycle,
      anchor: normalizeAnchorSettingsForCycle(billingCycle, {
        dayOfMonth: row.billing_cycle_anchor_day_of_month ?? null,
        monthOfYear: row.billing_cycle_anchor_month_of_year ?? null,
        dayOfWeek: row.billing_cycle_anchor_day_of_week ?? null,
        referenceDate: row.billing_cycle_anchor_reference_date
          ? normalizeDbIsoUtcMidnight(row.billing_cycle_anchor_reference_date)
          : null
      })
    };
  }

  return summaries;
});

export type UpdateClientBillingScheduleInput = {
  clientId: string;
  billingCycle: BillingCycleType;
  anchor: BillingCycleAnchorSettingsInput;
  billingHistoryStartDate?: ISO8601String | null;
};

export const updateClientBillingSchedule = withAuth(async (
  user,
  { tenant },
  input: UpdateClientBillingScheduleInput
): Promise<{ success: true } | BillingScheduleActionError> => {
  const { knex } = await createTenantKnex();

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await updateAuthorizedClientBillingSchedule(trx, tenant, user, input);
    });
  } catch (error) {
    if (error instanceof MspPermissionError) return permissionError(error.message);
    if (error instanceof Error && /client.*not found/i.test(error.message)) {
      return actionError('Client not found. It may have been updated or deleted. Please refresh and try again.', 'msp/billing:errors.client.notFoundRefresh');
    }
    throw error;
  }

  return { success: true };
});

/**
 * Dry-run a cadence change so the UI can show the impact before applying it.
 * Reads only — no scalar, anchor, cycle-window, or ledger rows are written.
 * When no anchor is supplied (a plain cycle switch) the client's current anchor
 * is read and adapted to the new cycle, matching what `updateBillingCycle` does.
 */
export const previewClientCadenceChange = withAuth(async (
  user,
  { tenant },
  input: PreviewClientCadenceChangeInput
): Promise<ClientCadenceChangePreview | BillingScheduleActionError> => {
  // Portal billing permissions do not grant access to MSP contract rates.
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'read')) {
    return permissionError('Permission denied: billing read required', 'msp/billing:errors.permissions.billingRead');
  }
  const { knex } = await createTenantKnex();

  // The preview returns contract rates, so it must respect client scope.
  if (!(await (await createClientScopeContext(knex, tenant, user as any)).permits('client', input.clientId))) {
    return permissionError('Permission denied: you do not have access to this client’s billing.', 'msp/billing:errors.permissions.clientBillingAccess');
  }

  return await withTransaction(knex, async (trx: Knex.Transaction) => {
    let anchorInput = input.anchor;
    if (!anchorInput) {
      const settings = await tenantDb(trx, tenant).table('client_billing_settings')
        .where({ client_id: input.clientId })
        .first()
        .select(
          'billing_cycle_anchor_day_of_month',
          'billing_cycle_anchor_month_of_year',
          'billing_cycle_anchor_day_of_week',
          'billing_cycle_anchor_reference_date'
        );
      anchorInput = {
        dayOfMonth: settings?.billing_cycle_anchor_day_of_month ?? null,
        monthOfYear: settings?.billing_cycle_anchor_month_of_year ?? null,
        dayOfWeek: settings?.billing_cycle_anchor_day_of_week ?? null,
        referenceDate: settings?.billing_cycle_anchor_reference_date
          ? normalizeDbIsoUtcMidnight(settings.billing_cycle_anchor_reference_date)
          : null,
      };
    }

    const normalized = normalizeAnchorSettingsForCycle(input.billingCycle, anchorInput);

    return previewClientCadenceScheduleChange(trx, {
      tenant,
      clientId: input.clientId,
      billingCycle: input.billingCycle,
      anchor: normalized,
    }, async (projection) => {
      const { BillingEngine } = await import('../lib/billing/billingEngine');
      return BillingEngine.forTransaction(trx, tenant).projectClientCadenceLineValues(projection);
    });
  });
});
