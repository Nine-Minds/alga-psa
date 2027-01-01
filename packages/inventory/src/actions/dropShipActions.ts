'use server';

import { buildInventorySalesOrderPayload, buildInventoryPurchaseOrderPayload, buildInventorySoFulfilledPayload } from '@alga-psa/shared/workflow/streams/domainEventBuilders/inventoryEventBuilders';
import { Knex } from 'knex';
import { withTransaction, createTenantKnex } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { SharedNumberingService } from '@alga-psa/shared/services/numberingService';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { createAndLinkDeliveredAsset, DeliveredAssetWarning, PendingAssetLink } from '../lib/assetLink';
import {
  IPurchaseOrder,
  IPurchaseOrderLine,
  ISalesOrder,
  ISalesOrderLine,
  IStockUnit,
  SalesOrderStatus,
  PurchaseOrderStatus,
} from '@alga-psa/types';
import { publishInventoryEvent, recordStockMovement, timestampPayload } from '../lib';
import { resolveTenantCurrency } from '../lib';
import { assertFulfillableSo, assertProcurableSo, assertReceivablePo } from '../lib/salesOrderState';

export type InventoryActionError = ActionMessageError | ActionPermissionError;

function dropShipActionErrorFrom(error: unknown): InventoryActionError | null {
  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }

    switch (error.message) {
      case 'vendor_id is required':
        return actionError('Select a vendor before creating the drop-ship purchase order.', 'features/inventory:errors.dropShip.vendorRequired');
      case 'Sales order line not found':
        return actionError('Sales order line not found. It may have been deleted. Please refresh and try again.', 'features/inventory:errors.dropShip.salesOrderLineNotFound');
      case 'Sales order line is not a drop-ship line':
        return actionError('This sales order line is not configured for drop-ship fulfillment.', 'features/inventory:errors.dropShip.lineNotDropShip');
      case 'Sales order not found':
        return actionError('Sales order not found. It may have been deleted. Please refresh and try again.', 'features/inventory:errors.dropShip.salesOrderNotFound');
      case 'Vendor not found':
        return actionError('Vendor not found. It may have been deleted. Please choose another vendor.', 'features/inventory:errors.shared.vendorNotFoundChooseAnother');
      case 'A po_line_id or so_line_id is required':
        return actionError('Select a drop-ship line before confirming the vendor shipment.', 'features/inventory:errors.dropShip.lineRequired');
      case 'Drop-ship purchase order line not found':
        return actionError('Create the drop-ship purchase order before confirming the vendor shipment.', 'features/inventory:errors.dropShip.purchaseOrderRequired');
      case 'Purchase order line is not linked to a sales order line':
        return actionError('This purchase order line is not linked to a sales order line.', 'features/inventory:errors.dropShip.poLineNotLinked');
      case 'Purchase order not found':
        return actionError('Purchase order not found. It may have been deleted. Please refresh and try again.', 'features/inventory:errors.dropShip.purchaseOrderNotFound');
      case 'Purchase order is not a drop-ship order':
        return actionError('This purchase order is not configured for drop-ship fulfillment.', 'features/inventory:errors.dropShip.purchaseOrderNotDropShip');
      case 'Serialized drop-ship requires at least one serial':
        return actionError('Enter at least one serial number for this serialized drop-ship shipment.', 'features/inventory:errors.dropShip.serialsRequired');
      case 'Each serial requires a serial_number':
        return actionError('Each serialized unit needs a serial number.', 'features/inventory:errors.shared.serialNumberRequired');
      case 'Sales order line is already fully fulfilled':
        return actionError('This sales order line is already fully fulfilled.', 'features/inventory:errors.shared.salesOrderLineAlreadyFulfilled');
      default:
        if (
          error.message.startsWith('Shipment of ') ||
          error.message.startsWith('Cannot fulfill a ') ||
          error.message.startsWith('Cannot receive against a ') ||
          error.message.startsWith('Cannot create purchase orders for a ') ||
          error.message.startsWith('Drop-ship purchase order ')
        ) {
          return actionError(error.message);
        }
    }
  }

  const dbError = error as { code?: string };
  if (dbError?.code === '23503') {
    return actionError('One of the selected drop-ship records no longer exists. Please refresh and try again.', 'features/inventory:errors.dropShip.recordInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('This drop-ship shipment conflicts with an existing record. Please refresh and try again.', 'features/inventory:errors.dropShip.conflict');
  }

  return null;
}

