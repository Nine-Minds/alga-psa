import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { AMP_212_TABLES, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import type { TenantImportReplacements } from './types';
import { expectedText } from './workspaceJsonReferences';

/**
 * The products, vendors, stock locations and marketplace supplier offers a full import would write over,
 * because a tenant can have only one of each.
 *
 * The review shows this list and the admin agrees to it; the import then writes over these records
 * and no others (`seededRowMatching`). It is worked out in one place, so what is shown is what is done.
 */
export type ReplaceableEntity = TenantImportReplacements['records'][number]['entity'];

/** A record by what identifies it: a product by its codes, an offer by its key, a vendor or location by its name. */
export interface Identified { id: string; name: string; sku?: string | null; barcode?: string | null; offerKey?: string | null }

const folded = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const CODES = ['sku', 'barcode'] as const;
type Code = typeof CODES[number];

interface Pass { key: (record: Identified) => string | null; code?: Code }
const codePasses: Pass[] = [
  // Of two products with one of its codes, the one of the same name; then the SKU counts before the barcode.
  ...CODES.map(code => ({ code, key: (record: Identified) => record[code] == null ? null : JSON.stringify([record[code], folded(record.name)]) })),
  ...CODES.map(code => ({ code, key: (record: Identified) => record[code] ?? null })),
];
// Another spelling gets a record only when no packaged one is spelled the same.
const namePasses: Pass[] = [{ key: record => record.name || null }, { key: record => folded(record.name) || null }];

const REPLACEABLE: Readonly<Record<ReplaceableEntity, { table: string; key: string; name: string; codes?: true; offerKey?: true; passes: Pass[] }>> = {
  services: { table: 'service_catalog', key: 'service_id', name: 'service_name', codes: true, passes: codePasses },
  suppliers: { table: 'vendors', key: 'vendor_id', name: 'vendor_name', passes: namePasses },
  inventory_locations: { table: 'stock_locations', key: 'location_id', name: 'name', passes: namePasses },
  // After the vendors: the key of an offer that was typed in holds the id of its vendor.
  marketplace_supplier_offers: { table: 'marketplace_supplier_offers', key: 'supplier_offer_id', name: 'offer_name', offerKey: true, passes: [{ key: record => record.offerKey ?? null }] },
};
export const isReplaceable = (entity: string): entity is ReplaceableEntity => entity in REPLACEABLE;

/** Whether a record here still is what the packaged one is: it may have been renamed since the admin read the list. */
export function stillTheSame(entity: ReplaceableEntity, existing: Record<string, any>, packaged: Record<string, any>): boolean {
  const { name, codes, offerKey } = REPLACEABLE[entity];
  if (offerKey) return existing.offer_key === packaged.offer_key;
  return codes ? existing.item_kind === 'product' && packaged.item_kind === 'product' && CODES.some(code => existing[code] != null && existing[code] === packaged[code])
    : folded(existing[name]) === folded(packaged[name]);
}

const byId = (left: Identified, right: Identified) => left.id < right.id ? -1 : 1;

/** Pairs what is here with what is in the package, one to one, the same way whatever order they are read in. */
export function pairReplacements(entity: ReplaceableEntity, here: Identified[], packaged: Identified[]): TenantImportReplacements {
  const existing = [...here].sort(byId), incoming = [...packaged].sort(byId);
  const replaced = new Set<string>(), placed = new Set<string>();
  const result: TenantImportReplacements = { records: [], codes: [] };
  for (const { key, code } of REPLACEABLE[entity].passes) {
    const waiting = new Map<string, Identified[]>();
    for (const record of incoming) {
      const value = placed.has(record.id) ? null : key(record);
      if (value != null) (waiting.get(value) ?? waiting.set(value, []).get(value)!).push(record);
    }
    for (const record of existing) {
      const value = replaced.has(record.id) ? null : key(record);
      const match = value == null ? undefined : waiting.get(value)?.shift();
      if (!match) continue;
      replaced.add(record.id);
      placed.add(match.id);
      result.records.push({ entity, id: record.id, name: record.name, packageRecordId: match.id, incoming: match.name,
        ...(code ? { code, value: String(record[code]) } : {}) });
    }
  }
  if (REPLACEABLE[entity].codes) {
    for (const code of CODES) {
      const owners = new Map(incoming.filter(record => record[code] != null).map(record => [record[code], record.name]));
      for (const record of existing) {
        if (!replaced.has(record.id) && owners.has(record[code])) {
          result.codes.push({ id: record.id, name: record.name, code, value: String(record[code]), incoming: owners.get(record[code])! });
        }
      }
    }
  }
  result.records.sort((left, right) => left.name.localeCompare(right.name) || (left.id < right.id ? -1 : 1));
  return result;
}

type PackagedRows = (entity: AmpWorkspaceEntity) => Iterable<Record<string, any>> | Promise<Iterable<Record<string, any>>>;

/** What the import would write over in this tenant, or undefined when nothing. `packaged` is asked only about what is here. */
export async function findReplacements(knex: Knex, tenant: string, packaged: PackagedRows): Promise<TenantImportReplacements | undefined> {
  const found: TenantImportReplacements = { records: [], codes: [] };
  for (const entity of Object.keys(REPLACEABLE) as ReplaceableEntity[]) {
    const { table, key, name, codes, offerKey } = REPLACEABLE[entity];
    // Community has no marketplace tables.
    if (offerKey && !await knex.schema.hasTable(table)) continue;
    const here: Identified[] = await tenantDb(knex, tenant).table(table).modify(query => { if (codes) query.where({ item_kind: 'product' }); })
      .select({ id: key, name }, ...(codes ? CODES : offerKey ? [{ offerKey: 'offer_key' }] : []));
    if (!here.length) continue;
    const incoming: Identified[] = [], becomes = new Map(found.records.map(record => [record.packageRecordId, record.id]));
    for (const row of await packaged(entity)) {
      if (!codes || row.item_kind === 'product') incoming.push({ id: String(row.package_record_id), name: String(row.name), sku: row.sku, barcode: row.barcode,
        ...(offerKey ? { offerKey: expectedText(row.key, becomes) } : {}) });
    }
    const { records, codes: lost } = pairReplacements(entity, here, incoming);
    found.records.push(...records);
    found.codes.push(...lost);
  }
  await markPricing(knex, tenant, found, packaged);
  return found.records.length || found.codes.length ? found : undefined;
}

/** Marks the products whose own marketplace pricing gives way to the source's, as `replaceMarketplacePricing` decides it. */
async function markPricing(knex: Knex, tenant: string, found: TenantImportReplacements, packaged: PackagedRows): Promise<void> {
  const products = found.records.filter(record => record.entity === 'services');
  if (!products.length || !await knex.schema.hasTable('marketplace_supplier_offers')) return;
  const own = tenantDb(knex, tenant), kept = new Set(found.records.filter(record => record.entity === 'marketplace_supplier_offers').map(record => record.id));
  const priced = new Set<string>(await own.table('marketplace_pricing_policy_assignments').where({ scope_kind: 'product', status: 'active' }).pluck('service_id'));
  for (const offer of await own.table('marketplace_supplier_offers').where({ mapping_status: 'mapped' }).select('supplier_offer_id', 'service_id')) {
    if (!kept.has(offer.supplier_offer_id)) priced.add(offer.service_id);
  }
  const affected = products.filter(product => priced.has(product.id));
  if (affected.length && await hasPricing(packaged)) for (const product of affected) product.pricing = true;
}

async function hasPricing(packaged: PackagedRows): Promise<boolean> {
  for (const entity of AMP_212_TABLES) for (const row of await packaged(entity)) if (row) return true;
  return false;
}

/** The same question asked of the staged records, right before the first of them is written. */
export function findStagedReplacements(knex: Knex, tenant: string, jobId: string): Promise<TenantImportReplacements | undefined> {
  return findReplacements(knex, tenant, async entity => tenantDb(knex, tenant).table('migration_staged_records')
    .where({ migration_job_id: jobId, entity_type: entity }).select('package_record_id',
      ...['name', 'sku', 'barcode', 'item_kind', 'key'].map(field => knex.raw('payload->>? as ??', [field, field]))));
}

/** Whether everything that would be written over now is on the list the admin agreed to. */
export function agreedTo(found: TenantImportReplacements | undefined, agreed: TenantImportReplacements | undefined): boolean {
  if (!found) return true;
  const records = new Map(agreed?.records.map(record => [`${record.entity}:${record.id}:${record.packageRecordId}`, record]));
  const codes = new Set(agreed?.codes.map(({ id, code }) => `${id}:${code}`));
  return found.records.every(({ entity, id, packageRecordId, pricing }) => {
    const record = records.get(`${entity}:${id}:${packageRecordId}`);
    return record && (!pricing || record.pricing);
  })
    && found.codes.every(({ id, code }) => codes.has(`${id}:${code}`));
}
