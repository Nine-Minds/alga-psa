import type { TenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';

/** A marked standalone draw records the resolved prepaid line without changing the time entry. */
export function markedPrepaidDraws(
  db: TenantDb,
  entryAlias: 'te' | 'time_entries',
  contractLineId?: string,
): Knex.QueryBuilder {
  const query = db.subquery('hour_block_time_allocations as marked_draw')
    .whereRaw('?? = ?? AND ?? = ??', [
      'marked_draw.tenant', `${entryAlias}.tenant`, 'marked_draw.time_entry_id', `${entryAlias}.entry_id`,
    ])
    .select('marked_draw.time_entry_id');
  return contractLineId === undefined
    ? query.whereNotNull('marked_draw.prepaid_contract_line_id')
    : query.where('marked_draw.prepaid_contract_line_id', contractLineId);
}
