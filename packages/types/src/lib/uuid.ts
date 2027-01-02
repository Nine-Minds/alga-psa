/**
 * PostgreSQL returns UUIDs in lower case but accepts either case, so a
 * caller-supplied ID must be canonicalized before it is compared as a string.
 */
export function canonicalUuid<T extends string | null | undefined>(value: T): T {
  return (value ? value.toLowerCase() : value) as T;
}
