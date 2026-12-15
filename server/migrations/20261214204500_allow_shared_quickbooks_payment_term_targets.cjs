// Keep the partial index in sync with isSharedMappingTarget. The Alga-side
// index still limits each local term to one mapping per realm.
exports.config = { transaction: false };

const previous = `
  ON tenant_external_entity_mappings (tenant, integration_type, alga_entity_type, external_entity_id, COALESCE(external_realm_id, ''))
  WHERE deleted_at IS NULL
    AND (integration_type <> 'xero' OR COALESCE(metadata ->> 'xeroTargetKind', 'item') <> 'account')
    AND (integration_type <> 'quickbooks_desktop' OR alga_entity_type NOT IN ('service', 'discount', 'tax_code'))
    AND (integration_type <> 'quickbooks_online' OR alga_entity_type NOT IN ('service', 'discount', 'tax_code'))`;
const shared = `${previous}
    AND (alga_entity_type <> 'payment_term' OR integration_type NOT IN ('quickbooks_online', 'quickbooks_desktop', 'quickbooks_csv'))`;

async function indexes(knex) {
  const { rows } = await knex.raw(`
    SELECT c.relname, i.indisvalid AND i.indisunique AS valid,
           pg_get_expr(i.indpred, i.indrelid) LIKE '%''payment_term''%' AS shared
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'tenant_external_entity_mappings'::regclass
      AND c.relname IN ('idx_unique_external_mapping', 'idx_unique_external_mapping_qbo_guard')
  `);
  return Object.fromEntries(rows.map(row => [row.relname, row]));
}

// Reuse the guard name recognized by mapping actions. A failed concurrent
// build may leave an invalid index, so check it before dropping any protection.
async function replace(knex, shareTerms) {
  const { idx_unique_external_mapping: current, idx_unique_external_mapping_qbo_guard: guard } = await indexes(knex);
  if (current?.valid && current.shared === shareTerms) {
    if (guard) await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_unique_external_mapping_qbo_guard');
    return;
  }
  if (guard && (!guard.valid || guard.shared !== shareTerms)) {
    if (guard.valid && !current?.valid) throw new Error('Finish the interrupted mapping index change before reversing it.');
    await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_unique_external_mapping_qbo_guard');
  }
  if (shareTerms) {
    await knex.raw(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_unique_external_mapping_qbo_guard ${shared}`);
  } else {
    await knex.raw(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_unique_external_mapping_qbo_guard ${previous}`);
  }
  const built = (await indexes(knex)).idx_unique_external_mapping_qbo_guard;
  if (!built?.valid || built.shared !== shareTerms) throw new Error('Invalid external mapping guard index.');
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS idx_unique_external_mapping');
  await knex.raw('ALTER INDEX idx_unique_external_mapping_qbo_guard RENAME TO idx_unique_external_mapping');
}

exports.up = async knex => replace(knex, true);
exports.down = async knex => {
  // Refuse rollback without losing mappings or leaving an invalid index.
  const duplicates = await knex.raw(`
    SELECT 1 FROM tenant_external_entity_mappings
    WHERE deleted_at IS NULL AND alga_entity_type = 'payment_term'
      AND integration_type IN ('quickbooks_online', 'quickbooks_desktop', 'quickbooks_csv')
    GROUP BY tenant, integration_type, external_entity_id, COALESCE(external_realm_id, '')
    HAVING count(*) > 1 LIMIT 1
  `);
  if (duplicates.rows.length) throw new Error('Remap shared QuickBooks payment terms before rolling back.');
  await replace(knex, false);
};
