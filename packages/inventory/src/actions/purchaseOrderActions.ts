'use server';

import { buildInventoryPurchaseOrderPayload } from '@alga-psa/shared/workflow/streams/domainEventBuilders/inventoryEventBuilders';
import { Knex } from 'knex';
import { withTransaction, createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  IPurchaseOrder,
  IPurchaseOrderLine,
  IStockUnit,
  PurchaseOrderStatus,
} from '@alga-psa/types';
import {
  addPoLineCore,
  cancelPurchaseOrderCore,
  createPurchaseOrderDraftCore,
  deletePurchaseOrderCore,
  publishInventoryEvent,
  queryPurchaseOrder,
  queryPurchaseOrders,
  receivePoLineCore,
  removePoLineCore,
  submitPurchaseOrderCore,
  updatePoLineCore,
  type AddPoLineInput,
  type UpdatePoLineInput,
  timestampPayload,
  type PurchaseOrderQueryRow,
} from '../lib';

async function requirePoPerm(user: any, action: 'create' | 'read' | 'update' | 'delete'): Promise<void> {
  if (!(await hasPermission(user, 'purchase_order', action))) {
    throw new Error(`Permission denied: purchase_order ${action} required`);
  }
}

type PurchaseOrderActionError = ActionMessageError | ActionPermissionError;

function purchaseOrderActionErrorFrom(error: unknown): PurchaseOrderActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }

    switch (error.message) {
      case 'Ship-to location not found':
      case 'Purchase order line service not found':
        return actionError('One of the selected purchase order records is no longer valid. Please refresh and try again.', 'features/inventory:errors.purchaseOrders.recordInvalid');
      case 'Purchase order not found':
        return actionError('Purchase order not found. It may have been updated or deleted. Please refresh and try again.', 'features/inventory:errors.shared.purchaseOrderNotFound');
      case 'Purchase order line not found':
        return actionError('Purchase order line not found. It may have been updated or deleted. Please refresh and try again.', 'features/inventory:errors.purchaseOrders.lineNotFound');
      case 'vendor_id is required':
        return actionError('Select a vendor before creating the purchase order.', 'features/inventory:errors.purchaseOrders.vendorRequired');
      case 'currency_code is required':
        return actionError('Select a currency before creating the purchase order.', 'features/inventory:errors.purchaseOrders.currencyRequired');
      case 'Vendor not found':
        return actionError('Vendor not found. It may have been deleted. Please choose another vendor.', 'features/inventory:errors.shared.vendorNotFoundChooseAnother');
      case 'quantity_ordered must be greater than 0':
        return actionError('Each line quantity must be greater than 0.', 'features/inventory:errors.shared.lineQuantityPositive');
      case 'Cannot submit a purchase order with no lines':
        return actionError('Add at least one line before submitting this purchase order.', 'features/inventory:errors.purchaseOrders.lineRequired');
      case 'Cannot cancel a fully received purchase order':
        return actionError('This purchase order is already fully received and cannot be cancelled.', 'features/inventory:errors.purchaseOrders.fullyReceivedCannotCancel');
      case 'Cannot cancel a purchase order that has already received stock':
        return actionError('This purchase order has already received stock and cannot be cancelled.', 'features/inventory:errors.purchaseOrders.receivedStockCannotCancel');
      case 'quantity must be greater than 0':
        return actionError('Quantity must be greater than 0.', 'features/inventory:errors.purchaseOrders.quantityPositive');
      case 'location_id is required':
        return actionError('Select a location before receiving stock.', 'features/inventory:errors.shared.locationRequiredForReceipt');
      case 'Cannot receive against a draft purchase order; submit it first':
        return actionError('Submit this purchase order before receiving stock against it.', 'features/inventory:errors.purchaseOrders.submitBeforeReceiving');
      case 'Cannot receive against a cancelled purchase order':
        return actionError('This purchase order is cancelled and cannot receive stock.', 'features/inventory:errors.purchaseOrders.cancelledCannotReceive');
      case 'Stock location not found':
        return actionError('Stock location not found. It may have been deleted. Please choose another location.', 'features/inventory:errors.purchaseOrders.stockLocationNotFound');
      case 'Inventory is not enabled for this product':
        return actionError('Inventory is not enabled for this product.', 'features/inventory:errors.shared.inventoryNotEnabledForProduct');
      case 'Inventory tracking is disabled for this product':
        return actionError('Inventory tracking is disabled for this product.', 'features/inventory:errors.purchaseOrders.trackingDisabled');
      case 'Each serialized unit requires a serial_number':
        return actionError('Each serialized unit needs a serial number.', 'features/inventory:errors.shared.serialNumberRequired');
      case 'Cannot remove a line that has already received stock':
        return actionError('This line has already received stock and cannot be removed.', 'features/inventory:errors.purchaseOrders.lineReceivedCannotRemove');
      case 'Cannot edit a cancelled purchase order':
        return actionError('This purchase order is cancelled and cannot be edited.', 'features/inventory:errors.purchaseOrders.cancelledCannotEdit');
      case 'Only draft purchase orders can be deleted':
        return actionError('Only draft purchase orders can be deleted. Cancel submitted orders instead.', 'features/inventory:errors.purchaseOrders.onlyDraftDeletable');
      default:
        if (
          error.message.startsWith('Line cost_currency') ||
          error.message.startsWith('Only draft purchase orders can be submitted') ||
          error.message.startsWith('Cannot add a line to a') ||
          error.message.startsWith('Cannot edit a line on a') ||
          error.message.startsWith('Receipt currency') ||
          error.message.startsWith('Serialized receipt requires exactly') ||
          error.message.startsWith('Duplicate serial_number in batch:') ||
          error.message.startsWith('Duplicate mac_address in batch:') ||
          error.message.startsWith('Serial number already exists:') ||
          error.message.startsWith('MAC address already exists:')
        ) {
          return actionError(error.message);
        }
    }
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '23503') {
    return actionError('One of the selected purchase order records is no longer valid. Please refresh and try again.', 'features/inventory:errors.purchaseOrders.recordInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A stock unit with the same serial number or MAC address already exists.', 'features/inventory:errors.shared.duplicateStockUnit');
  }

  return null;
}

