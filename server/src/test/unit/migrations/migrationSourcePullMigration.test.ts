/**
 * The pull's schema migration, read as source.
 *
 * `up()` is expand-only — appended enum values, nullable or defaulted columns,
 * two new tables — and `down()` must be schema-only. It used to delete every
 * job with `source_origin = 'pull'`, which destroyed the tenant's import
 * history (staged records, outcomes and identity mappings hang off those rows),
 * was not reversible, and would have aborted half-way anyway: the identity
 * mapping foreign key declares no `ON DELETE`, so an applied pulled job raises
 * a violation after the two tables have already been dropped.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const source = readFileSync(
  path.resolve(__dirname, '../../../../migrations/20261211090000_add_migration_source_pull.cjs'),
  'utf8',
);
const down = source.slice(source.indexOf('exports.down'));

describe('the migration that adds a pull', () => {
  it('rolls back the schema and keeps every job row', () => {
    expect(down).toContain("dropColumn('source_origin')");
    expect(down).not.toMatch(/\.del\(\)|\.delete\(\)|delete from|truncate/i);
    expect(down).not.toContain("source_origin: 'pull'");
  });

  it('adds the three states without rewriting a row', () => {
    // Everything but `down`: the column definitions sit above `up` as constants.
    const up = source.slice(0, source.indexOf('exports.down'));
    for (const state of ['connecting', 'pull_review', 'pulling']) {
      expect(up).toContain(`ADD VALUE IF NOT EXISTS '${state}'`);
    }
    // Every existing job reads as an upload without being touched.
    expect(up).toContain("defaultTo('upload')");
    expect(up).not.toMatch(/\.update\(|\.del\(\)/);
    // `ALTER TYPE ... ADD VALUE` cannot run inside a transaction.
    expect(source).toContain('exports.config = { transaction: false }');
  });
});
