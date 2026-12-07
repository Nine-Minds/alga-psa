/**
 * Escape character used by {@link escapeLike} in SQL LIKE/ILIKE expressions.
 * Pair with an explicit `ESCAPE '\\'` clause (e.g. `whereRaw('col ILIKE ? ESCAPE ?', [pattern, SQL_LIKE_ESCAPE_CHAR])`).
 */
export const SQL_LIKE_ESCAPE_CHAR = '\\';

/**
 * Escapes SQL LIKE/ILIKE metacharacters (`\`, `%`, `_`) so user-supplied terms
 * cannot act as wildcards or enumerate records.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `${SQL_LIKE_ESCAPE_CHAR}${character}`);
}
