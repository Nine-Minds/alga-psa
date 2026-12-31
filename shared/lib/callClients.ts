import type { Knex } from 'knex';
import type { TenantDb } from '@alga-psa/db';

/** Each merged client, mapped to the active client at the end of its chain. */
export type MergedClients = ReadonlyMap<string, string>;

/**
 * Client merges before 2026-11-10 moved tickets and interactions but not the
 * call ledger. Readers follow the merge instead of rewriting who a call was with.
 * A cycle, or a chain that ends at an archived client, is left out.
 */
export async function loadMergedClients(db: TenantDb): Promise<MergedClients> {
  const merged: Array<{ client_id: string; merged_into_client_id: string; is_inactive: boolean | null }> =
    await db.table('clients').whereNotNull('merged_into_client_id')
      .select('client_id', 'merged_into_client_id', 'is_inactive');
  if (!merged.length) return new Map();

  const next = new Map(merged.map(row => [row.client_id, row]));
  const ends = new Map<string, string>();
  for (const { client_id } of merged) {
    const visited = new Set<string>();
    let id = client_id;
    for (let row = next.get(id); row?.is_inactive && !visited.has(id); row = next.get(id)) {
      visited.add(id);
      id = row.merged_into_client_id;
    }
    if (!next.has(id)) ends.set(client_id, id);
  }
  const active: Array<{ client_id: string; is_inactive: boolean | null }> = await db.table('clients')
    .whereIn('client_id', [...new Set(ends.values())]).select('client_id', 'is_inactive');
  const activeIds = new Set(active.filter(row => row.is_inactive !== true).map(row => row.client_id));
  return new Map([...ends].filter(([, end]) => activeIds.has(end)));
}

export interface CallClientRow {
  matched_client_id?: string | null;
  /** The client of the call's interaction and of its matched contact, for a ledger row without a client. */
  interaction_client_id?: string | null;
  contact_client_id?: string | null;
}

/**
 * The client a call was with. Some older calls filed by contact have no client
 * on the ledger: they count only while contact and interaction still agree.
 */
export function callClient(row: CallClientRow, merged: MergedClients): string | null {
  const client = row.matched_client_id
    ?? (row.contact_client_id && row.contact_client_id === row.interaction_client_id ? row.contact_client_id : null);
  return client ? merged.get(client) ?? client : null;
}

/**
 * SQL counterpart of `callClient`. Joins the interaction and contact of the
 * given call alias to the query and returns the expression to compare. Citus
 * needs `tenant` on the joined tables as a constant in a nested subquery.
 */
export function joinCallClient(
  query: Knex.QueryBuilder, call: string, merged: MergedClients, tenant?: string,
): { sql: string; bindings: string[] } {
  const [interaction, contact] = [`${call}_interaction`, `${call}_contact`];
  query.leftJoin(`interactions as ${interaction}`, function () {
    this.on(`${interaction}.tenant`, `${call}.tenant`).andOn(`${interaction}.interaction_id`, `${call}.interaction_id`);
    if (tenant) this.andOnVal(`${interaction}.tenant`, tenant);
  }).leftJoin(`contacts as ${contact}`, function () {
    this.on(`${contact}.tenant`, `${call}.tenant`).andOn(`${contact}.contact_name_id`, `${call}.matched_contact_id`)
      .andOn(`${contact}.client_id`, `${interaction}.client_id`);
    if (tenant) this.andOnVal(`${contact}.tenant`, tenant);
  });
  const ledger = `coalesce(${call}.matched_client_id, ${contact}.client_id)`;
  if (!merged.size) return { sql: ledger, bindings: [] };
  return {
    sql: `(case ${ledger} ${'when ?::uuid then ?::uuid '.repeat(merged.size)}else ${ledger} end)`,
    bindings: [...merged].flat(),
  };
}
