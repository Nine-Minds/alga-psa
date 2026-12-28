/**
 * Reads of AlgaPSA records, one table per query and 500 rows per page, combined
 * in memory. Nothing here joins business tables: on the hosted database some of
 * them are distributed and some (`client_locations`) live on the coordinator,
 * and Citus refuses or serialises a join between the two.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { priceBookCreatedCatalogItemIds } from '@alga-psa/billing/lib/catalog/publishedPriceBookRows';
import { selectEffectiveCatalogRate } from '@alga-psa/billing/lib/catalog/effectiveCatalogRate';
import type { SourceId } from './matching';
import type { CatalogRow, ClientLocationRow, ClientRow, ContactPhoneRow, ContactRow, OpportunityRow, StockLevelRow } from './payloads';

export const SOURCE_PAGE_SIZE = 500;

type Conn = Knex | Knex.Transaction;

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const list = map.get(id);
    if (list) list.push(row);
    else map.set(id, [row]);
  }
  return map;
}

const CLIENT_COLUMNS = ['client_id', 'client_name', 'url', 'tax_id_number', 'lifecycle_status', 'default_currency_code'];

/** Active clients, prospects included; merged clients never appear. */
function activeClients(conn: Conn, tenant: string): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table('clients')
    .whereNull('merged_into_client_id')
    .where((query: Knex.QueryBuilder) => { query.where('is_inactive', false).orWhereNull('is_inactive'); });
}

export async function pageClients(conn: Conn, tenant: string, afterId: string | null, limit = SOURCE_PAGE_SIZE): Promise<ClientRow[]> {
  const query = activeClients(conn, tenant).orderBy('client_id').limit(limit).select(CLIENT_COLUMNS);
  if (afterId) query.where('client_id', '>', afterId);
  return query;
}

export async function activeClientIds(conn: Conn, tenant: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return new Set(await activeClients(conn, tenant).whereIn('client_id', [...ids]).pluck('client_id'));
}

export async function locationsByClient(conn: Conn, tenant: string, clientIds: readonly string[]): Promise<Map<string, ClientLocationRow[]>> {
  if (clientIds.length === 0) return new Map();
  const rows: ClientLocationRow[] = await tenantDb(conn, tenant).table('client_locations')
    .whereIn('client_id', [...clientIds])
    .where((query: Knex.QueryBuilder) => { query.where('is_active', true).orWhereNull('is_active'); })
    .select('location_id', 'client_id', 'location_name', 'address_line1', 'address_line2', 'address_line3', 'city',
      'state_province', 'postal_code', 'country_code', 'phone', 'is_billing_address', 'is_default');
  return groupBy(rows, (row) => row.client_id);
}

/** Source-system ids a migration import recorded for these clients. */
export async function sourceIdsByClient(conn: Conn, tenant: string, clientIds: readonly string[]): Promise<Map<string, SourceId[]>> {
  if (clientIds.length === 0) return new Map();
  const rows: Array<{ target_entity_id: string; namespace: string; source_record_id: string }> =
    await tenantDb(conn, tenant).table('migration_identity_mappings')
      .where({ target_entity_type: 'client' })
      .whereIn('target_entity_id', [...clientIds])
      .select('target_entity_id', 'namespace', 'source_record_id');
  return new Map([...groupBy(rows, (row) => row.target_entity_id)]
    .map(([id, list]) => [id, list.map((row) => ({ namespace: row.namespace, id: row.source_record_id }))]));
}

/** Contacts of any client, inactive ones included so a deactivation is seen. */
export async function pageContacts(conn: Conn, tenant: string, afterId: string | null, limit = SOURCE_PAGE_SIZE): Promise<ContactRow[]> {
  const query = tenantDb(conn, tenant).table('contacts')
    .whereNotNull('client_id').orderBy('contact_name_id').limit(limit)
    .select('contact_name_id', 'client_id', 'full_name', 'email', 'is_inactive');
  if (afterId) query.where('contact_name_id', '>', afterId);
  return query;
}

export async function phonesByContact(conn: Conn, tenant: string, contactIds: readonly string[]): Promise<Map<string, ContactPhoneRow[]>> {
  if (contactIds.length === 0) return new Map();
  const rows: ContactPhoneRow[] = await tenantDb(conn, tenant).table('contact_phone_numbers')
    .whereIn('contact_name_id', [...contactIds])
    .select('contact_name_id', 'phone_number', 'canonical_type', 'is_default', 'display_order');
  return groupBy(rows, (row) => row.contact_name_id);
}

export async function existingContactIds(conn: Conn, tenant: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return new Set(await tenantDb(conn, tenant).table('contacts').whereIn('contact_name_id', [...ids]).pluck('contact_name_id'));
}

const CATALOG_COLUMNS = ['service_id', 'service_name', 'description', 'sku', 'item_kind', 'is_active', 'category_id', 'default_rate',
  'unit_of_measure', 'billing_method', 'cost', 'cost_currency', 'vendor', 'manufacturer', 'is_license', 'license_term', 'license_billing_cadence'];

/** Products, plus services when the tenant sends them; inactive rows included so a delisting is seen. */
export async function pageCatalog(conn: Conn, tenant: string, includeServices: boolean, afterId: string | null, limit = SOURCE_PAGE_SIZE): Promise<CatalogRow[]> {
  const query = tenantDb(conn, tenant).table('service_catalog').orderBy('service_id').limit(limit).select(CATALOG_COLUMNS);
  if (!includeServices) query.where('item_kind', 'product');
  if (afterId) query.where('service_id', '>', afterId);
  return query;
}

