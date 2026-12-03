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
 */
export function restrictTicketOriginSearch(
  relation: SqlFragment,
  canReadOrigins: boolean,
  alias: 's' | 'si' = 's',
): SqlFragment {
  if (canReadOrigins) return relation;
  const columns = ['tenant', 'object_type', 'object_id', 'parent_type', 'parent_id', 'title', 'subtitle', 'body', 'url', 'metadata',
    'visible_to_user_ids', 'visible_to_roles', 'is_internal_only', 'is_private', 'client_scope_id', 'required_permission', 'search_vector', 'source_updated_at'];
  const masked = "origin_raw.object_type = 'ticket' AND origin_raw.metadata->>'originIdentifier' IS NOT NULL";
  // The indexer appends the origin as the final component. If an old/stale row
  // doesn't have that shape, withhold its subtitle rather than guess its fields.
  const subtitle = `CASE WHEN ${masked} THEN CASE
    WHEN right(origin_raw.subtitle, length(origin_raw.metadata->>'originIdentifier') + 3)
      = ' | ' || (origin_raw.metadata->>'originIdentifier')
    THEN left(origin_raw.subtitle, length(origin_raw.subtitle) - length(origin_raw.metadata->>'originIdentifier') - 3)
    ELSE NULL END ELSE origin_raw.subtitle END`;
  const safeColumns = columns.filter(column => column !== 'search_vector').map(column => {
    if (column === 'subtitle') return `${subtitle} AS subtitle`;
    if (column === 'body') return `CASE WHEN ${masked} THEN NULL ELSE origin_raw.body END AS body`;
    if (column === 'metadata') return `CASE WHEN ${masked} THEN origin_raw.metadata - 'originIdentifier' ELSE origin_raw.metadata END AS metadata`;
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

export function buildTsvectorSql(title: string, subtitle?: string | null, body?: string | null): SqlFragment {
  return {
    sql: [
      "setweight(public.process_large_lexemes(?), 'A')",
      "setweight(public.process_large_lexemes(?), 'B')",
      "setweight(public.process_large_lexemes(?), 'C')",
    ].join(' || '),
    bindings: [title, subtitle ?? '', body ?? ''],
  };
}
