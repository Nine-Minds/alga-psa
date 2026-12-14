import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type {
  IStockLevel,
  IStockMovement,
  IStockUnit,
  StockMovementSourceDocType,
  StockMovementType,
} from '@alga-psa/types';

/**
 * Shared stock-level cache, row-locking, and movement ledger primitives.
 *
 * Lives in `@alga-psa/shared` so both `@alga-psa/inventory` and the checkout
 * engine (`shared/models/assetCheckoutModel.ts`) use the exact same `stock_levels`
 * `FOR UPDATE` locking protocol, `stock_movements` append path, and on-hand delta
 * semantics without creating a circular dependency.
 */

export interface RecordMovementInput {
  movement_type: StockMovementType;
  service_id: string;
  quantity: number;
  unit_id?: string | null;
  from_location_id?: string | null;
  to_location_id?: string | null;
  unit_cost?: number | null;
  cost_currency?: string | null;
  cogs_cost?: number | null;
  reason?: string | null;
  source_doc_type?: StockMovementSourceDocType | null;
  source_doc_id?: string | null;
  performed_by?: string | null;
  /** Columns to set on the serialized unit (status, location_id, client_id, etc.) in the same txn. */
  unitPatch?: Partial<IStockUnit>;
}

// Movement types that ADD to the destination location's on-hand (non-serialized).
const TO_PLUS: ReadonlySet<StockMovementType> = new Set([
  'receipt',
  'transfer_in',
  'return_restock',
  'rma_in',
  'loan_in',
  'issue_in',
]);

// Movement types that REMOVE from the source location's on-hand (non-serialized).
const FROM_MINUS: ReadonlySet<StockMovementType> = new Set([
  'consume',
  'transfer_out',
  'loan_out',
  'issue_out',
  'retire',
]);

// 'return_defective' and 'rma_out' intentionally do not touch sellable on-hand:
// the unit is not sellable while returned/in-RMA.

function scopedTable(conn: Knex | Knex.Transaction, tenant: string, name: string): Knex.QueryBuilder<any, any> {
  return tenantDb(conn, tenant).table(name) as Knex.QueryBuilder<any, any>;
}

export function availableQuantity(
  level: Pick<IStockLevel, 'quantity_on_hand' | 'reserved_quantity' | 'held_quantity'>,
): number {
  return (level.quantity_on_hand ?? 0) - (level.reserved_quantity ?? 0) - (level.held_quantity ?? 0);
}

/** Ensure a (tenant, service_id, location_id) balance row exists. No-op if present. */
export async function ensureStockLevel(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  locationId: string,
): Promise<void> {
  await scopedTable(trx, tenant, 'stock_levels')
    .insert({
      tenant,
      service_id: serviceId,
      location_id: locationId,
      quantity_on_hand: 0,
      reserved_quantity: 0,
      held_quantity: 0,
    })
    .onConflict(['tenant', 'service_id', 'location_id'])
    .ignore();
}

/**
 * Ensures the `(tenant, service_id, location_id)` stock-level row exists and acquires
 * a `FOR UPDATE` row lock on it for the duration of the caller's transaction.
 */
export async function lockStockLevel(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  locationId: string,
): Promise<IStockLevel> {
  await ensureStockLevel(trx, tenant, serviceId, locationId);
  const row = await scopedTable(trx, tenant, 'stock_levels')
    .where({ service_id: serviceId, location_id: locationId })
    .forUpdate()
    .first();
  return {
    tenant,
    service_id: serviceId,
    location_id: locationId,
    quantity_on_hand: Number(row?.quantity_on_hand ?? 0),
    reserved_quantity: Number(row?.reserved_quantity ?? 0),
    held_quantity: Number(row?.held_quantity ?? 0),
    reorder_point: row?.reorder_point ?? null,
    updated_at: row?.updated_at,
  };
}

/** Apply a signed delta to a location's on-hand (non-serialized cache maintenance). */
export async function applyOnHandDelta(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  locationId: string,
  delta: number,
): Promise<void> {
  await ensureStockLevel(trx, tenant, serviceId, locationId);
  await scopedTable(trx, tenant, 'stock_levels')
    .where({ service_id: serviceId, location_id: locationId })
    .update({
      quantity_on_hand: trx.raw('quantity_on_hand + ?', [delta]),
      updated_at: trx.fn.now(),
    });
}

/**
 * Recompute a serialized product's on-hand at a location as the count of
 * in_stock units there. Authoritative for serialized products regardless of
 * which transition occurred.
 */