/** Ids still offered: the item exists and its kind is sent at all. */
export async function catalogIdsInScope(conn: Conn, tenant: string, includeServices: boolean, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const query = tenantDb(conn, tenant).table('service_catalog').whereIn('service_id', [...ids]);
  if (!includeServices) query.where('item_kind', 'product');
  return new Set(await query.pluck('service_id'));
}

export async function publishedPriceBookIds(conn: Conn, tenant: string): Promise<Set<string>> {
  return new Set(await tenantDb(conn, tenant).table('catalog_price_books').whereIn('status', ['scheduled', 'superseded']).pluck('price_book_id'));
}

interface PriceRow {
  service_id: string;
  currency_code: string;
  rate: number;
  effective_date: unknown;
  display_order: number;
  is_retired: boolean;
  price_book_id: string | null;
}

/** The rate AlgaPSA would put on its own quote today, per item, in minor units. */
export async function effectiveRates(
  conn: Conn,
  tenant: string,
  items: readonly CatalogRow[],
  options: { currency: string; today: string; publishedBooks: ReadonlySet<string> },
): Promise<Map<string, number | null>> {
  if (items.length === 0) return new Map();
  const ids = items.map((item) => item.service_id);
  const rows: PriceRow[] = await tenantDb(conn, tenant).table('service_prices')
    .whereIn('service_id', ids)
    .where('effective_date', '<=', options.today)
    .select('service_id', 'currency_code', 'rate', 'effective_date', 'display_order', 'is_retired', 'price_book_id');
  const published = groupBy(
    rows.filter((row) => !row.price_book_id || options.publishedBooks.has(row.price_book_id)),
    (row) => row.service_id,
  );
  const imported = await priceBookCreatedCatalogItemIds(conn, tenant, ids);
  return new Map(items.map((item) => [item.service_id, selectEffectiveCatalogRate({
    serviceId: item.service_id,
    priceRows: published.get(item.service_id) ?? [],
    currencyCode: options.currency,
    tenantCurrency: options.currency,
    defaultRate: item.default_rate,
    createdByPriceBook: imported.has(item.service_id),
    today: options.today,
  })]));
}

export interface InventorySettingsRow {
  service_id: string;
  track_stock: boolean;
  is_serialized: boolean;
  is_kit: boolean;
  average_cost: number | string | null;
  cost_currency: string | null;
}

export async function inventorySettings(conn: Conn, tenant: string, serviceIds: readonly string[]): Promise<Map<string, InventorySettingsRow>> {
  if (serviceIds.length === 0) return new Map();
  const rows: InventorySettingsRow[] = await tenantDb(conn, tenant).table('product_inventory_settings')
    .whereIn('service_id', [...serviceIds])
    .select('service_id', 'track_stock', 'is_serialized', 'is_kit', 'average_cost', 'cost_currency');
  return new Map(rows.map((row) => [row.service_id, row]));
}

/** Active locations the MSP owns. Stock held for a client is never offered for sale. */
export async function ownStockLocations(conn: Conn, tenant: string): Promise<Array<{ location_id: string; name: string }>> {
  return tenantDb(conn, tenant).table('stock_locations')
    .where({ is_active: true }).whereNull('client_id').orderBy('name').select('location_id', 'name');
}

export async function stockLevelsByService(conn: Conn, tenant: string, serviceIds: readonly string[]): Promise<Map<string, StockLevelRow[]>> {
  if (serviceIds.length === 0) return new Map();
  const rows: Array<StockLevelRow & { service_id: string }> = await tenantDb(conn, tenant).table('stock_levels')
    .whereIn('service_id', [...serviceIds])
    .select('service_id', 'location_id', 'quantity_on_hand', 'reserved_quantity', 'held_quantity');
  return groupBy(rows, (row) => row.service_id);
}

/** Every opportunity, closed ones included: a deal won here is closed there. */
export async function pageOpportunities(conn: Conn, tenant: string, afterId: string | null, limit = SOURCE_PAGE_SIZE): Promise<OpportunityRow[]> {
  const query = tenantDb(conn, tenant).table('opportunities').orderBy('opportunity_id').limit(limit)
    .select('opportunity_id', 'client_id', 'contact_id', 'title', 'expected_close_date', 'status', 'stage',
      'mrr_cents', 'nrr_cents', 'hardware_cents', 'currency_code', 'values_locked_by_quote');
  if (afterId) query.where('opportunity_id', '>', afterId);
  return query;
}

/** Closed ones included, for telling whether a deal is in AlgaPSA already. */
export async function opportunitiesOfClients(
  conn: Conn, tenant: string, clientIds: readonly string[],
): Promise<Array<Pick<OpportunityRow, 'opportunity_id' | 'client_id' | 'title' | 'status'> & { updated_at: Date }>> {
  if (clientIds.length === 0) return [];
  return tenantDb(conn, tenant).table('opportunities').whereIn('client_id', [...clientIds])
    .select('opportunity_id', 'client_id', 'title', 'status', 'updated_at');
}

export async function existingOpportunityIds(conn: Conn, tenant: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  return new Set(await tenantDb(conn, tenant).table('opportunities').whereIn('opportunity_id', [...ids]).pluck('opportunity_id'));
}
