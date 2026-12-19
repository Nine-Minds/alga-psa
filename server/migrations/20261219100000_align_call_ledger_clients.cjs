'use strict';

// Call media is now read against the client on the call ledger for every phone
// provider. Client merges before 2026-11-10 moved interactions and tickets but
// not that column, and some calls filed by contact never had it set. Repair
// both, or their recordings and transcripts would be withheld.
// Corrected interactions are left alone: their media stays with the original client.

exports.config = { transaction: false };

const CALLS = 'telephony_call_records';
const PAGE_SIZE = 500;

// Follow a merge chain to its active end. Null for a cycle or an archived end.
async function survivor(knex, tenant, clientId) {
  const visited = new Set();
  for (let id = clientId; id && !visited.has(id);) {
    visited.add(id);
    const client = await knex('clients').where({ tenant, client_id: id })
      .first('is_inactive', 'merged_into_client_id');
    if (!client) return null;
    if (!client.merged_into_client_id) return client.is_inactive ? null : id;
    id = client.merged_into_client_id;
  }
  return null;
}

exports.up = async function (knex) {
  const merged = await knex('clients').whereNotNull('merged_into_client_id').select('tenant', 'client_id');
  for (const { tenant, client_id } of merged) {
    const calls = () => knex(CALLS).where({ tenant, matched_client_id: client_id });
    if (!await calls().first('call_record_id')) continue;
    const target = await survivor(knex, tenant, client_id);
    if (!target) continue;
    // Updated calls stop matching, so each page is new work.
    for (;;) {
      const page = await calls().limit(PAGE_SIZE).pluck('call_record_id');
      if (!page.length) break;
      await calls().whereIn('call_record_id', page).update({ matched_client_id: target });
    }
  }

  // Calls whose interaction has no client keep matching, so page by key.
  let last = null;
  for (;;) {
    const unnamed = knex(CALLS).whereNull('matched_client_id').whereNotNull('interaction_id')
      .orderBy(['tenant', 'call_record_id']).limit(PAGE_SIZE);
    if (last) unnamed.whereRaw('(tenant, call_record_id) > (?::uuid, ?::uuid)', [last.tenant, last.call_record_id]);
    const page = await unnamed.select('tenant', 'call_record_id', 'interaction_id');
    for (const { tenant, call_record_id, interaction_id } of page) {
      const interaction = await knex('interactions').where({ tenant, interaction_id }).first('client_id');
      if (!interaction?.client_id) continue;
      await knex(CALLS).where({ tenant, call_record_id }).whereNull('matched_client_id')
        .update({ matched_client_id: interaction.client_id });
    }
    if (page.length < PAGE_SIZE) break;
    last = page[page.length - 1];
  }
};

// The previous values are not recoverable, and the repaired ones stay correct.
exports.down = async function () {};
