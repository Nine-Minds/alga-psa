import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelPurchaseOrder, deletePurchaseOrder, submitPurchaseOrder } from './purchaseOrderActions';
import { PurchaseOrderError } from '../lib/purchaseOrders';

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  publishInventoryEvent: vi.fn(),
  submitPurchaseOrderCore: vi.fn(),
  cancelPurchaseOrderCore: vi.fn(),
  deletePurchaseOrderCore: vi.fn(),
  commit: vi.fn(),
  trx: {},
  user: { user_id: 'staff' },
  tenant: 'msp',
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action(mocks.user, { tenant: mocks.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: async (_db: unknown, work: (trx: unknown) => Promise<unknown>) => {
    const result = await work(mocks.trx);
    mocks.commit();
    return result;
  },
}));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  actionError: (message: string, messageKey?: string) => ({ actionError: message, messageKey }),
  permissionError: (message: string) => ({ permissionError: message }),
}));
vi.mock('../lib', () => ({
  publishInventoryEvent: mocks.publishInventoryEvent,
  submitPurchaseOrderCore: mocks.submitPurchaseOrderCore,
  cancelPurchaseOrderCore: mocks.cancelPurchaseOrderCore,
  deletePurchaseOrderCore: mocks.deletePurchaseOrderCore,
}));

describe('purchase order server actions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.hasPermission.mockResolvedValue(true);
  });

  it('T007: preserves the submit permission and translated empty-order error', async () => {
    mocks.submitPurchaseOrderCore.mockRejectedValue(
      new PurchaseOrderError('conflict', 'Cannot submit a purchase order with no lines'),
    );

    expect(await submitPurchaseOrder('order')).toEqual({
      actionError: 'Add at least one line before submitting this purchase order.',
      messageKey: 'features/inventory:errors.purchaseOrders.lineRequired',
    });
    expect(mocks.hasPermission).toHaveBeenCalledWith(mocks.user, 'purchase_order', 'update');
    expect(mocks.submitPurchaseOrderCore).toHaveBeenCalledWith(mocks.trx, mocks.tenant, 'order');
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.publishInventoryEvent).not.toHaveBeenCalled();
  });

  it('returns the cancelled order and publishes the status change once after commit', async () => {
    const order = { po_id: 'order', status: 'cancelled' };
    mocks.cancelPurchaseOrderCore
      .mockResolvedValueOnce({ purchase_order: order, changed: true })
      .mockResolvedValueOnce({ purchase_order: order, changed: false });
    mocks.publishInventoryEvent.mockImplementation(() => {
      expect(mocks.commit).toHaveBeenCalledTimes(1);
    });

    expect(await cancelPurchaseOrder('order')).toEqual(order);
    expect(await cancelPurchaseOrder('order')).toEqual(order);
    expect(mocks.commit).toHaveBeenCalledTimes(2);
    expect(mocks.publishInventoryEvent).toHaveBeenCalledExactlyOnceWith(
      'INVENTORY_PURCHASE_ORDER_UPDATED',
      expect.objectContaining({ tenant: mocks.tenant, po_id: 'order', user_id: 'staff', changed_fields: ['status'] }),
    );
  });

  it('checks delete permission before invoking the core and preserves the delete return value', async () => {
    mocks.hasPermission.mockResolvedValueOnce(false);
    expect(await deletePurchaseOrder('order')).toEqual({
      permissionError: 'Permission denied: purchase_order delete required',
    });
    expect(mocks.deletePurchaseOrderCore).not.toHaveBeenCalled();

    expect(await deletePurchaseOrder('order')).toEqual({ deleted: true });
    expect(mocks.deletePurchaseOrderCore).toHaveBeenCalledExactlyOnceWith(mocks.trx, mocks.tenant, 'order');
  });
});
