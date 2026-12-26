import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_28_TABLES, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { onHandDeltaFor } from '@alga-psa/shared/lib/inventory/stockMovements';
import type { StockMovementType } from '@alga-psa/types';
import { reconcileTotals, type Groups, type Measure } from './reconcileTotals';
import type { CommerceTotals } from '../types';
import type { ApplierContext } from './context';

/**
 * Totals of stock, orders, bills and materials, computed once from the packaged records and once
 * from the restored rows. Every row was compared on its own already; the totals are what an admin
 * can check against the source, and they fail when a record was restored twice or not at all.
 */
const MEASURES = {
  inventory_movements: { by: ['kind', 'service_package_record_id', 'from_location_package_record_id', 'to_location_package_record_id'],
    sums: { quantity: ['quantity'] } },
  inventory_levels: { by: ['service_package_record_id', 'location_package_record_id'], sums: { onHand: ['on_hand'], reserved: ['reserved'], held: ['held'] } },
  inventory_units: { by: ['service_package_record_id', 'location_package_record_id', 'state'], sums: { units: ['service_package_record_id'] } },
  inventory_settings: { by: ['service_package_record_id', 'track_stock', 'serialized'], sums: { products: ['service_package_record_id'] } },
  purchase_order_lines: { by: ['purchase_order_package_record_id', 'currency_code'], sums: { ordered: ['quantity_ordered'], received: ['quantity_received'],
    orderedValue: ['quantity_ordered', 'unit_cost_minor'], receivedValue: ['quantity_received', 'unit_cost_minor'] } },
  purchase_order_costs: { by: ['purchase_order_package_record_id', 'currency_code'], sums: { amount: ['amount_minor'] } },
  supplier_bills: { by: ['currency_code', 'state'], sums: { total: ['total_minor'] } },
  supplier_bill_lines: { by: ['bill_package_record_id'], sums: { amount: ['amount_minor'] } },
  sales_order_lines: { by: ['sales_order_package_record_id'], sums: { ordered: ['quantity_ordered'], fulfilled: ['quantity_fulfilled'], invoiced: ['quantity_invoiced'],
    orderedValue: ['quantity_ordered', 'unit_price_minor'], fulfilledValue: ['quantity_fulfilled', 'unit_price_minor'], invoicedValue: ['quantity_invoiced', 'unit_price_minor'] } },
  ticket_materials: { by: ['currency_code', 'billed'], sums: { value: ['quantity', 'rate_minor'], invoices: ['invoice_package_record_id'] } },
  project_materials: { by: ['currency_code', 'billed'], sums: { value: ['quantity', 'rate_minor'], invoices: ['invoice_package_record_id'] } },
} as const satisfies Partial<Record<AmpWorkspaceEntity, Measure>>;
type Measured = keyof typeof MEASURES;

/** Throws when a total differs; `compared` names the record type it belongs to. Undefined when the package has none of these records. */
export async function reconcileCommerce(trx: Knex.Transaction, context: ApplierContext, counts: Readonly<Record<string, number>>, compared: { entity?: string; payload?: unknown }):
Promise<CommerceTotals | undefined> {
  if (!AMP_28_TABLES.some(entity => counts[entity])) return undefined;
  const { source, restored } = await reconcileTotals(trx, context, MEASURES, counts, compared);
  return report(restored, { source: levelsOffLedger(source), restored: levelsOffLedger(restored) }, await orderCurrencies(trx, context));
}

/**
 * Levels that disagree with what the ledger, or the serialized units, say is there. The source may
 * have some, and the import copies them; the product has a repair of its own for them.
 */
function levelsOffLedger(groups: Record<Measured, Groups>): number {
  const serialized = new Map<string, boolean>();
  for (const { by } of groups.inventory_settings.values()) if (by.track_stock === 'true') serialized.set(by.service_package_record_id!, by.serialized === 'true');
  const place = (service: string | null, location: string | null) => `${service} ${location}`;
  const expected = new Map<string, bigint>();
  const add = (service: string | null, location: string | null, quantity: bigint) => {
    if (location) expected.set(place(service, location), (expected.get(place(service, location)) ?? 0n) + quantity);
  };
  for (const { by, sums } of groups.inventory_movements.values()) {
    if (serialized.get(by.service_package_record_id!) !== false) continue;
    const delta = onHandDeltaFor(by.kind as StockMovementType);
    add(by.service_package_record_id, by.to_location_package_record_id, BigInt(delta.to) * sums.quantity);
    add(by.service_package_record_id, by.from_location_package_record_id, BigInt(delta.from) * sums.quantity);
  }
  for (const { by, sums } of groups.inventory_units.values()) {
    if (serialized.get(by.service_package_record_id!) && by.state === 'in_stock') add(by.service_package_record_id, by.location_package_record_id, sums.units);
  }
  const held = new Map<string, bigint>();
  for (const { by, sums } of groups.inventory_levels.values()) {
    if (serialized.has(by.service_package_record_id!)) held.set(place(by.service_package_record_id, by.location_package_record_id), sums.onHand);
  }
  return [...new Set([...expected.keys(), ...held.keys()])].filter(key => (expected.get(key) ?? 0n) !== (held.get(key) ?? 0n)).length;
}

async function orderCurrencies(trx: Knex.Transaction, context: ApplierContext): Promise<Map<string, string>> {
  const orders = await tenantDb(trx, context.tenant).table('sales_orders').select('so_id', 'currency_code');
  return new Map(orders.map(order => [order.so_id, order.currency_code]));
}

function report(groups: Record<Measured, Groups>, levelsOff: CommerceTotals['stock']['levelsOffLedger'], orderCurrency: ReadonlyMap<string, string>): CommerceTotals {
  const sum = (entity: Measured, name: string) => [...groups[entity].values()].reduce((total, group) => total + (group.sums[name] ?? 0n), 0n);
  const money: CommerceTotals['money'] = {};
  const add = (currency: string | null | undefined, name: keyof CommerceTotals['money'][string], amount: bigint) => {
    if (!currency) return;
    const amounts = money[currency] ??= { ordered: '0', received: '0', landedCosts: '0', billed: '0', sold: '0', soldInvoiced: '0', materialsBilled: '0', materialsUnbilled: '0' };
    amounts[name] = String(BigInt(amounts[name]) + amount);
  };
  for (const { by, sums } of groups.purchase_order_lines.values()) { add(by.currency_code, 'ordered', sums.orderedValue); add(by.currency_code, 'received', sums.receivedValue); }
  for (const { by, sums } of groups.purchase_order_costs.values()) add(by.currency_code, 'landedCosts', sums.amount);
  for (const { by, sums } of groups.supplier_bills.values()) if (by.state !== 'void') add(by.currency_code, 'billed', sums.total);
  for (const { by, sums } of groups.sales_order_lines.values()) {
    const currency = orderCurrency.get(by.sales_order_package_record_id!);
    add(currency, 'sold', sums.orderedValue); add(currency, 'soldInvoiced', sums.invoicedValue);
  }
  for (const entity of ['ticket_materials', 'project_materials'] as const) {
    for (const { by, sums } of groups[entity].values()) add(by.currency_code, by.billed === 'true' ? 'materialsBilled' : 'materialsUnbilled', sums.value);
  }
  return {
    stock: { onHand: String(sum('inventory_levels', 'onHand')), reserved: String(sum('inventory_levels', 'reserved')), held: String(sum('inventory_levels', 'held')), levelsOffLedger: levelsOff },
    money,
  };
}