/**
 * Drop-ship: vendor ships straight to the client, the stock never touches one of
 * my shelves. See design §6.J.
 *
 *  - createDropShipForSoLine: turn a `fulfillment_type='drop_ship'` SO line into a
 *    purchase order flagged `is_drop_ship` with the client + address captured and a
 *    `source_so_line_id` link back to the SO line.
 *  - confirmDropShipShipment: a combined receipt+delivery. It records the unit as
 *    `delivered` (serialized → a unit row with location_id NULL, F139) and consumes
 *    it for COGS WITHOUT any from/to location — so `quantity_on_hand` is never
 *    incremented at any of my locations — then marks the SO line fulfilled.
 */

async function requireSoPerm(user: any, action: 'create' | 'read' | 'update' | 'delete'): Promise<void> {
  if (!(await hasPermission(user, 'sales_order', action))) {
    throw new Error(`Permission denied: sales_order ${action} required`);
  }
}

/** Cost basis for a line: product average cost, else catalog cost, else 0. */
async function resolveCost(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  fallbackCurrency: string,
): Promise<{ unitCost: number; costCurrency: string }> {
  const defaultCurrency = fallbackCurrency || await resolveTenantCurrency(trx, tenant);
  const pis = await trx('product_inventory_settings')
    .where({ tenant, service_id: serviceId })
    .select('average_cost', 'cost_currency')
    .first();
  const sc = await trx('service_catalog')
    .where({ tenant, service_id: serviceId })
    .select('cost', 'cost_currency')
    .first();
  return {
    unitCost: Number(pis?.average_cost ?? sc?.cost ?? 0),
    costCurrency: pis?.cost_currency ?? sc?.cost_currency ?? defaultCurrency,
  };
}

export interface CreateDropShipForSoLineInput {
  vendor_id: string;
  drop_ship_address?: Record<string, unknown> | null;
}

export interface DropShipPurchaseOrder extends IPurchaseOrder {
  lines: IPurchaseOrderLine[];
}

export type CreateDropShipForSoLineResult = DropShipPurchaseOrder | InventoryActionError;

/**
 * Create a drop-ship purchase order for a `drop_ship` sales-order line. The PO is
 * flagged `is_drop_ship`, carries the SO client + address, and its single line links
 * back via `source_so_line_id`.
 */
