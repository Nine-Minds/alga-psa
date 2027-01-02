'use server';

import type { Knex } from 'knex';
import { createTenantKnex, withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import type { IUserWithRoles } from '@alga-psa/types';
import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import type { ActionMessageError, ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  leaveHeldEndedContractPeriodUnbilled,
  listHeldEndedContractPeriods,
  type HeldEndedContractPeriod,
} from '@alga-psa/shared/billingClients/endedContractHold';
import { lockTenantBilling } from '../lib/billing/billingMutationLock';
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

/**
 * Whether client scope lets this user decide on a held period, taking the client the review list shows it under. Call it
 * under the billing lock, in the transaction that writes. A refusal is answered as `not held`, which names nothing.
 */
async function clientScopeAllows(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  recordId: string,
): Promise<boolean> {
  const scope = await createClientScopeContext(trx, tenant, user);
  if (!(await scope.narrowing('client')).narrowed) return true;
  const [period] = await listHeldEndedContractPeriods(trx, tenant, recordId);
  return Boolean(period) && scope.permits('client', period.clientId);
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
  // Narrowed before pricing: an estimate may create the client's tax settings.
  const scope = await createClientScopeContext(knex, tenant, user as IUserWithRoles);
  const allowed = new Map<string, boolean>();
  const periods: HeldEndedContractPeriod[] = [];
  for (const period of await listHeldEndedContractPeriods(knex, tenant)) {
    if (!allowed.has(period.clientId)) allowed.set(period.clientId, await scope.permits('client', period.clientId));
    if (allowed.get(period.clientId)) periods.push(period);
  }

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
  const { status } = await withTransaction(knex, async (trx: Knex.Transaction) => {
    await lockTenantBilling(trx, tenant);
    if (!await clientScopeAllows(trx, tenant, user as IUserWithRoles, recordId)) return { status: 'not_held' as const };
    return restoreSkippedServicePeriod(trx, tenant, recordId, {
      may: { ordinary: false, endedContract: true },
      onlyHeld: true,
    });
  });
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
  const result = await withTransaction(knex, async (trx: Knex.Transaction) => {
    await lockTenantBilling(trx, tenant);
    if (!await clientScopeAllows(trx, tenant, user as IUserWithRoles, recordId)) return 'not_held' as const;
    return leaveHeldEndedContractPeriodUnbilled(trx, tenant, recordId);
  });
  if (result === 'not_held') {
    return actionError(
      'This period is no longer on hold. Refresh the list.',
      'msp/invoicing:automaticInvoices.endedContractHold.errors.notHeld',
    );
  }
  return { leftUnbilled: true };
});
