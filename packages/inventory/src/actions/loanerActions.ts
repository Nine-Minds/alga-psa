'use server';

import { Knex } from 'knex';
import { withTransaction, createTenantKnex, tenantDb } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { resolveReportClientScope } from '@alga-psa/reporting/lib/reports/clientScope';
import {
  AssetCheckoutError,
  checkIn,
  checkOut,
  findOpenLoanerCheckoutForUnit,
  updateCheckoutExpectedCheckin,
} from '@alga-psa/shared/models/assetCheckoutModel';
import type { CheckoutHolderKind, IContact, IStockMovement, IStockUnit } from '@alga-psa/types';
import {
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  ensureStockLevel,
  assertLocationWritable,
  publishInventoryEvent,
  timestampPayload,
} from '../lib';
import { joinOpenLoanerCheckout } from '../lib/loanerCheckoutJoin';
import { loanerActionErrorFrom, normalizeDueDate } from './loanerRestockErrors';

async function requireInvPerm(user: any, action: 'create' | 'read' | 'update' | 'delete'): Promise<void> {
  if (!(await hasPermission(user, 'inventory', action))) {
    throw new Error(`Permission denied: inventory ${action} required`);
  }
}

export type LoanerActionError = ActionMessageError | ActionPermissionError;

async function withLoanerActionErrors<T>(work: () => Promise<T>): Promise<T | LoanerActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = loanerActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

async function publishStockUnitUpdated(
  tenant: string,
  unitId: string,
  serviceId: string | null | undefined,
  userId: string,
  changedFields: string[],
): Promise<void> {
  await publishInventoryEvent('INVENTORY_STOCK_UNIT_UPDATED', timestampPayload({
    tenant,
    unit_id: unitId,
    service_id: serviceId ?? undefined,
    user_id: userId,
    changed_fields: changedFields,
  }));
}

/**
 * Loaner dispatch (FR-C C5 / F030). Routes a serialized stock unit through the single
 * checkout engine so every loaner lives in the `checkouts` ledger (to a client or an
 * optional contact of that client) while keeping `stock_units.status = 'on_loan'`,
 * `stock_units.loan_due_at`, and `loan_out` `stock_movements` mirrored in one transaction.
 */
export const loanOut = withAuth(
  async (
    user,
    { tenant },
    unitId: string,
    input: { client_id: string; contact_name_id?: string | null; loan_due_at?: string | Date | null },
  ): Promise<IStockMovement | LoanerActionError> => {
    return withLoanerActionErrors(async () => {
      await requireInvPerm(user, 'update');
      const clientId = typeof input?.client_id === 'string' ? input.client_id.trim() : '';
      if (!clientId) throw new Error('client_id is required to loan out a unit');
      const contactId = typeof input?.contact_name_id === 'string' ? input.contact_name_id.trim() : '';
      const loanDueAt = normalizeDueDate(input.loan_due_at);
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const clientScope = await resolveReportClientScope(trx, { tenant, user });
        if (clientScope.narrowed && !(await clientScope.permitsClient(trx, tenant, clientId))) {
          throw new Error('Permission denied: client access required');
        }

        const unit = (await tenantDb(trx, tenant)
          .table('stock_units')
          .where({ unit_id: unitId })
          .first()) as IStockUnit | undefined;
        if (!unit) throw new Error('Stock unit not found');
        if (unit.status !== 'in_stock') {
          throw new Error(`Unit must be in_stock to loan out (current status: ${unit.status})`);
        }
        // A tech can't loan stock out of another tech's van (F036).
        await assertLocationWritable(trx, tenant, (user as any)?.user_id, unit.location_id);

        const item = unit.asset_id
          ? { kind: 'asset' as const, id: unit.asset_id }
          : { kind: 'product' as const, id: unit.service_id };
        const holder = contactId
          ? { kind: 'contact' as const, id: contactId }
          : { kind: 'client' as const, id: clientId };

        const result = await checkOut(trx, tenant, item, holder, {
          actorUserId: user.user_id,
          source: 'manual',
          expectedCheckinAt: loanDueAt,
          stockUnitId: unitId,
          borrowerClientId: clientId,
        });
        if (!result.stockMovement) {
          throw new Error('Loaner checkout did not record a stock movement');
        }
        return result.stockMovement;
      });
    });
  },
);