export const createDropShipForSoLine = withAuth(
  async (
    user,
    { tenant },
    soLineId: string,
    input: CreateDropShipForSoLineInput,
  ): Promise<CreateDropShipForSoLineResult> => {
    try {
      // Raising a vendor commitment is a purchase-order act; the sales_order grant alone
      // must not authorize it. (The sibling backorder path already requires this.)
      await requireSoPerm(user, 'update');
      if (!(await hasPermission(user, 'purchase_order', 'create'))) {
        throw new Error('Permission denied: purchase_order create required');
      }
      if (!input?.vendor_id) throw new Error('vendor_id is required');

      const { knex: db } = await createTenantKnex();
      const result = await withTransaction(db, async (trx: Knex.Transaction) => {
        const lineProbe = (await trx('sales_order_lines')
          .where({ tenant, so_line_id: soLineId })
          .select('so_id')
          .first()) as { so_id: string } | undefined;
        if (!lineProbe) throw new Error('Sales order line not found');

        // Canonical SO header → line lock order, so a concurrent create/confirm/cancel
        // serializes instead of racing the duplicate check below.
        const so = (await trx('sales_orders')
          .where({ tenant, so_id: lineProbe.so_id })
          .forUpdate()
          .first()) as ISalesOrder | undefined;
        if (!so) throw new Error('Sales order not found');
        const soLine = (await trx('sales_order_lines')
          .where({ tenant, so_line_id: soLineId })
          .forUpdate()
          .first()) as ISalesOrderLine | undefined;
        if (!soLine) throw new Error('Sales order line not found');
        if (soLine.fulfillment_type !== 'drop_ship') {
          throw new Error('Sales order line is not a drop-ship line');
        }
        assertProcurableSo(so.status);

        // One live vendor commitment per line. Without this a double-click or retry sends
        // two POs for the same goods, and `source_so_line_id` carries only a non-unique
        // index so nothing downstream would catch it.
        const existingPo = (await trx('purchase_order_lines as pol')
          .join('purchase_orders as po', function () {
            this.on('po.po_id', '=', 'pol.po_id').andOn('po.tenant', '=', 'pol.tenant');
          })
          .where({ 'pol.tenant': tenant, 'pol.source_so_line_id': soLineId })
          .whereNot('po.status', 'cancelled')
          .select('po.po_number')
          .first()) as { po_number: string } | undefined;
        if (existingPo) {
          throw new Error(`Drop-ship purchase order ${existingPo.po_number} already exists for this line`);
        }

        const vendor = await trx('vendors').where({ tenant, vendor_id: input.vendor_id }).first();
        if (!vendor) throw new Error('Vendor not found');

        const currencyCode = so.currency_code || await resolveTenantCurrency(trx, tenant);
        const poNumber = await SharedNumberingService.getNextNumber('PURCHASE_ORDER', { knex: trx, tenant });

        const [po] = await trx('purchase_orders')
          .insert({
            tenant,
            po_number: poNumber,
            vendor_id: input.vendor_id,
            status: 'open' as PurchaseOrderStatus,
            order_date: trx.fn.now(),
            is_drop_ship: true,
            drop_ship_client_id: so.client_id,
            drop_ship_address: input.drop_ship_address ?? null,
            currency_code: currencyCode,
            notes: `Drop-ship for sales order ${so.so_number}`,
            created_by: user.user_id,
          })
          .returning('*');

        const { unitCost, costCurrency } = await resolveCost(trx, tenant, soLine.service_id, currencyCode);

        const [line] = await trx('purchase_order_lines')
          .insert({
            tenant,
            po_id: (po as IPurchaseOrder).po_id,
            service_id: soLine.service_id,
            quantity_ordered: soLine.quantity_ordered,
            quantity_received: 0,
            unit_cost: unitCost,
            cost_currency: costCurrency,
            source_so_line_id: soLineId,
          })
          .returning('*');

        return { ...(po as IPurchaseOrder), lines: [line as IPurchaseOrderLine] };
      });

      await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_CREATED', buildInventoryPurchaseOrderPayload({ tenant, poId: result.po_id, userId: user.user_id }));

      return result;
    } catch (error) {
      const expectedError = dropShipActionErrorFrom(error);
      if (expectedError) {
        return expectedError;
      }
      throw error;
    }
  },
);

export interface DropShipSerialInput {
  serial_number: string;
  mac_address?: string | null;
  warranty_expires_at?: string | Date | null;
  warranty_term?: string | null;
  unit_cost?: number | null;
}

export interface ConfirmDropShipShipmentInput {
  serials?: DropShipSerialInput[];
}

/** Reference the drop-ship PO line by either id. */
export interface DropShipLineRef {
  po_line_id?: string;
  so_line_id?: string;
}

export interface ConfirmDropShipShipmentResult {
  po_line: IPurchaseOrderLine;
  so_line: ISalesOrderLine;
  sales_order_status: SalesOrderStatus;
  units: IStockUnit[];
  quantity_fulfilled: number;
  /** Non-fatal issues (e.g. post-commit asset creation failures — F029). */
  warnings: string[];
}

export type ConfirmDropShipShipmentActionResult = ConfirmDropShipShipmentResult | InventoryActionError;

/**
 * Combined receipt+delivery on vendor shipment confirmation. Never touches on-hand:
 * the consume movement carries no from/to location, so `stock_levels` are unchanged.
 */
