'use server';

import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  leaveHeldEndedContractPeriodUnbilled,
  listHeldEndedContractPeriods,
  type HeldEndedContractPeriod,
} from '@alga-psa/shared/billingClients/endedContractHold';
import { BillingEngine, createFixedChargePreviewSession } from '../lib/billing/billingEngine';
import { restoreSkippedServicePeriod } from '../lib/billing/restoreSkippedServicePeriod';

const RESOURCE = 'billing.recurring_service_periods';

export interface HeldEndedContractPeriodRow extends HeldEndedContractPeriod {
  /** Fixed fee before tax. Null when only invoice generation can tell (time, usage). */
  estimateCents: number | null;
}

export interface HeldEndedContractPeriodsView {
  rows: HeldEndedContractPeriodRow[];
  canDecide: boolean;
}

export const getHeldEndedContractPeriods = withAuth(async (
  user,
  { tenant },
): Promise<HeldEndedContractPeriodsView | ActionPermissionError> => {
  if (!await hasPermission(user as any, RESOURCE, 'view')) {
    return permissionError('Permission denied: Cannot view recurring service periods');
  }
  const canDecide = await hasPermission(user as any, RESOURCE, 'correct_history');
  const { knex } = await createTenantKnex();
  const periods = await listHeldEndedContractPeriods(knex, tenant);

  const engine = new BillingEngine();
  const session = createFixedChargePreviewSession();
  const amountsByWindow = new Map<string, Map<string, number>>();
  const rows: HeldEndedContractPeriodRow[] = [];
  // One window at a time: pricing may lazily create a client's tax settings.
  for (const period of periods) {
    let estimateCents: number | null = null;
    if (period.isLive && period.contractLineType?.toLowerCase() === 'fixed') {
      const key = `${period.clientId}:${period.invoiceWindowStart}:${period.invoiceWindowEnd}`;
      let amounts = amountsByWindow.get(key);
      if (!amounts) {
        amounts = await engine.previewFixedChargeAmountsForInvoiceWindow(
          period.clientId,
          period.invoiceWindowStart,
          period.invoiceWindowEnd,
          session,
          { heldPeriods: true },
        );
        amountsByWindow.set(key, amounts);
      }
      estimateCents = amounts.get(period.contractLineId) ?? null;
    }
    rows.push({ ...period, estimateCents });
  }
  return { rows, canDecide };
});

export const releaseHeldEndedContractPeriodAction = withAuth(async (
  user,
  { tenant },
  recordId: string,
): Promise<{ released: true } | ActionMessageError | ActionPermissionError> => {
  if (!await hasPermission(user as any, RESOURCE, 'correct_history')) {
    return permissionError('Permission denied: Cannot release held service periods');
  }
  const { knex } = await createTenantKnex();
  const { status } = await withTransaction(knex, (trx: any) =>
    restoreSkippedServicePeriod(trx, tenant, recordId, {
      may: { ordinary: false, endedContract: true },
      onlyHeld: true,
    }));
  if (status !== 'restored' && status !== 'inactive') {
    return actionError(
      'This period is no longer on hold. Refresh the list.',
      'msp/invoicing:automaticInvoices.endedContractHold.errors.notHeld',
    );
  }
  if (status === 'inactive') {
    return actionError(
      'This contract or contract line is switched off, so the period cannot be invoiced. Activate it first.',
      'msp/invoicing:automaticInvoices.endedContractHold.errors.inactive',
    );
  }
  return { released: true };
});

export const leaveHeldEndedContractPeriodUnbilledAction = withAuth(async (
  user,
  { tenant },
  recordId: string,
): Promise<{ leftUnbilled: true } | ActionMessageError | ActionPermissionError> => {
  if (!await hasPermission(user as any, RESOURCE, 'correct_history')) {
    return permissionError('Permission denied: Cannot write off held service periods');
  }
  const { knex } = await createTenantKnex();
  const result = await withTransaction(knex, (trx: any) =>
    leaveHeldEndedContractPeriodUnbilled(trx, tenant, recordId));
  if (result === 'not_held') {
    return actionError(
      'This period is no longer on hold. Refresh the list.',
      'msp/invoicing:automaticInvoices.endedContractHold.errors.notHeld',
    );
  }
  return { leftUnbilled: true };
});
