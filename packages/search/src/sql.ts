import type { Knex } from 'knex';

export interface SqlFragment {
  sql: string;
  bindings: Knex.RawBinding[];
}

// Implementation lives in `@alga-psa/shared` (not here) because
// `@alga-psa/tickets` also needs it and cannot depend on `@alga-psa/search`
// without creating a `search -> co-managed -> tickets -> search` build
// cycle. Re-exported here so existing `@alga-psa/search/sql` imports keep
// working.
export { restrictProjectLinkSearch, restrictTicketOriginSearch } from '@alga-psa/shared/lib/tickets/restrictTicketOriginSearch';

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