export const confirmDropShipShipment = withAuth(
  async (
    user,
    { tenant },
    ref: DropShipLineRef,
    input?: ConfirmDropShipShipmentInput,
  ): Promise<ConfirmDropShipShipmentActionResult> => {
    try {
      await requireSoPerm(user, 'update');
      if (!ref?.po_line_id && !ref?.so_line_id) {
        throw new Error('A po_line_id or so_line_id is required');
      }

      const { knex: db } = await createTenantKnex();
      const core = await withTransaction(db, async (trx: Knex.Transaction) => {
      // Resolve the drop-ship PO line from whichever id was supplied (probe, no lock).
      let poLineProbe: IPurchaseOrderLine | undefined;
      if (ref.po_line_id) {
        poLineProbe = (await trx('purchase_order_lines')
          .where({ tenant, po_line_id: ref.po_line_id })
          .first()) as IPurchaseOrderLine | undefined;
      } else {
        poLineProbe = (await trx('purchase_order_lines')
          .where({ tenant, source_so_line_id: ref.so_line_id })
          .first()) as IPurchaseOrderLine | undefined;
      }
      if (!poLineProbe) throw new Error('Drop-ship purchase order line not found');
      if (!poLineProbe.source_so_line_id) {
        throw new Error('Purchase order line is not linked to a sales order line');
      }
      const soLineProbe = (await trx('sales_order_lines')
        .where({ tenant, so_line_id: poLineProbe.source_so_line_id })
        .select('so_id')
        .first()) as { so_id: string } | undefined;
      if (!soLineProbe) throw new Error('Sales order line not found');

      // Canonical lock order — SO header → PO header → lines — matching every other
      // SO/PO flow so a duplicate confirm or a racing receive serializes (F018/F020).
      const so = (await trx('sales_orders')
        .where({ tenant, so_id: soLineProbe.so_id })
        .forUpdate()
        .first()) as ISalesOrder | undefined;
      if (!so) throw new Error('Sales order not found');
      const po = (await trx('purchase_orders')
        .where({ tenant, po_id: poLineProbe.po_id })
        .forUpdate()
        .first()) as IPurchaseOrder | undefined;
      if (!po) throw new Error('Purchase order not found');
      if (!po.is_drop_ship) throw new Error('Purchase order is not a drop-ship order');
      const soLine = (await trx('sales_order_lines')
        .where({ tenant, so_line_id: poLineProbe.source_so_line_id })
        .forUpdate()
        .first()) as ISalesOrderLine | undefined;
      if (!soLine) throw new Error('Sales order line not found');
      const poLine = (await trx('purchase_order_lines')
        .where({ tenant, po_line_id: poLineProbe.po_line_id })
        .forUpdate()
        .first()) as IPurchaseOrderLine | undefined;
      if (!poLine) throw new Error('Drop-ship purchase order line not found');

      // Validated under the locks, not from the probe reads: a shipment recorded against
      // a cancelled order still creates delivered units and COGS, and leaves the header
      // cancelled — the stock left the vendor but the order says it never happened.
      assertFulfillableSo(so.status);
      assertReceivablePo(po.status);
      if (soLine.fulfillment_type !== 'drop_ship') {
        throw new Error('Sales order line is not a drop-ship line');
      }

      const settings = await trx('product_inventory_settings')
        .where({ tenant, service_id: soLine.service_id })
        .select('is_serialized', 'creates_asset_on_delivery')
        .first();
      const isSerialized = Boolean(settings?.is_serialized);
      const createsAsset = Boolean(settings?.creates_asset_on_delivery);

      const svc = await trx('service_catalog')
        .where({ tenant, service_id: soLine.service_id })
        .select('service_name', 'manufacturer')
        .first();

      const { unitCost: defaultUnitCost, costCurrency } = await resolveCost(
        trx,
        tenant,
        soLine.service_id,
        po.currency_code || await resolveTenantCurrency(trx, tenant),
      );

      const serials = input?.serials ?? [];
      const units: IStockUnit[] = [];
      const pendingAssets: PendingAssetLink[] = [];
      let quantity: number;

      if (isSerialized) {
        if (serials.length === 0) {
          throw new Error('Serialized drop-ship requires at least one serial');
        }
        quantity = serials.length;
        if (Number(soLine.quantity_fulfilled) + quantity > Number(soLine.quantity_ordered)) {
          throw new Error(
            `Shipment of ${quantity} would exceed the ordered quantity (${soLine.quantity_ordered}, already fulfilled ${soLine.quantity_fulfilled})`,
          );
        }

        for (const s of serials) {
          if (!s.serial_number?.trim()) throw new Error('Each serial requires a serial_number');
          const unitCost = s.unit_cost ?? defaultUnitCost;

          // F139: delivered straight to the client, location_id NULL — it was never
          // on one of my shelves.
          const [unit] = await trx('stock_units')
            .insert({
              tenant,
              service_id: soLine.service_id,
              serial_number: s.serial_number.trim(),
              mac_address: s.mac_address ?? null,
              status: 'delivered',
              location_id: null,
              client_id: so.client_id,
              warranty_expires_at: s.warranty_expires_at ?? null,
              warranty_term: s.warranty_term ?? null,
              unit_cost: unitCost,
              cost_currency: costCurrency,
              received_at: trx.fn.now(),
              delivered_at: trx.fn.now(),
              source_po_id: po.po_id,
            })
            .returning('*');
          const unitRow = unit as IStockUnit;

          // Consume for COGS — no from/to location, so on-hand is untouched.
          await recordStockMovement(trx, tenant, {
            movement_type: 'consume',
            service_id: soLine.service_id,
            quantity: 1,
            unit_id: unitRow.unit_id,
            unit_cost: unitCost,
            cost_currency: costCurrency,
            cogs_cost: unitCost,
            source_doc_type: 'sales_order',
            source_doc_id: so.so_id,
            performed_by: user.user_id,
            unitPatch: {},
          });

          // Managed asset for the delivered serial — created AFTER this transaction
          // commits (F029), so a rollback cannot orphan an asset row.
          if (createsAsset) {
            pendingAssets.push({
              unit: unitRow,
              serviceId: soLine.service_id,
              serviceName: svc?.service_name ?? '',
              clientId: so.client_id,
              manufacturer: (svc as { manufacturer?: string | null } | undefined)?.manufacturer ?? null,
            });
          }

          units.push(unitRow);
        }
      } else {
        // Non-serialized: fulfill the outstanding quantity on the line.
        quantity = Math.max(0, soLine.quantity_ordered - soLine.quantity_fulfilled);
        if (quantity <= 0) throw new Error('Sales order line is already fully fulfilled');

        // Consume for COGS — no unit, no from/to location, so on-hand is untouched.
        await recordStockMovement(trx, tenant, {
          movement_type: 'consume',
          service_id: soLine.service_id,
          quantity,
          unit_cost: defaultUnitCost,
          cost_currency: costCurrency,
          cogs_cost: defaultUnitCost * quantity,
          source_doc_type: 'sales_order',
          source_doc_id: so.so_id,
          performed_by: user.user_id,
        });
      }

      // Mark the PO line received and recompute PO status.
      const newReceived = Number(poLine.quantity_received) + quantity;
      const [updatedPoLine] = await trx('purchase_order_lines')
        .where({ tenant, po_line_id: poLine.po_line_id })
        .update({ quantity_received: newReceived, updated_at: trx.fn.now() })
        .returning('*');

      if (po.status !== 'cancelled') {
        const poLines = (await trx('purchase_order_lines')
          .where({ tenant, po_id: po.po_id })
          .select('quantity_ordered', 'quantity_received')) as Array<{ quantity_ordered: number; quantity_received: number }>;
        const allReceived = poLines.every((l) => Number(l.quantity_received) >= Number(l.quantity_ordered));
        const anyReceived = poLines.some((l) => Number(l.quantity_received) > 0);
        const poStatus: PurchaseOrderStatus = allReceived ? 'received' : anyReceived ? 'partially_received' : po.status;
        if (poStatus !== po.status) {
          await trx('purchase_orders')
            .where({ tenant, po_id: po.po_id })
            .update({ status: poStatus, updated_at: trx.fn.now() });
        }
      }

      // Mark the SO line fulfilled and recompute SO status.
      const newFulfilled = Number(soLine.quantity_fulfilled) + quantity;
      const [updatedSoLine] = await trx('sales_order_lines')
        .where({ tenant, so_line_id: soLine.so_line_id })
        .update({ quantity_fulfilled: newFulfilled, updated_at: trx.fn.now() })
        .returning('*');

      let soStatus: SalesOrderStatus = so.status;
      if (so.status === 'confirmed' || so.status === 'partially_fulfilled') {
        const soLines = (await trx('sales_order_lines')
          .where({ tenant, so_id: so.so_id })
          .select('quantity_ordered', 'quantity_fulfilled')) as Array<{ quantity_ordered: number; quantity_fulfilled: number }>;
        const allFulfilled = soLines.every((l) => Number(l.quantity_fulfilled) >= Number(l.quantity_ordered));
        soStatus = allFulfilled ? 'fulfilled' : 'partially_fulfilled';
        if (soStatus !== so.status) {
          await trx('sales_orders')
            .where({ tenant, so_id: so.so_id })
            .update({ status: soStatus, updated_at: trx.fn.now() });
        }
      }
      const fulfilledLineCount = await trx('sales_order_lines')
        .where({ tenant, so_id: so.so_id })
        .andWhere('quantity_fulfilled', '>', 0)
        .count<{ c: string }>('* as c')
        .first();

      return {
        po_line: updatedPoLine as IPurchaseOrderLine,
        so_line: updatedSoLine as ISalesOrderLine,
        sales_order_status: soStatus,
        units,
        quantity_fulfilled: quantity,
        pendingAssets,
        so_fulfilled_event: buildInventorySoFulfilledPayload({
          tenant,
          soId: so.so_id,
          soNumber: so.so_number,
          clientId: so.client_id ?? null,
          fulfilledLineCount: Number(fulfilledLineCount?.c ?? 0),
          dropShip: true,
        }),
      };
    });

    // F029: create + link managed assets only after the delivery is durable; a
    // failure here is a warning, never an unwind of the shipment.
    const warnings: string[] = [];
    for (const p of core.pendingAssets) {
      try {
        const assetId = await createAndLinkDeliveredAsset(db, tenant, p);
        if (assetId) {
          const delivered = core.units.find((u) => u.unit_id === p.unit.unit_id);
          if (delivered) delivered.asset_id = assetId;
        }
      } catch (e) {
        console.warn('[dropShipActions] Failed to create linked asset for delivered unit', {
          tenant,
          unitId: p.unit.unit_id,
          serialNumber: p.unit.serial_number,
          error: e,
        });
        warnings.push(
          e instanceof DeliveredAssetWarning ? e.message : `Asset creation failed for unit ${p.unit.serial_number ?? p.unit.unit_id}. The delivery succeeded; create and link the asset manually.`,
        );
      }
    }
    await publishInventoryEvent('INVENTORY_SO_FULFILLED', core.so_fulfilled_event);
    await publishInventoryEvent('INVENTORY_PURCHASE_ORDER_UPDATED', buildInventoryPurchaseOrderPayload({ tenant, poId: core.po_line.po_id, userId: user.user_id, changedFields: ['status', 'quantity_received'] }));
    await publishInventoryEvent('INVENTORY_SALES_ORDER_UPDATED', buildInventorySalesOrderPayload({ tenant, soId: core.so_line.so_id, userId: user.user_id, changedFields: ['status', 'quantity_fulfilled'] }));
    for (const unit of core.units) {
      await publishInventoryEvent('INVENTORY_STOCK_UNIT_CREATED', timestampPayload({
        tenant,
        unit_id: unit.unit_id,
        service_id: unit.service_id,
        user_id: user.user_id,
      }));
    }

      const { pendingAssets: _pending, so_fulfilled_event: _soFulfilledEvent, ...rest } = core;
      return { ...rest, warnings };
    } catch (error) {
      const expectedError = dropShipActionErrorFrom(error);
      if (expectedError) {
        return expectedError;
      }
      throw error;
    }
  },
);
