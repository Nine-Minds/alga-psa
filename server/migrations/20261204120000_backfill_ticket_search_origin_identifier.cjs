/**
 * Ticket search docs now carry the ticket's number in the system it came from
 * (the `origin` external link's external_id) in the subtitle and in
 * metadata.originIdentifier, so a tech or client quoting the old number finds
 * the ticket. Docs indexed before that change do not have it, and nothing
 * else backfills them:
 *
 * - `search:reconcile` only rebuilds source rows newer than
 *   max(source_updated_at) for the object type, so existing ticket docs are
 *   skipped (and rewinding the watermark for every ticket doc would rebuild
 *   the whole type to fix the few tickets that carry an origin link);
 * - an index write only happens when the ticket is next touched.
 *
 * So the affected rows are rebuilt here, in place, exactly as
 * `ticketIndexer` + `upsertSearchDoc` would write them: subtitle is
 * "client name | ticket number | origin number" (empty parts dropped),
 * metadata gains originIdentifier, and search_vector is recomputed with the
 * same weights. Only docs whose ticket has a portal-visible origin link whose
 * number is not already indexed are touched — a private origin link stays out
 * of the index, because a shared ticket doc can reach a client.
 *
 * Batched (page + LIMIT), tenant-qualified on every join (Citus co-location),
 * and every SET value is a bound literal or an immutable expression, which is
 * what an UPDATE on a distributed table allows.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */

const PAGE_SIZE = 500;

const SUBTITLE_SEPARATOR = ' | ';

function compactJoin(values) {
  const joined = values
    .map((value) => (typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value).trim()))
    .filter((value) => value.length > 0)
    .join(SUBTITLE_SEPARATOR);
  return joined || null;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('app_search_index'))) {
    return;
  }
  if (!(await knex.schema.hasTable('external_entity_links'))) {
    return;
  }

  for (;;) {
    const page = await knex.raw(
      `
      SELECT s.tenant,
             s.object_id,
             s.title,
             s.body,
             s.metadata,
             t.ticket_number,
             c.client_name,
             btrim(l.external_id) AS origin_external_id
        FROM app_search_index s
        JOIN tickets t
          ON t.tenant = s.tenant
         AND t.ticket_id::text = s.object_id
        JOIN external_entity_links l
          ON l.tenant = t.tenant
         AND l.entity_id = t.ticket_id
         AND l.entity_type = 'ticket'
         AND l.relationship = 'origin'
         AND l.portal_visible = true
        LEFT JOIN clients c
          ON c.tenant = t.tenant
         AND c.client_id = t.client_id
       WHERE s.object_type = 'ticket'
         AND btrim(coalesce(l.external_id, '')) <> ''
         AND coalesce(s.metadata->>'originIdentifier', '') <> btrim(l.external_id)
       ORDER BY s.tenant, s.object_id
       LIMIT ?
    `,
      [PAGE_SIZE],
    );

    const rows = page.rows ?? [];
    if (rows.length === 0) {
      return;
    }

    let written = 0;
    for (const row of rows) {
      const identifier = typeof row.ticket_number === 'string' ? row.ticket_number.trim() : null;
      const originIdentifier = row.origin_external_id;
      const subtitle = compactJoin([row.client_name, identifier, originIdentifier]);
      const existing = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata ?? {};
      const metadata = { ...existing, originIdentifier };
      if (identifier) {
        metadata.identifier = identifier;
      }

      // One ticket doc per iteration of the paged loop above: its subtitle,
      // metadata and search_vector, nothing else.
      const updated = await knex.raw(
        `
        UPDATE app_search_index
           SET subtitle = ?,
               metadata = ?::jsonb,
               search_vector = setweight(public.process_large_lexemes(?), 'A')
                            || setweight(public.process_large_lexemes(?), 'B')
                            || setweight(public.process_large_lexemes(?), 'C')
         WHERE tenant = ?::uuid
           AND object_type = 'ticket'
           AND object_id = ?
      `,
        [
          subtitle,
          JSON.stringify(metadata),
          row.title ?? '',
          subtitle ?? '',
          row.body ?? '',
          row.tenant,
          row.object_id,
        ],
      );
      written += updated.rowCount ?? 0;
    }

    // The page's rows no longer match the predicate above, so the next page is
    // new work. A page that wrote nothing would otherwise loop forever.
    if (written === 0) {
      return;
    }
  }
};

/**
 * @param { import("knex").Knex } _knex
 * @returns { Promise<void> }
 */
exports.down = async function down(_knex) {
  // Nothing to restore: the origin number was already recorded on the ticket;
  // this only made the index agree with the indexer.
};
