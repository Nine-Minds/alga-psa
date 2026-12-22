import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_28_TABLES, workspaceFields, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { onHandDeltaFor } from '@alga-psa/shared/lib/inventory/stockMovements';
import type { StockMovementType } from '@alga-psa/types';
import { WORKSPACE_MAPPING } from './workspaceMapping';
import type { CommerceTotals } from '../types';
import type { ApplierContext } from './context';

/**
 * Totals of stock, orders, bills and materials, computed once from the packaged records and once
 * from the restored rows. Every row was compared on its own already; the totals are what an admin
 * can check against the source, and they fail when a record was restored twice or not at all.
 */
interface Measure {
  by: readonly string[];
  /** Fields multiplied and summed under a name. A reference counts the records that have one. */
  sums: Readonly<Record<string, readonly string[]>>;
}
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

interface Group { by: Record<string, string | null>; sums: Record<string, bigint> }
type Groups = Map<string, Group>;

async function groupsOf(trx: Knex.Transaction, context: ApplierContext, entity: Measured, packaged: boolean): Promise<Groups> {
  const { by, sums }: Measure = MEASURES[entity];
  const own = tenantDb(trx, context.tenant), fields = workspaceFields(entity);
  const mapping = WORKSPACE_MAPPING[entity], columns = mapping.columns as Record<string, string>;
  const value = (field: string) => packaged ? { sql: 'payload->>?', name: field } : { sql: '??', name: columns[field] };
  const job = { migration_job_id: context.migrationJobId, entity_type: entity };
  const query = packaged ? own.table('migration_staged_records').where(job)
    : own.table(mapping.table).whereIn(mapping.key, own.table('migration_identity_mappings').where(job).select('target_entity_id'));
  for (const field of by) query.select(trx.raw(`(${value(field).sql})::text as ??`, [value(field).name, field]));
  for (const [name, factors] of Object.entries(sums)) {
    const factor = (field: string) => fields[field].kind === 'reference' ? `case when (${value(field).sql}) is null then 0 else 1 end` : `coalesce((${value(field).sql})::numeric, 0)`;
    query.select(trx.raw(`sum(${factors.map(factor).join(' * ')})::text as ??`, [...factors.map(field => value(field).name), `sum:${name}`]));
  }
  query.groupBy(by.map((_, index) => trx.raw(String(index + 1))));

  const here = packaged ? await restoredIds(trx, context, by.flatMap(field => fields[field].kind === 'reference' ? [fields[field].target!] : [])) : undefined;
  const groups: Groups = new Map();
  for (const row of await query) {
    const group: Group = { by: {}, sums: {} };
    for (const field of by) {
      const stored = row[field] as string | null;
      if (stored != null && fields[field].kind === 'reference') {
        const id = here ? here.get(`${fields[field].target} ${stored}`) : stored;
        if (!id) throw new Error(`Transfer totals for ${entity} name a record that was not restored`);
        group.by[field] = id;
      } else group.by[field] = stored != null && fields[field].kind === 'flag' ? String(['1', 'true'].includes(stored)) : stored;
    }
    for (const name of Object.keys(sums)) group.sums[name] = BigInt(row[`sum:${name}`] ?? 0);
    // A level of nothing says nothing, and saving a product's settings can leave one behind.
    if (Object.values(group.sums).every(sum => sum === 0n)) continue;
    const key = JSON.stringify(by.map(field => group.by[field])), same = groups.get(key);
    if (same) for (const name of Object.keys(sums)) same.sums[name] += group.sums[name];
    else groups.set(key, group);
  }
  return groups;
}

/** The row each packaged record of these types became, by type and package identity. */
async function restoredIds(trx: Knex.Transaction, context: ApplierContext, entities: readonly string[]): Promise<Map<string, string>> {
  const rows = entities.length ? await tenantDb(trx, context.tenant).table('migration_staged_records as s')
    .join('migration_identity_mappings as m', function mapped() {
      this.on('m.tenant', 's.tenant').andOn('m.namespace', 's.namespace').andOn('m.entity_type', 's.entity_type').andOn('m.source_record_id', 's.source_record_id');
    })
    .where({ 's.migration_job_id': context.migrationJobId }).whereIn('s.entity_type', [...new Set(entities)])
    .select('s.entity_type', 's.package_record_id', 'm.target_entity_id') : [];
  return new Map(rows.map(row => [`${row.entity_type} ${row.package_record_id}`, String(row.target_entity_id)]));
}

/** Throws when a total differs; `compared` names the record type it belongs to. Undefined when the package has none of these records. */
export async function reconcileCommerce(trx: Knex.Transaction, context: ApplierContext, counts: Readonly<Record<string, number>>, compared: { entity?: string; payload?: unknown }):
Promise<CommerceTotals | undefined> {
  if (!AMP_28_TABLES.some(entity => counts[entity])) return undefined;
  const source = {} as Record<Measured, Groups>, restored = {} as Record<Measured, Groups>;
  for (const entity of Object.keys(MEASURES) as Measured[]) {
    Object.assign(compared, { entity, payload: undefined });
    source[entity] = counts[entity] ? await groupsOf(trx, context, entity, true) : new Map();
    restored[entity] = counts[entity] ? await groupsOf(trx, context, entity, false) : new Map();
    for (const key of new Set([...source[entity].keys(), ...restored[entity].keys()])) {
      const packaged = source[entity].get(key)?.sums, here = restored[entity].get(key)?.sums;
      const name = Object.keys(MEASURES[entity].sums).find(sum => (packaged?.[sum] ?? 0n) !== (here?.[sum] ?? 0n));
      if (name) throw new Error(`Transfer total mismatch for ${entity} (${name}): expected ${packaged?.[name] ?? 0n}, restored ${here?.[name] ?? 0n}`);
    }
  }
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
