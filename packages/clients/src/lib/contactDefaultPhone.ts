import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/** Joins each contact's default phone number as `cpn_default` and the custom type of it as `cptd_default`. */
export function applyDefaultPhoneJoins(query: Knex.QueryBuilder, knex: Knex, tenant: string, contactAlias = 'c'): Knex.QueryBuilder {
  const scopedDb = tenantDb(knex, tenant);
  scopedDb.tenantJoinFirstMatching(query, 'contact_phone_numbers', 'cpn_default', `${contactAlias}.contact_name_id`, 'contact_name_id', {
    type: 'left',
    rootTenantColumn: `${contactAlias}.tenant`,
    where: (childQuery, alias) => childQuery.where(`${alias}.is_default`, true),
    orderBy: [
      { column: 'updated_at', order: 'desc' },
      { column: 'created_at', order: 'desc' },
      { column: 'contact_phone_number_id', order: 'desc' },
    ],
  });
  scopedDb.tenantJoin(query, 'contact_phone_type_definitions as cptd_default', 'cpn_default.custom_phone_type_id', 'cptd_default.contact_phone_type_id', {
    type: 'left',
    rootTenantColumn: 'cpn_default.tenant',
  });
  return query;
}