async function withPurchaseOrderActionErrors<T>(work: () => Promise<T>): Promise<T | PurchaseOrderActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = purchaseOrderActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

export const getPurchaseOrder = withAuth(
  async (user, { tenant }, poId: string): Promise<IPurchaseOrder | null | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'read');
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, (trx: Knex.Transaction) => queryPurchaseOrder(trx, tenant, poId));
    });
  },
);

/**
 * A purchase order plus the per-PO line aggregates the list view needs — committed
 * amount (the defining number of a PO), receive progress, and line count — so the grid
 * can answer "how much money / how much still owed" without an N+1 drill-in per row.
 */
export type PurchaseOrderListRow = PurchaseOrderQueryRow;

export const listPurchaseOrders = withAuth(
  async (user, { tenant }, opts?: { status?: PurchaseOrderStatus; vendor_id?: string }): Promise<PurchaseOrderListRow[] | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'read');
      const { knex: db } = await createTenantKnex();
      return withTransaction(db, (trx: Knex.Transaction) => queryPurchaseOrders(trx, tenant, opts));
    });
  },
);

export const createPurchaseOrder = withAuth(
  async (
    user,
    { tenant },
    input: {
      vendor_id: string;
      currency_code: string;
      ship_to_location_id?: string | null;
      expected_date?: string | Date | null;
      order_date?: string | Date | null;
      is_drop_ship?: boolean;
      drop_ship_client_id?: string | null;
      drop_ship_address?: Record<string, unknown> | null;
      notes?: string | null;
      lines?: Array<{ service_id: string; quantity_ordered: number; unit_cost?: number | null; cost_currency?: string }>;
    },
  ): Promise<IPurchaseOrder | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'create');
      if (!input.vendor_id) throw new Error('vendor_id is required');
      const currency = (input.currency_code ?? '').trim();
      if (!currency) throw new Error('currency_code is required');

      const { knex: db } = await createTenantKnex();
      const core = await withTransaction(db, (trx: Knex.Transaction) =>
        createPurchaseOrderDraftCore(trx, tenant, user.user_id, { ...input, currency_code: currency }),
      );

      await publishInventoryEvent(
        'INVENTORY_PURCHASE_ORDER_CREATED',
        buildInventoryPurchaseOrderPayload({
          tenant: core.purchase_order_created_event.tenant,
          poId: core.purchase_order_created_event.po_id,
          userId: core.purchase_order_created_event.user_id,
        }),
      );

      return core.purchase_order;
    });
  },
);

