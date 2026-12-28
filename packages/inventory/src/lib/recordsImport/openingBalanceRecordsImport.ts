import { hasPermission } from '@alga-psa/authorization/rbac';
import { tenantDb } from '@alga-psa/db';
import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { resolveTenantCurrency } from '../tenantCurrency';
import { OPENING_BALANCE_RECORDS_IMPORT_FIELDS, parseOpeningBalanceImportOptions } from './fields';
import { visibleClients } from './openingBalanceReferences';
import { createOpeningBalanceRowImporter } from './openingBalanceRowImporter';

type ImportedBalance = {
  movement_id: string; service_name: string | null; sku: string | null; location_name: string; client_id: string | null;
};

/** The product and the location of each balance, without locations at clients the user cannot see now. */
const describeVisibleBalances: RecordsImportDefinition['describeRecords'] = async (knex, tenant, user, ids) => {
  if (ids.length === 0 || !await hasPermission({ ...user, tenant }, 'inventory', 'read', knex)) return new Map();
  const db = tenantDb(knex, tenant);
  const query = db.table('stock_movements as m').whereIn('m.movement_id', ids)
    .select('m.movement_id', 's.service_name', 's.sku', 'l.name as location_name', 'l.client_id');
  db.tenantJoin(query, 'service_catalog as s', 'm.service_id', 's.service_id');
  db.tenantJoin(query, 'stock_locations as l', 'm.to_location_id', 'l.location_id');
  const balances = await query as ImportedBalance[];
  const visible = await visibleClients({ trx: knex, tenant, user }, balances.map((balance) => balance.client_id));
  return new Map(balances.filter((balance) => visible(balance.client_id))
    .map((balance) => [balance.movement_id, { name: balance.service_name || balance.sku, detail: balance.location_name }]));
};

export const openingBalanceRecordsImport: RecordsImportDefinition = {
  recordType: 'opening_stock_balances',
  resource: 'inventory',
  targetEntityType: 'stock_movements',
  fields: OPENING_BALANCE_RECORDS_IMPORT_FIELDS,
  parseOptions: parseOpeningBalanceImportOptions,
  createImporter: async (knex, tenant, options) =>
    createOpeningBalanceRowImporter(parseOpeningBalanceImportOptions(options), await resolveTenantCurrency(knex, tenant)),
  describeRecords: describeVisibleBalances,
};
