const { resolve } = require('node:path');
const migrationUtils = { paths: [__dirname, resolve(__dirname, '../../../../server/migrations/utils')] };
const { ensureConcurrentIndex } = require(require.resolve('./ensureConcurrentIndex.cjs', migrationUtils));
const { hasCitus, isDistributed } = require(require.resolve('./citusDistribution.cjs', migrationUtils));

async function ensureEmailConversationIndex(knex, table, index, createSql) {
  if (await hasCitus(knex) && await isDistributed(knex, table)) {
    const { rows: [local] } = await knex.raw(
      'SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(?)', [index]
    );
    if (local?.indisvalid) {
      // An interruption between the coordinator build and shard propagation can
      // leave a valid coordinator index. Verify the placements before reusing it.
      const { rows } = await knex.raw('SELECT * FROM run_command_on_placements(?::regclass, ?)', [
        table,
        `SELECT EXISTS (
           SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
            WHERE i.indrelid = '%s'::regclass AND i.indisvalid
              AND c.relname ~ '^${index}_[0-9]+$'
         )`,
      ]);
      if (!rows.length || rows.some(({ success }) => !success)) {
        throw new Error(`Could not verify Citus shard indexes for ${index}`);
      }
      if (rows.some(({ result }) => result !== 't')) {
        await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [index]);
      }
    }
  }

  await ensureConcurrentIndex(knex, index, createSql);
}

module.exports = { ensureEmailConversationIndex };
