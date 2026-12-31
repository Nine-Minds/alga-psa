const { ensureConcurrentIndex } = require('./utils/ensureConcurrentIndex.cjs');

// "Does another quote line still use this file?" runs when a line gives up its picture.
// Built CONCURRENTLY so quote edits are never blocked; an invalid leftover of an interrupted
// build is dropped and rebuilt by ensureConcurrentIndex.
exports.config = { transaction: false };

const NAME = 'quote_items_tenant_image_file_idx';

exports.up = async function up(knex) {
  await ensureConcurrentIndex(
    knex,
    NAME,
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${NAME} ON quote_items (tenant, image_file_id) WHERE image_file_id IS NOT NULL`,
  );
};

exports.down = async function down(knex) {
  await knex.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME}`);
};
