import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { applyClientCadenceChange, type ApplyClientCadenceChangeInput } from './applyClientCadenceChange';
import { createNextBillingCycle } from './billingSchedule';
import type { BillingCycleCreationResult } from './createBillingCycles';
import { requireBillingClient } from './billingClientAuthorization';
import { lockTenantBilling } from './billingMutationLock';

export async function updateAuthorizedClientBillingSchedule(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  input: ApplyClientCadenceChangeInput,
): Promise<void> {
  await lockTenantBilling(trx, tenant);
  await requireBillingClient(trx, tenant, user, input.clientId, 'billing', 'update');
  await applyClientCadenceChange(trx, tenant, input);
}

export function nextBillingCycleStatus(periodEndDate?: string) {
  const isEarly = Boolean(periodEndDate && new Date(periodEndDate) > new Date(new Date().toISOString().slice(0, 10)));
  return { canCreate: !isEarly, isEarly, periodEndDate: isEarly ? periodEndDate : undefined };
}

export async function canCreateNextBillingCycle(trx: Knex.Transaction, tenant: string, clientId: string) {
  const latest = await tenantDb(trx, tenant).table('client_billing_cycles')
    .where({ client_id: clientId, is_active: true })
    .orderBy('period_end_date', 'desc', 'last')
    .first('period_end_date');
  return nextBillingCycleStatus(latest?.period_end_date);
}

class BillingCycleCreationRefused extends Error {
  constructor(readonly result: BillingCycleCreationResult) {
    super(result.message ?? 'Billing cycle creation failed');
  }
}

export async function createAuthorizedNextBillingCycle(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  effectiveDate?: string,
) {
  await lockTenantBilling(trx, tenant);
  await requireBillingClient(trx, tenant, user, clientId, 'billing', 'create');
  const status = await canCreateNextBillingCycle(trx, tenant, clientId);
  if (!status.canCreate) {
    throw new Error('Cannot create next billing cycle at this time');
  }
  try {
    return await trx.transaction(async (savepoint) => {
      const result = await createNextBillingCycle(savepoint, tenant, clientId, effectiveDate);
      if (!result.success) throw new BillingCycleCreationRefused(result);
      return result;
    });
  } catch (error) {
    if (error instanceof BillingCycleCreationRefused) return error.result;
    throw error;
  }
}
