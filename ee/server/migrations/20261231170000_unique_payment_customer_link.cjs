/**
 * One payment-provider customer links to one billing profile per tenant.
 *
 * Existing duplicates stop the migration before it changes anything: choosing
 * which profile keeps a customer decides where money is taken, so a person has
 * to. Nothing here deletes or edits a link.
 *
 * Works on plain PostgreSQL and on Citus, whether the table is coordinator-local
 * or distributed.
 */
const { resolve } = require('node:path');

const paths = [__dirname, resolve(__dirname, '../../../server/migrations')];
const { hasCitus, truncateLocalHeaps } = require(require.resolve('./utils/citusDistribution.cjs', { paths }));
const { ensureDistributedConcurrentIndex } = require(require.resolve('./utils/ensureDistributedConcurrentIndex.cjs', { paths }));

const TABLE = 'client_payment_customers';
const INDEX = 'client_payment_customers_external_unique';

exports.config = { transaction: false };

async function assertNoDuplicateLinks(knex) {
  const groups = await knex(TABLE)
    .select('tenant', 'provider_type', 'external_customer_id')
    .groupBy('tenant', 'provider_type', 'external_customer_id')
    .havingRaw('count(*) > 1')
    .orderBy(['tenant', 'provider_type', 'external_customer_id']);
  if (!groups.length) return;

  // IDs only: this ends up in upgrade logs.
  const report = [];
  for (const group of groups) {
    const links = await knex(TABLE)
      .where(group)
      .select('mapping_id', 'client_id', 'billing_profile_id', 'created_at')
      .orderBy(['created_at', 'mapping_id']);
    report.push(`tenant ${group.tenant}, ${group.provider_type} customer ${group.external_customer_id}:`,
      ...links.map((link) => `  mapping_id ${link.mapping_id}, client_id ${link.client_id}, `
        + `billing_profile_id ${link.billing_profile_id}, created_at ${new Date(link.created_at).toISOString()}`));
  }
  throw new Error([
    `Cannot create ${INDEX}: ${groups.length} payment customer(s) are linked to more than one billing profile.`,
    ...report,
    'No links were changed or deleted. Resolve them, then run the migration again.',
  ].join('\n'));
}

// A pg_dist_partition row alone is not enough: Citus-managed local tables have
// one too, and their heap is the only copy of the data.
async function isHashDistributed(knex) {
  if (!(await hasCitus(knex))) return false;
  const { rows } = await knex.raw(
    "SELECT 1 FROM pg_dist_partition WHERE logicalrelid = ?::regclass AND partmethod = 'h'",
    [TABLE],
  );
  return rows.length > 0;
}

exports.up = async function up(knex) {
  await assertNoDuplicateLinks(knex);

  // Rows left in the coordinator heap from before distribution are invisible to
  // queries, but a concurrent index build still reads them.
  if (await isHashDistributed(knex)) await truncateLocalHeaps(knex, [TABLE]);

  try {
    await ensureDistributedConcurrentIndex(knex, TABLE, INDEX, `
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX}
        ON ${TABLE} (tenant, provider_type, external_customer_id)
    `);
  } catch (error) {
    // A duplicate written since the check gets the same report. A rerun drops the invalid index.
    await assertNoDuplicateLinks(knex);
    throw error;
  }
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX CONCURRENTLY IF EXISTS ??', [INDEX]);
};