/**
 * Loaner return (FR-C C5 / F030). Resolves the unit's open checkout in the ledger and
 * checks it in through the checkout engine, returning the unit to `in_stock` at the
 * chosen location and writing the linked `loan_in` movement in one transaction.
 */
export const loanReturn = withAuth(
  async (user, { tenant }, unitId: string, input: { location_id: string }): Promise<IStockMovement | LoanerActionError> => {
    return withLoanerActionErrors(async () => {
      await requireInvPerm(user, 'update');
      const locationId = typeof input?.location_id === 'string' ? input.location_id.trim() : '';
      if (!locationId) throw new Error('location_id is required to return a loaner');
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const unit = (await tenantDb(trx, tenant)
          .table('stock_units')
          .where({ unit_id: unitId })
          .first()) as IStockUnit | undefined;
        if (!unit) throw new Error('Stock unit not found');
        if (unit.status !== 'on_loan') {
          throw new Error(`Unit must be on_loan to return (current status: ${unit.status})`);
        }

        const clientScope = await resolveReportClientScope(trx, { tenant, user });
        if (clientScope.narrowed && unit.client_id && !(await clientScope.permitsClient(trx, tenant, unit.client_id))) {
          throw new Error('Permission denied: client access required');
        }

        // Returning into a location writes there — same van scoping applies (F036).
        await assertLocationWritable(trx, tenant, (user as any)?.user_id, locationId);

        const openCheckout = await findOpenLoanerCheckoutForUnit(trx, tenant, unit);
        if (!openCheckout) {
          throw new AssetCheckoutError('checkout_not_found', `No open loan checkout found for unit "${unitId}"`);
        }

        await ensureStockLevel(trx, tenant, unit.service_id, locationId);
        const result = await checkIn(trx, tenant, openCheckout.checkout_id, {
          actorUserId: user.user_id,
          stockUnitId: unitId,
          stockLocationId: locationId,
        });
        if (!result.stockMovement) {
          throw new Error('Loaner return did not record a stock movement');
        }
        return result.stockMovement;
      });
    });
  },
);

/**
 * Extend (or change) an out-on-loan unit's due date (FR-C C5 / F030). Updates
 * `checkouts.expected_checkin_at` through the engine and mirrors `stock_units.loan_due_at`
 * in the same transaction, writing NO stock movement.
 */
export const updateLoanDueDate = withAuth(
  async (
    user,
    { tenant },
    unitId: string,
    input: { loan_due_at: string | Date | null },
  ): Promise<IStockUnit | LoanerActionError> => {
    return withLoanerActionErrors(async () => {
      await requireInvPerm(user, 'update');
      const loanDueAt = normalizeDueDate(input?.loan_due_at);
      const { knex: db } = await createTenantKnex();
      const updated = await withTransaction(db, async (trx: Knex.Transaction) => {
        const unit = (await tenantDb(trx, tenant)
          .table('stock_units')
          .where({ unit_id: unitId })
          .first()) as IStockUnit | undefined;
        if (!unit) throw new Error('Stock unit not found');
        if (unit.status !== 'on_loan') {
          throw new Error(`Unit must be on_loan to change its due date (current status: ${unit.status})`);
        }

        const clientScope = await resolveReportClientScope(trx, { tenant, user });
        if (clientScope.narrowed && unit.client_id && !(await clientScope.permitsClient(trx, tenant, unit.client_id))) {
          throw new Error('Permission denied: client access required');
        }

        const openCheckout = await findOpenLoanerCheckoutForUnit(trx, tenant, unit);
        if (!openCheckout) {
          throw new AssetCheckoutError('checkout_not_found', `No open loan checkout found for unit "${unitId}"`);
        }

        // No assertLocationWritable — an on-loan unit has no location to scope against.
        await updateCheckoutExpectedCheckin(trx, tenant, openCheckout.checkout_id, loanDueAt, {
          actorUserId: user.user_id,
          stockUnitId: unitId,
        });

        const row = (await tenantDb(trx, tenant)
          .table('stock_units')
          .where({ unit_id: unitId })
          .first()) as IStockUnit;
        return row;
      });
      await publishStockUnitUpdated(tenant, updated.unit_id, updated.service_id, user.user_id, ['loan_due_at']);
      return updated;
    });
  },
);

