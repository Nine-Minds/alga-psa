'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { algapayAdjustmentTables, createTenantKnex, tenantDb } from '@alga-psa/db';
import { z } from 'zod';
import { AccountingAdapterRegistry } from '@alga-psa/billing/adapters/accounting/registry';
import { ALGAPAY_ACCOUNTING_OPERATIONS, type AccountingSyncOperation } from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import {
  hasAlgaPayAdjustmentScope, isAlgaPayAdjustmentAdmissionEnabled, readCurrentAlgaPayAdjustmentStaff,
} from '@alga-psa/billing/services/algapay/adjustmentAuthorization';
import { closeAdjustmentReconciliation } from './adjustmentReconciliation';
import { readAdjustmentAccountingConnections } from './algapayAccounting';

const inputSchema = z.object({
  operationId: z.string().uuid(),
  revision: z.string().uuid(),
  reason: z.string().trim().min(10).max(1000),
  reference: z.string().trim().min(1).max(255),
}).strict();

export const manuallyReconcileAlgaPayAccountingAction = withAuth(async (user, { tenant }, input: z.input<typeof inputSchema>) => {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { status: 'rejected' } as const;
  try {
    const { knex, tenant: connectionTenant } = await createTenantKnex();
    if (connectionTenant !== tenant || !await isAlgaPayAdjustmentAdmissionEnabled(user, tenant)) {
      return { status: 'rejected' } as const;
    }
    const operation = await tenantDb(knex, tenant).table<AccountingSyncOperation>('accounting_sync_operations')
      .where({ op_id: parsed.data.operationId }).whereIn('operation', [...ALGAPAY_ACCOUNTING_OPERATIONS]).first();
    if (!operation?.target_realm || !operation.algapay_effect_id) return { status: 'rejected' } as const;
    const { target_realm, adapter_type, algapay_effect_id } = operation;
    const authorize = async (conn: typeof knex) => {
      const staff = await readCurrentAlgaPayAdjustmentStaff(conn, user, tenant);
      if (!staff || !await hasPermission(staff, 'accounting_integrations', 'remote_mutate', conn)) return false;
      const ledger = algapayAdjustmentTables(conn, tenant);
      const effect = await ledger.effects().findOne({ effect_id: algapay_effect_id });
      if (!effect) return false;
      const adjustment = await ledger.adjustments().findOne({ adjustment_id: effect.adjustment_id });
      return Boolean(adjustment && await hasAlgaPayAdjustmentScope(conn, staff, tenant, adjustment));
    };
    if (!await authorize(knex)) return { status: 'rejected' } as const;
    const adapter = (await AccountingAdapterRegistry.createDefault()).get(adapter_type);
    const provider = await adapter?.adjustmentAccounting?.(tenant, target_realm);
    if (!provider) return { status: 'rejected' } as const;
    const closed = await closeAdjustmentReconciliation({
      scope: { knex, tenantId: tenant, adapterType: adapter_type, targetRealm: target_realm },
      provider, reader: readAdjustmentAccountingConnections, operation, operator: user.user_id,
      ...parsed.data, authorize, admission: () => isAlgaPayAdjustmentAdmissionEnabled(user, tenant),
    });
    return { status: closed ? 'manually_reconciled' : 'rejected' } as const;
  } catch {
    return { status: 'rejected' } as const;
  }
});
