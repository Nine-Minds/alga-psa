import type { Knex } from 'knex';

export function escapeScheduleSearchTerm(search: string): string {
  return `%${search.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
}

/** Add literal substring matching for schedule title and notes on a `se` alias. */
export function applyAdHocScheduleSearch(query: Knex.QueryBuilder, search: string): Knex.QueryBuilder {
  const term = escapeScheduleSearchTerm(search);
  return query.andWhere(function () {
    this.whereRaw("LOWER(se.title) LIKE ? ESCAPE '\\'", [term])
      .orWhereRaw("LOWER(se.notes) LIKE ? ESCAPE '\\'", [term]);
  });
}