export interface LoanerOutRow {
  unit_id: string;
  checkout_id: string;
  service_id: string;
  service_name: string | null;
  sku: string | null;
  serial_number: string;
  mac_address: string | null;
  holder_kind: CheckoutHolderKind;
  holder_id: string;
  client_id: string | null;
  client_name: string | null;
  contact_name_id: string | null;
  contact_name: string | null;
  loaned_at: string | Date | null;
  loan_due_at: string | Date | null;
}

/**
 * Loaners-out report (FR-C C5 / F030): reads open loaner checkouts from the `checkouts`
 * ledger joined to `stock_units` (`status = 'on_loan'`), resolving borrower client and
 * optional contact holder, with `checked_out_at` and `expected_checkin_at` authoritative.
 */
export const loanersOutReport = withAuth(async (user, { tenant }): Promise<LoanerOutRow[] | LoanerActionError> => {
  return withLoanerActionErrors(async () => {
    await requireInvPerm(user, 'read');
    const { knex: db } = await createTenantKnex();
    return withTransaction(db, async (trx: Knex.Transaction) => {
      const clientScope = await resolveReportClientScope(trx, { tenant, user, dataResources: { clients: ['client'] } });
      const query = joinOpenLoanerCheckout(
        trx('stock_units as su')
          .where({ 'su.tenant': tenant, 'su.status': 'on_loan' }),
      )
        .leftJoin('service_catalog as sc', function () {
          this.on('su.service_id', '=', 'sc.service_id').andOn('su.tenant', '=', 'sc.tenant');
        })
        .leftJoin('contacts as ct', function () {
          this.on('ck.holder_id', '=', 'ct.contact_name_id')
            .andOn('ck.tenant', '=', 'ct.tenant')
            .andOnVal('ck.holder_kind', '=', 'contact');
        })
        .leftJoin('clients as cl', function () {
          this.on(
            'cl.client_id',
            '=',
            trx.raw("COALESCE(ct.client_id, CASE WHEN ck.holder_kind = 'client' THEN ck.holder_id END, su.client_id)"),
          ).andOn('cl.tenant', '=', 'su.tenant');
        });

      if (clientScope.narrowed) {
        clientScope.narrowAnchors(query, [{ table: 'clients', alias: 'cl' }]);
      }

      return query
        .select(
          'su.unit_id',
          'ck.checkout_id',
          'su.service_id',
          'sc.service_name',
          'sc.sku',
          'su.serial_number',
          'su.mac_address',
          'ck.holder_kind',
          'ck.holder_id',
          trx.raw(
            "COALESCE(ct.client_id, CASE WHEN ck.holder_kind = 'client' THEN ck.holder_id END, su.client_id) as client_id",
          ),
          'cl.client_name',
          trx.raw("CASE WHEN ck.holder_kind = 'contact' THEN ck.holder_id ELSE NULL END as contact_name_id"),
          'ct.full_name as contact_name',
          'ck.checked_out_at as loaned_at',
          'ck.expected_checkin_at as loan_due_at',
        )
        .orderByRaw('ck.expected_checkin_at ASC NULLS LAST') as unknown as Promise<LoanerOutRow[]>;
    });
  });
});

/**
 * Authorized lookup of active, non-shared-mailbox contacts for a client, scoped by
 * `inventory:read` + client read scope so inventory staff can pick an optional contact
 * in the Loan Out dialog without requiring `asset:read`.
 */
export const listLoanerClientContacts = withAuth(
  async (user, { tenant }, clientId: string): Promise<IContact[] | LoanerActionError> => {
    return withLoanerActionErrors(async () => {
      await requireInvPerm(user, 'read');
      const trimmedClientId = typeof clientId === 'string' ? clientId.trim() : '';
      if (!trimmedClientId) return [];

      const { knex: db } = await createTenantKnex();
      return withTransaction(db, async (trx: Knex.Transaction) => {
        const clientScope = await resolveReportClientScope(trx, { tenant, user });
        if (clientScope.narrowed && !(await clientScope.permitsClient(trx, tenant, trimmedClientId))) {
          throw new Error('Permission denied: client access required');
        }

        const rows = await tenantDb(trx, tenant)
          .table('contacts')
          .where({ client_id: trimmedClientId })
          .andWhere((qb) => {
            qb.whereNull('is_inactive').orWhere('is_inactive', false);
          })
          .andWhere((qb) => {
            qb.whereNull('contact_kind').orWhereNot('contact_kind', 'shared_mailbox');
          })
          .orderBy('full_name', 'asc')
          .select('*');

        return rows as IContact[];
      });
    });
  },
);