export async function recomputeSerializedOnHand(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  locationId: string,
): Promise<void> {
  const row = await scopedTable(trx, tenant, 'stock_units')
    .where({ service_id: serviceId, location_id: locationId, status: 'in_stock' })
    .count<{ c: string }>('* as c')
    .first();
  const count = Number(row?.c ?? 0);
  await ensureStockLevel(trx, tenant, serviceId, locationId);
  await scopedTable(trx, tenant, 'stock_levels')
    .where({ service_id: serviceId, location_id: locationId })
    .update({ quantity_on_hand: count, updated_at: trx.fn.now() });
}

/** Adjust a location's reserved (soft) or held (hard) allocation counter by a signed delta. */
export async function applyAllocationDelta(
  trx: Knex.Transaction,
  tenant: string,
  serviceId: string,
  locationId: string,
  column: 'reserved_quantity' | 'held_quantity',
  delta: number,
): Promise<void> {
  await ensureStockLevel(trx, tenant, serviceId, locationId);
  await scopedTable(trx, tenant, 'stock_levels')
    .where({ service_id: serviceId, location_id: locationId })
    .update({
      [column]: trx.raw(`GREATEST(0, ${column} + ?)`, [delta]),
      updated_at: trx.fn.now(),
    });
}

/**
 * The movement primitive — the single chokepoint every inventory flow writes through.
 *
 * It (1) appends an immutable stock_movements row, (2) optionally patches the unit,
 * and (3) keeps the stock_levels on-hand cache consistent, all inside the caller's
 * transaction. For serialized units the on-hand cache is RECOMPUTED from in_stock unit
 * counts (authoritative); for non-serialized products a signed delta is applied per
 * movement type.
 */
export async function recordStockMovement(
  trx: Knex.Transaction,
  tenant: string,
  input: RecordMovementInput,
): Promise<IStockMovement> {
  const [movement] = await scopedTable(trx, tenant, 'stock_movements')
    .insert({
      tenant,
      movement_type: input.movement_type,
      service_id: input.service_id,
      unit_id: input.unit_id ?? null,
      from_location_id: input.from_location_id ?? null,
      to_location_id: input.to_location_id ?? null,
      quantity: input.quantity,
      unit_cost: input.unit_cost ?? null,
      cost_currency: input.cost_currency ?? null,
      cogs_cost: input.cogs_cost ?? null,
      reason: input.reason ?? null,
      source_doc_type: input.source_doc_type ?? null,
      source_doc_id: input.source_doc_id ?? null,
      performed_by: input.performed_by ?? null,
    })
    .returning('*');

  // Apply unit patch (status + location/client/asset/etc.) before recomputing serialized counts.
  if (input.unit_id && input.unitPatch && Object.keys(input.unitPatch).length > 0) {
    await scopedTable(trx, tenant, 'stock_units')
      .where({ unit_id: input.unit_id })
      .update({ ...input.unitPatch, updated_at: trx.fn.now() });
  }

  if (input.unit_id) {
    // Serialized: recompute on-hand at each touched location from in_stock counts.
    const locations = new Set<string>();
    if (input.from_location_id) locations.add(input.from_location_id);
    if (input.to_location_id) locations.add(input.to_location_id);
    for (const loc of locations) {
      await recomputeSerializedOnHand(trx, tenant, input.service_id, loc);
    }
  } else {
    // Non-serialized: apply signed deltas per movement type.
    const type = input.movement_type;
    if (TO_PLUS.has(type) && input.to_location_id) {
      await applyOnHandDelta(trx, tenant, input.service_id, input.to_location_id, input.quantity);
    } else if (FROM_MINUS.has(type) && input.from_location_id) {
      await applyOnHandDelta(trx, tenant, input.service_id, input.from_location_id, -input.quantity);
    } else if (type === 'adjust') {
      if (input.to_location_id) {
        await applyOnHandDelta(trx, tenant, input.service_id, input.to_location_id, input.quantity);
      }
      if (input.from_location_id) {
        await applyOnHandDelta(trx, tenant, input.service_id, input.from_location_id, -input.quantity);
      }
    }
  }

  return movement as IStockMovement;
}

/** Signed on-hand delta a movement type implies for a given direction (used by reconcile). */
export function onHandDeltaFor(type: StockMovementType): { to: number; from: number } {
  if (TO_PLUS.has(type)) return { to: 1, from: 0 };
  if (FROM_MINUS.has(type)) return { to: 0, from: -1 };
  if (type === 'adjust') return { to: 1, from: -1 };
  return { to: 0, from: 0 }; // return_defective, rma_out
}
