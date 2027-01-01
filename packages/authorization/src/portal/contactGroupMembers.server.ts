import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Who is a member of a contact group: a membership row counts only while the contact is at the
 * group's client, so one left behind by a move is nobody. Portal access and ticket email both build
 * on this query. Aliases: `cvgc` the membership, `cvg` the group, `c` the contact.
 */
export function contactGroupMembershipQuery(conn: Knex | Knex.Transaction, tenant: string): Knex.QueryBuilder {
  const db = tenantDb(conn, tenant);
  const query = db.table('client_portal_visibility_group_contacts as cvgc') as Knex.QueryBuilder;
  db.tenantJoin(query, 'client_portal_visibility_groups as cvg', 'cvg.group_id', 'cvgc.group_id');
  db.tenantJoin(query, 'contacts as c', 'c.contact_name_id', 'cvgc.contact_name_id', {
    on: (join) => { join.andOn('c.client_id', '=', 'cvg.client_id'); },
  });
  return query;
}
