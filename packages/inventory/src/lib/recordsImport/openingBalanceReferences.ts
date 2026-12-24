import type { Knex } from 'knex';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { tenantDb } from '@alga-psa/db';
import type { RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import type { IUserWithRoles } from '@alga-psa/types';
import { isLocationWritableBy } from '../scope';
import { openingBalanceReason } from './fields';
import { stockMessage } from './openingBalanceImportMessages';

/** What a row refers to. The preview looks up a whole file, the importer one row, with the same rules. */
export interface StockImportContext {
  trx: Knex.Transaction;
  tenant: string;
  user: IUserWithRoles;
}

/** Names and serial numbers that differ only in case, or in the spaces around them, are the same. */
export const lookupKey = (value: string | null | undefined): string => (value ?? '').trim().toLowerCase();
export const pairKey = (serviceId: string, other: string): string => `${serviceId}\0${other}`;

/** A statement takes at most 65,535 values. */
const LOOKUP_CHUNK = 1000;

async function inChunks<T>(values: Iterable<string>, query: (chunk: string[]) => PromiseLike<T[]>): Promise<T[]> {
  const distinct = [...new Set(values)];
  const found: T[] = [];
  for (let start = 0; start < distinct.length; start += LOOKUP_CHUNK) {
    for (const row of await query(distinct.slice(start, start + LOOKUP_CHUNK))) found.push(row);
  }
  return found;
}

const distinctNames = (names: Iterable<string | null>): string[] =>
  [...new Map([...names].filter((name): name is string => Boolean(lookupKey(name))).map((name) => [lookupKey(name), name.trim()])).values()];

/** `column IN (names)`, ignoring case. The column is one of ours, never input. */
const whereNameIn = (query: Knex.QueryBuilder, column: string, names: string[]) =>
  query.whereRaw(`lower(btrim(${column})) in (${names.map(() => 'lower(?)').join(', ')})`, names);

export interface StockProduct {
  service_id: string;
  service_name: string | null;
  sku: string | null;
}

/** Finds a product by its SKU, and by its name when the SKU is missing or unknown. */
export async function findStockProducts(
  { trx, tenant }: StockImportContext,
  rows: Iterable<{ sku: string | null; product: string | null }>,
): Promise<(row: { sku: string | null; product: string | null }) => StockProduct | undefined> {
  const wanted = [...rows];
  const lookup = async (column: 'sku' | 'service_name', names: Array<string | null>) => {
    const found = await inChunks<StockProduct>(distinctNames(names), (chunk) => whereNameIn(
      tenantDb(trx, tenant).table('service_catalog').select('service_id', 'service_name', 'sku').orderBy('service_id'), column, chunk,
    ) as unknown as Promise<StockProduct[]>);
    const byName = new Map<string, StockProduct>();
    for (const product of found) {
      const key = lookupKey(product[column]);
      if (!byName.has(key)) byName.set(key, product);
    }
    return byName;
  };
  const bySku = await lookup('sku', wanted.map((row) => row.sku));
  const byName = await lookup('service_name', wanted.filter((row) => !bySku.has(lookupKey(row.sku))).map((row) => row.product));
  return (row) => bySku.get(lookupKey(row.sku)) ?? byName.get(lookupKey(row.product));
}

export interface StockLocation {
  location_id: string;
  name: string;
}

/**
 * Finds active locations the user can add stock to. A location at a client outside the user's scope and somebody else's
 * van are left out like a location that does not exist, so the answer does not tell them apart.
 */
export async function findStockLocations(
  { trx, tenant, user }: StockImportContext,
  names: Iterable<string>,
): Promise<(name: string) => StockLocation | undefined> {
  type Row = StockLocation & { client_id: string | null; assigned_user_id: string | null; manager_user_id: string | null };
  const found = await inChunks<Row>(distinctNames(names), (chunk) => whereNameIn(
    tenantDb(trx, tenant).table('stock_locations').where({ is_active: true })
      .select('location_id', 'name', 'client_id', 'assigned_user_id', 'manager_user_id').orderBy('location_id'),
    'name', chunk,
  ) as unknown as Promise<Row[]>);
  const visible = await visibleClients({ trx, tenant, user }, found.map((location) => location.client_id));
  const byName = new Map<string, StockLocation>();
  for (const location of found) {
    const key = lookupKey(location.name);
    if (byName.has(key) || !visible(location.client_id) || !isLocationWritableBy(location, user.user_id)) continue;
    byName.set(key, { location_id: location.location_id, name: location.name });
  }
  return (name) => byName.get(lookupKey(name));
}

/** Tells whether the user may see a location that belongs to this client. A location without a client is open to all. */
export async function visibleClients(
  { trx, tenant, user }: { trx: Knex | Knex.Transaction; tenant: string; user: IUserWithRoles },
  clientIds: Iterable<string | null>,
): Promise<(clientId: string | null) => boolean> {
  const permitted = new Set<string>();
  const distinct = new Set([...clientIds].filter((id): id is string => Boolean(id)));
  if (distinct.size > 0) {
    const scope = await createClientScopeContext(trx, tenant, user);
    for (const id of distinct) if (await scope.permits('client', id)) permitted.add(id);
  }
  return (clientId) => !clientId || permitted.has(clientId);
}

export interface StockSettings {
  service_id: string;
  track_stock: boolean;
  is_serialized: boolean;
  average_cost: number | string | null;
  cost_currency: string | null;
}

export const stockSettings = ({ trx, tenant }: StockImportContext, serviceIds: Iterable<string>): Promise<StockSettings[]> =>
  inChunks(serviceIds, (chunk) => tenantDb(trx, tenant).table('product_inventory_settings').whereIn('service_id', chunk)
    .select('service_id', 'track_stock', 'is_serialized', 'average_cost', 'cost_currency') as unknown as Promise<StockSettings[]>);

/** Why a product with these settings cannot take the row, or null. Without settings the import may create them. */
export function settingsProblem(
  settings: StockSettings | undefined, serialized: boolean, createMissingSettings: boolean,
): RecordsImportMessage | null {
  if (!settings) return createMissingSettings ? null : stockMessage('trackingMissing', 'Stock tracking is not set up for this product');
  if (!settings.track_stock) return stockMessage('trackingOff', 'Stock tracking is turned off for this product');
  if (settings.is_serialized === serialized) return null;
  return settings.is_serialized
    ? stockMessage('serialNeeded', 'This product is tracked by serial number, and the row has none')
    : stockMessage('serialNotAllowed', 'This product is not tracked by serial number');
}

export interface BatchReceipt {
  service_id: string;
  to_location_id: string;
  quantity: number;
  unit_cost: number | string | null;
}

/** The bulk quantities this batch label has already added for these products. */
export const batchReceipts = ({ trx, tenant }: StockImportContext, serviceIds: Iterable<string>, batchLabel: string): Promise<BatchReceipt[]> =>
  inChunks(serviceIds, (chunk) => tenantDb(trx, tenant).table('stock_movements')
    .whereIn('service_id', chunk).where({ movement_type: 'receipt' }).whereNull('unit_id')
    .whereRaw('lower(reason) = lower(?)', [openingBalanceReason(batchLabel)])
    .select('service_id', 'to_location_id', 'quantity', 'unit_cost') as unknown as Promise<BatchReceipt[]>);

/** Quantities on hand, as `pairKey(service, location)`. */
export async function stockOnHand({ trx, tenant }: StockImportContext, serviceIds: Iterable<string>): Promise<Map<string, number>> {
  const levels = await inChunks(serviceIds, (chunk) => tenantDb(trx, tenant).table('stock_levels').whereIn('service_id', chunk)
    .select('service_id', 'location_id', 'quantity_on_hand') as unknown as Promise<Array<{
      service_id: string; location_id: string; quantity_on_hand: number;
    }>>);
  return new Map(levels.map((level) => [pairKey(level.service_id, level.location_id), Number(level.quantity_on_hand)]));
}

/** Which of these units exist, as `pairKey(service, serial)`. A serial number belongs to one unit of a product, wherever it is. */
export async function existingSerials(
  { trx, tenant }: StockImportContext, serviceIds: readonly string[], serials: readonly string[],
): Promise<Set<string>> {
  const services = new Set(serviceIds);
  const query = (chunk: string[]) => {
    const units = whereNameIn(tenantDb(trx, tenant).table('stock_units').select('service_id', 'serial_number'), 'serial_number', chunk);
    if (services.size <= LOOKUP_CHUNK) units.whereIn('service_id', [...services]);
    return units as unknown as Promise<Array<{ service_id: string; serial_number: string }>>;
  };
  const found = await inChunks(distinctNames(serials), query);
  return new Set(found.map((unit) => pairKey(unit.service_id, lookupKey(unit.serial_number))));
}

/** Which of these MAC addresses are taken. They are unique in the whole tenant. */
export async function existingMacs({ trx, tenant }: StockImportContext, macs: readonly string[]): Promise<Set<string>> {
  const found = await inChunks(distinctNames(macs), (chunk) => whereNameIn(
    tenantDb(trx, tenant).table('stock_units').select('mac_address'), 'mac_address', chunk,
  ) as unknown as Promise<Array<{ mac_address: string }>>);
  return new Set(found.map((unit) => lookupKey(unit.mac_address)));
}
