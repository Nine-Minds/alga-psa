import { createHash } from 'node:crypto';
import { AMP_CONTENT_TABLES } from '@alga-psa/migration-spec';

/**
 * Canonical content hash of a package.
 *
 * Definition (normative, mirrored in docs/reference/amp/spec.md):
 * - Canonical entities, identifiers, custom fields, attachment ownership metadata and exclusions participate; the manifest
 *   and producer diagnostics are excluded so the hash is never self-referential.
 * - Tables are processed in ascending table-name order; rows in ascending
 *   `package_record_id` order (code-point comparison).
 * - Each row serializes as JSON with keys sorted ascending and null/undefined
 *   values omitted; numbers serialize per JSON; strings are unnormalized.
 * - Each serialized row is prefixed with `<table>:` and rows are joined with
 *   `\n`. The SHA-256 hex digest of the UTF-8 bytes is `content_sha256`.
 */
export function canonicalContentSha256(
  entityRows: Partial<Record<string, ReadonlyArray<Record<string, unknown>>>>
): string {
  return streamingContentSha256(table => [...(entityRows[table] ?? [])].sort((a, b) =>
    String(a.package_record_id) < String(b.package_record_id) ? -1 :
      String(a.package_record_id) > String(b.package_record_id) ? 1 : 0));
}

/** The caller supplies rows in the existing JS string sort order. */
export function streamingContentSha256(rows: (table: typeof AMP_CONTENT_TABLES[number]) => Iterable<Record<string, unknown>>): string {
  const hash = createHash('sha256');
  let first = true;
  for (const table of [...AMP_CONTENT_TABLES].sort()) {
    for (const row of rows(table)) {
      const entries = Object.entries(row)
        .filter(([, value]) => value !== null && value !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      hash.update(`${first ? '' : '\n'}${table}:${JSON.stringify(Object.fromEntries(entries))}`, 'utf8');
      first = false;
    }
  }
  return hash.digest('hex');
}
