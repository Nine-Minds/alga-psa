exports.up = async function up(knex) {
  const { rows: [{ has_citus }] } = await knex.raw(
    "SELECT to_regclass('pg_catalog.pg_dist_partition') IS NOT NULL AS has_citus"
  );
  if (has_citus) {
    const { rows } = await knex.raw(
      "SELECT 1 FROM pg_dist_partition WHERE logicalrelid = 'quote_access_links'::regclass"
    );
    if (rows.length) await knex.raw("SELECT truncate_local_data_after_distributing_table('quote_access_links')");
  }

  await knex.raw('LOCK TABLE quote_access_links IN SHARE ROW EXCLUSIVE MODE');
  // migration-lint: allow R5 - only revokes duplicate live rows, under the same write lock as the unique index
  await knex.raw(`
    WITH ranked AS (
      SELECT tenant, link_id,
        row_number() OVER (
          PARTITION BY tenant, quote_id, lower(recipient_email)
          ORDER BY created_at DESC, link_id DESC
        ) AS ordinal
      FROM quote_access_links WHERE revoked_at IS NULL
    )
    UPDATE quote_access_links AS links
    SET revoked_at = now(), revoked_reason = 'superseded'
    FROM ranked
    WHERE (links.tenant, links.link_id) = (ranked.tenant, ranked.link_id) AND ranked.ordinal > 1
  `);
  // migration-lint: allow R1 - a concurrent index would separate deduplication from uniqueness and let an old writer recreate a duplicate
  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS quote_access_links_one_live_recipient
    ON quote_access_links (tenant, quote_id, lower(recipient_email))
    WHERE revoked_at IS NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS quote_access_links_one_live_recipient');
};
