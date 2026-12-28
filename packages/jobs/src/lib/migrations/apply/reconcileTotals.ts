import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { workspaceFields, type AmpWorkspaceEntity } from '@alga-psa/migration-spec';
import { WORKSPACE_MAPPING } from './workspaceMapping';
import type { ApplierContext } from './context';

/** A total an import is checked by: computed once from the packaged records and once from the restored rows. */
export interface Measure {
  by: readonly string[];
  /** Fields multiplied and summed under a name. A reference counts the records that have one, and no field counts them all. */
  sums: Readonly<Record<string, readonly string[]>>;
  /** Digits behind the point of the decimal quantities it sums; a sum is a whole number of the last one. */
  scale?: number;
}
export interface Group { by: Record<string, string | null>; sums: Record<string, bigint> }
export type Groups = Map<string, Group>;

async function groupsOf(trx: Knex.Transaction, context: ApplierContext, entity: AmpWorkspaceEntity, { by, sums, scale }: Measure, packaged: boolean): Promise<Groups> {
  const own = tenantDb(trx, context.tenant), fields = workspaceFields(entity);
  const mapping = WORKSPACE_MAPPING[entity], columns = mapping.columns as Record<string, string>;
  const value = (field: string) => packaged ? { sql: 'payload->>?', name: field } : { sql: '??', name: columns[field] };
  const job = { migration_job_id: context.migrationJobId, entity_type: entity };
  const query = packaged ? own.table('migration_staged_records').where(job)
    : own.table(mapping.table).whereIn(mapping.key, own.table('migration_identity_mappings').where(job).select('target_entity_id'));
  for (const field of by) query.select(trx.raw(`(${value(field).sql})::text as ??`, [value(field).name, field]));
  for (const [name, factors] of Object.entries(sums)) {
    const factor = (field: string) => fields[field].kind === 'reference' ? `case when (${value(field).sql}) is null then 0 else 1 end` : `coalesce((${value(field).sql})::numeric, 0)`;
    query.select(trx.raw(`${scale ? `(sum(${factors.map(factor).join(' * ') || '1'}) * ${10 ** scale})::bigint` : `sum(${factors.map(factor).join(' * ') || '1'})`}::text as ??`,
      [...factors.map(field => value(field).name), `sum:${name}`]));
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

/**
 * Groups the restored rows of each record type the package has, and throws when a total differs from the packaged
 * one. `compared` names the record type a failure belongs to.
 */
export async function reconcileTotals<Measured extends AmpWorkspaceEntity>(trx: Knex.Transaction, context: ApplierContext, measures: Readonly<Record<Measured, Measure>>,
  counts: Readonly<Record<string, number>>, compared: { entity?: string; payload?: unknown }): Promise<{ source: Record<Measured, Groups>; restored: Record<Measured, Groups> }> {
  const source = {} as Record<Measured, Groups>, restored = {} as Record<Measured, Groups>;
  for (const entity of Object.keys(measures) as Measured[]) {
    Object.assign(compared, { entity, payload: undefined });
    source[entity] = counts[entity] ? await groupsOf(trx, context, entity, measures[entity], true) : new Map();
    restored[entity] = counts[entity] ? await groupsOf(trx, context, entity, measures[entity], false) : new Map();
    for (const key of new Set([...source[entity].keys(), ...restored[entity].keys()])) {
      const packaged = source[entity].get(key)?.sums, here = restored[entity].get(key)?.sums;
      const name = Object.keys(measures[entity].sums).find(sum => (packaged?.[sum] ?? 0n) !== (here?.[sum] ?? 0n));
      if (name) throw new Error(`Transfer total mismatch for ${entity} (${name}): expected ${packaged?.[name] ?? 0n}, restored ${here?.[name] ?? 0n}`);
    }
  }
  return { source, restored };
}
