'use server';

import { withTransaction, createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import type { IUserWithRoles, IVendorBill, VendorBillStatus } from '@alga-psa/types';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  createVendorBillCore,
  createVendorBillFromPoCore,
  queryOpenVendorBillsAging,
  queryVendorBill,
  queryVendorBills,
  setVendorBillStatusCore,
  VendorBillError,
  type CreateVendorBillInput,
} from '../lib/vendorBills';

export type { VendorBillAgingRow, VendorBillLineView, VendorBillView } from '../lib/vendorBills';

async function requireBillPerm(user: IUserWithRoles, action: 'create' | 'read' | 'update'): Promise<void> {
  if (!(await hasPermission(user, 'vendor_bill', action))) {
    throw new Error(`Permission denied: vendor_bill ${action} required`);
  }
}

type VendorBillActionError = ActionMessageError | ActionPermissionError;

function vendorBillRecordInvalid(): VendorBillActionError {
  return actionError('One of the selected vendor bill records is no longer valid. Please refresh and try again.', 'features/inventory:errors.vendorBills.recordInvalid');
}

function vendorBillActionErrorFrom(error: unknown): VendorBillActionError | null {
  if (error instanceof Error && (
    error.message.startsWith('Permission denied') || error.message === 'user is not logged in'
  )) {
    return permissionError(error.message);
  }

  if (error instanceof VendorBillError) {
    switch (error.code) {
      case 'billNotFound':
        return actionError('Vendor bill not found. It may have been updated or deleted. Please refresh and try again.', 'features/inventory:errors.vendorBills.notFound');
      case 'vendorRequired':
        return actionError('Select a vendor before creating the bill.', 'features/inventory:errors.vendorBills.vendorRequired');
      case 'numberRequired':
        return actionError("Enter the vendor's bill number.", 'features/inventory:errors.vendorBills.numberRequired');
      case 'vendorNotFound':
        return actionError('Vendor not found. It may have been deleted. Please choose another vendor.', 'features/inventory:errors.shared.vendorNotFoundChooseAnother');
      case 'invalidQuantity':
        return actionError('Line quantity must be a positive whole number.', 'features/inventory:errors.vendorBills.lineQuantityPositive');
      case 'invalidCost':
        return actionError("Line unit cost can't be negative.", 'features/inventory:errors.vendorBills.lineUnitCostNonNegative');
      case 'poNotFound':
        return actionError('Purchase order not found. It may have been updated or deleted. Please refresh and try again.', 'features/inventory:errors.shared.purchaseOrderNotFound');
      case 'nothingReceived':
        return actionError('Receive stock on this purchase order before creating a vendor bill from it.', 'features/inventory:errors.vendorBills.receiveStockFirst');
      case 'duplicateNumber':
        return actionError(error.message, 'features/inventory:errors.vendorBills.duplicateNumber');
      case 'poVendorMismatch':
      case 'serviceNotFound':
        return vendorBillRecordInvalid();
      default:
        return actionError(error.message);
    }
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '23505') {
    return actionError('A bill with this number already exists for the selected vendor.', 'features/inventory:errors.vendorBills.duplicateNumber');
  }
  if (dbError?.code === '23503') return vendorBillRecordInvalid();

  return null;
}

async function withVendorBillActionErrors<T>(work: () => Promise<T>): Promise<T | VendorBillActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = vendorBillActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

export const listVendorBills = withAuth(
  async (user, { tenant }, filter?: { vendor_id?: string; status?: VendorBillStatus }) =>
    withVendorBillActionErrors(async () => {
      await requireBillPerm(user, 'read');
      const { knex } = await createTenantKnex();
      const result = await withTransaction(knex, (trx) => queryVendorBills(trx, tenant, filter));
      return result.data;
    }),
);

export const getVendorBill = withAuth(
  async (user, { tenant }, billId: string) => withVendorBillActionErrors(async () => {
    await requireBillPerm(user, 'read');
    const { knex } = await createTenantKnex();
    return withTransaction(knex, (trx) => queryVendorBill(trx, tenant, billId));
  }),
);

export const createVendorBill = withAuth(
  async (user, { tenant }, input: Omit<CreateVendorBillInput, 'currency_code'>) =>
    withVendorBillActionErrors(async () => {
      await requireBillPerm(user, 'create');
      const { knex } = await createTenantKnex();
      return withTransaction(knex, (trx) => createVendorBillCore(trx, tenant, user.user_id, input, {
        legacyCurrencyFallback: true,
      }));
    }),
);

export const createBillFromPo = withAuth(
  async (user, { tenant }, poId: string, billNumber: string) => withVendorBillActionErrors(async () => {
    await requireBillPerm(user, 'create');
    const { knex } = await createTenantKnex();
    return withTransaction(knex, (trx) => createVendorBillFromPoCore(trx, tenant, user.user_id, poId, {
      bill_number: billNumber,
    }));
  }),
);

export const setVendorBillStatus = withAuth(
  async (user, { tenant }, billId: string, status: VendorBillStatus): Promise<IVendorBill | VendorBillActionError> =>
    withVendorBillActionErrors(async () => {
      await requireBillPerm(user, 'update');
      const { knex } = await createTenantKnex();
      return withTransaction(knex, (trx) => setVendorBillStatusCore(trx, tenant, billId, status));
    }),
);

export const openVendorBillsAging = withAuth(
  async (user, { tenant }) => withVendorBillActionErrors(async () => {
    await requireBillPerm(user, 'read');
    const { knex } = await createTenantKnex();
    return withTransaction(knex, (trx) => queryOpenVendorBillsAging(trx, tenant));
  }),
);