export const addPoLine = withAuth(
  async (
    user,
    { tenant },
    poId: string,
    input: AddPoLineInput,
  ): Promise<IPurchaseOrderLine> => {
    await requirePoPerm(user, 'update');
    const { knex: db } = await createTenantKnex();
    const result = await withTransaction(db, (trx) => addPoLineCore(trx, tenant, poId, input));

    await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId: poId, userId: user.user_id, changedFields: ['lines'] }));

    return result;
  },
);

export const updatePoLine = withAuth(
  async (
    user,
    { tenant },
    poLineId: string,
    patch: UpdatePoLineInput,
  ): Promise<IPurchaseOrderLine> => {
    await requirePoPerm(user, 'update');
    const { knex: db } = await createTenantKnex();
    const result = await withTransaction(db, (trx) => updatePoLineCore(trx, tenant, poLineId, patch));

    await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId: result.po_id, userId: user.user_id, changedFields: Object.keys(patch) }));

    return result;
  },
);

export const removePoLine = withAuth(
  async (user, { tenant }, poLineId: string): Promise<{ removed: boolean }> => {
    await requirePoPerm(user, 'update');
    const { knex: db } = await createTenantKnex();
    const result = await withTransaction(db, (trx) => removePoLineCore(trx, tenant, poLineId));

    await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId: result.po_id, userId: user.user_id, changedFields: ['lines'] }));

    return { removed: result.removed };
  },
);

export const deletePurchaseOrder = withAuth(
  async (user, { tenant }, poId: string): Promise<{ deleted: boolean } | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'delete');
      const { knex: db } = await createTenantKnex();
      await withTransaction(db, (trx) => deletePurchaseOrderCore(trx, tenant, poId));
      await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_DELETED', buildInventoryPurchaseOrderPayload({ tenant, poId: poId, userId: user.user_id }));
      return { deleted: true };
    });
  },
);

export const submitPurchaseOrder = withAuth(
  async (user, { tenant }, poId: string): Promise<IPurchaseOrder | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'update');
      const { knex: db } = await createTenantKnex();
      const result = await withTransaction(db, (trx) => submitPurchaseOrderCore(trx, tenant, poId));

      await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId: poId, userId: user.user_id, changedFields: ['status'] }));

      return result;
    });
  },
);

export const cancelPurchaseOrder = withAuth(
  async (user, { tenant }, poId: string): Promise<IPurchaseOrder | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'update');
      const { knex: db } = await createTenantKnex();
      const result = await withTransaction(db, (trx) => cancelPurchaseOrderCore(trx, tenant, poId));

      if (result.changed) {
        await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId, userId: user.user_id, changedFields: ['status'] }));
      }

      return result.purchase_order;
    });
  },
);

export interface ReceivePoLineResult {
  po_line: IPurchaseOrderLine;
  po_status: PurchaseOrderStatus;
  units: IStockUnit[];
  /** True when cumulative quantity_received now exceeds quantity_ordered. */
  over_receipt: boolean;
}

/**
 * Receive stock against a PO line (design §6.A). Writes 'receipt' movement(s) through the
 * movement primitive, increments quantity_received, recomputes the moving-average cost for
 * non-serialized products, and recomputes PO status (open → partially_received → received).
 * Over-receipt is allowed but flagged with a warning.
 */
export const receivePoLine = withAuth(
  async (
    user,
    { tenant },
    poLineId: string,
    input: {
      location_id: string;
      quantity: number;
      serials?: Array<{
        serial_number: string;
        mac_address?: string | null;
        warranty_expires_at?: string | Date | null;
        warranty_term?: string | null;
      }>;
    },
  ): Promise<ReceivePoLineResult | PurchaseOrderActionError> => {
    return withPurchaseOrderActionErrors(async () => {
      await requirePoPerm(user, 'update');
      const { knex: db } = await createTenantKnex();
      const core = await withTransaction(db, (trx: Knex.Transaction) =>
        receivePoLineCore(trx, tenant, user.user_id, {
          ...input,
          po_line_id: poLineId,
        }),
      );

      await publishInventoryEvent('INVENTORY_PO_RECEIVED', core.po_received_event);
      await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId: core.po_line.po_id, userId: user.user_id, changedFields: ['status', 'quantity_received'] }));
      for (const unit of core.units) {
        await publishInventoryEvent('INVENTORY_STOCK_UNIT_CREATED', timestampPayload({
          tenant,
          unit_id: unit.unit_id,
          service_id: unit.service_id,
          user_id: user.user_id,
        }));
      }

      const { po_received_event: _pending, ...result } = core;
      return result;
    });
  },
);
