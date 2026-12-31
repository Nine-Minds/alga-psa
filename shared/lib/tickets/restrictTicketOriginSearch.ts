import type { Knex } from 'knex';

export interface SqlFragment {
  sql: string;
  bindings: Knex.RawBinding[];
}

/**
 * Remove origin identifiers before any match, rank, count or result projection.
 * Wraps an already tenant-scoped (and possibly project-redacted) relation.
 * Older index rows have the same originIdentifier metadata and trailing subtitle,
 * so this also protects them without waiting for a reindex.
 *
 * Lives in `shared` (not `@alga-psa/search`) because both the search package
 * and `@alga-psa/tickets` need it; `tickets` cannot depend on `search` without
 * creating a `search -> co-managed -> tickets -> search` build cycle.
 */
export function restrictTicketOriginSearch(
  relation: SqlFragment,
  canReadOrigins: boolean,
  alias: 's' | 'si' = 's',
): SqlFragment {
  return canReadOrigins ? relation : withholdIdentifier(relation, {
    rows: "origin_raw.object_type = 'ticket'", key: 'originIdentifier', body: 'NULL',
  }, alias);
}

/**
 * The same for the external ids of projects and project tasks (`externalIdentifier`), which only MSP staff may
 * search by. Unlike a ticket row, these rows carry the record's own description, which stays searchable.
 */
export function restrictProjectLinkSearch(
  relation: SqlFragment,
  canReadLinks: boolean,
  alias: 's' | 'si' = 's',
): SqlFragment {
  return canReadLinks ? relation : withholdIdentifier(relation, {
    rows: "origin_raw.object_type IN ('project', 'project_task')", key: 'externalIdentifier', body: 'origin_raw.body',
  }, alias);
}

function withholdIdentifier(
  relation: SqlFragment,
  { rows, key, body }: { rows: string; key: 'originIdentifier' | 'externalIdentifier'; body: string },
  alias: 's' | 'si',
): SqlFragment {
  const columns = ['tenant', 'object_type', 'object_id', 'parent_type', 'parent_id', 'title', 'subtitle', 'body', 'url', 'metadata',
    'visible_to_user_ids', 'visible_to_roles', 'is_internal_only', 'is_private', 'client_scope_id', 'required_permission', 'search_vector', 'source_updated_at'];
  const masked = `${rows} AND origin_raw.metadata->>'${key}' IS NOT NULL`;
  // The indexer appends the identifier as the final component. If an old/stale row
  // doesn't have that shape, withhold its subtitle rather than guess its fields.
  const subtitle = `CASE WHEN ${masked} THEN CASE
    WHEN right(origin_raw.subtitle, length(origin_raw.metadata->>'${key}') + 3)
      = ' | ' || (origin_raw.metadata->>'${key}')
    THEN left(origin_raw.subtitle, length(origin_raw.subtitle) - length(origin_raw.metadata->>'${key}') - 3)
    ELSE NULL END ELSE origin_raw.subtitle END`;
  const safeColumns = columns.filter(column => column !== 'search_vector').map(column => {
    if (column === 'subtitle') return `${subtitle} AS subtitle`;
    if (column === 'body') return `CASE WHEN ${masked} THEN ${body} ELSE origin_raw.body END AS body`;
    if (column === 'metadata') return `CASE WHEN ${masked} THEN origin_raw.metadata - '${key}' ELSE origin_raw.metadata END AS metadata`;
    return `origin_raw.${column}`;
  });
  return {
    sql: `(SELECT ${columns.map(column => column === 'search_vector'
      ? `CASE WHEN origin_safe.origin_masked THEN
          setweight(public.process_large_lexemes(coalesce(origin_safe.title, '')), 'A') ||
          setweight(public.process_large_lexemes(coalesce(origin_safe.subtitle, '')), 'B') ||
          setweight(public.process_large_lexemes(coalesce(origin_safe.body, '')), 'C')
        ELSE origin_safe.original_vector END AS search_vector`
      : `origin_safe.${column}`).join(', ')}
      FROM (SELECT ${safeColumns.join(', ')}, ${masked} AS origin_masked,
        origin_raw.search_vector AS original_vector
        FROM (SELECT * FROM ${relation.sql}) origin_raw) origin_safe) ${alias}`,
    bindings: relation.bindings,
  };
}
