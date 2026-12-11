/**
 * Project search docs now carry the project's number (PROJECT0004) in the
 * subtitle and in metadata.identifier, so quoting the number in global search
 * finds the project. Docs indexed before that change do not have it, and
 * nothing else backfills them:
 *
 * - `search:reconcile` only rebuilds source rows newer than
 *   max(source_updated_at) for the object type, so existing project docs are
 *   skipped (and rewinding the watermark would leave the numbers unsearchable
 *   until the next reconcile run finishes);
 * - an index write only happens when the project is next touched
 *   (PROJECT_UPDATED and friends).
 *
 * So the affected rows are rebuilt here, in place, exactly as `projectIndexer`
 * + `upsertSearchDoc` would write them: subtitle is "client name | project
 * number" (empty parts dropped), metadata gains identifier, and search_vector
 * is recomputed with the same weights. Docs for projects without a number have
 * nothing to find by number; they converge on the new subtitle shape at their
 * next natural reindex.
 *
 * Batched (page + LIMIT), tenant-qualified on every join (Citus co-location),
 * and every SET value is a bound literal, which is what an UPDATE on a
 * distributed table allows.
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
  if (!(await knex.schema.hasTable('projects'))) {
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
             btrim(p.project_number) AS project_number,
             c.client_name
        FROM app_search_index s
        JOIN projects p
          ON p.tenant = s.tenant
         AND p.project_id::text = s.object_id
        LEFT JOIN clients c
          ON c.tenant = p.tenant
         AND c.client_id = p.client_id
       WHERE s.object_type = 'project'
         AND btrim(coalesce(p.project_number, '')) <> ''
         AND coalesce(s.metadata->>'identifier', '') <> btrim(p.project_number)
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
      const identifier = row.project_number;
      const subtitle = compactJoin([row.client_name, identifier]);
      const existing = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata ?? {};
      const metadata = { ...existing, identifier };

      // One project doc per iteration of the paged loop above: its subtitle,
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
           AND object_type = 'project'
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
  // Nothing to restore: the number was already recorded on the project; this
  // only made the index agree with the indexer.
};
