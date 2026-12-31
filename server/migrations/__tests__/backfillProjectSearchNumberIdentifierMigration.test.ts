import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import knexFactory from 'knex';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(__dirname, '../20261207120000_backfill_project_search_number_identifier.cjs'));

const DOC = {
  tenant: '11111111-1111-4111-8111-111111111111',
  object_id: 'project-4',
  title: 'Exchange rollout',
  body: 'Tenant migration project',
  metadata: { url: '/msp/projects/project-4' },
  project_number: 'PROJECT0004',
  client_name: 'ACME Corp',
};

/**
 * Records the SQL the migration would run, rendered by the real pg dialect (no
 * connection). SELECTs answer with `pages` in order, UPDATEs report one row.
 */
const recordingKnex = (pages: Array<Record<string, unknown>[]>) => {
  const pg = knexFactory({ client: 'pg' });
  const statements: string[] = [];
  const native: Array<{ sql: string; bindings: readonly unknown[] }> = [];
  const remaining = [...pages];
  const knex: any = {
    schema: { hasTable: vi.fn().mockResolvedValue(true) },
    raw: (sql: string, bindings?: readonly unknown[]) => {
      const raw = pg.raw(sql, bindings as any);
      statements.push(raw.toQuery());
      native.push(raw.toSQL().toNative() as any);
      if (/^\s*SELECT/i.test(sql)) {
        return Promise.resolve({ rows: remaining.shift() ?? [] });
      }
      return Promise.resolve({ rowCount: 1 });
    },
  };
  return { knex, statements, native };
};

describe('backfill project search number identifier migration', () => {
  it('selects only project docs whose indexed identifier differs from the project number', async () => {
    const { knex, statements, native } = recordingKnex([[DOC], []]);
    await migration.up(knex);

    const select = statements[0];
    expect(select).toContain("s.object_type = 'project'");
    expect(select).toContain("btrim(coalesce(p.project_number, '')) <> ''");
    expect(select).toContain("coalesce(s.metadata->>'identifier', '') <> btrim(p.project_number)");
    // Tenant-qualified joins keep the read co-located on Citus.
    expect(select).toContain('ON p.tenant = s.tenant');
    expect(select).toContain('ON c.tenant = p.tenant');
    expect(select).toContain('ORDER BY s.tenant, s.object_id');
    expect(native[0].bindings).toEqual([500]);
  });

  it('rewrites subtitle, metadata identifier and the weighted search vector for one doc', async () => {
    const { knex, statements, native } = recordingKnex([[DOC], []]);
    await migration.up(knex);

    const update = statements[1];
    expect(update).toContain("setweight(public.process_large_lexemes('Exchange rollout'), 'A')");
    expect(update).toContain("setweight(public.process_large_lexemes('ACME Corp | PROJECT0004'), 'B')");
    expect(update).toContain("setweight(public.process_large_lexemes('Tenant migration project'), 'C')");
    expect(update).toContain(`WHERE tenant = '${DOC.tenant}'::uuid`);
    expect(update).toContain("object_type = 'project'");
    expect(update).toContain("object_id = 'project-4'");
    expect(native[1].bindings).toEqual([
      'ACME Corp | PROJECT0004',
      JSON.stringify({ url: '/msp/projects/project-4', identifier: 'PROJECT0004' }),
      'Exchange rollout',
      'ACME Corp | PROJECT0004',
      'Tenant migration project',
      DOC.tenant,
      'project-4',
    ]);
  });

  it('stops on the first empty page and on a page that writes nothing', async () => {
    const empty = recordingKnex([[DOC], []]);
    await migration.up(empty.knex);
    // page, update, next (empty) page.
    expect(empty.statements).toHaveLength(3);

    // A page whose rows all fail to write would otherwise re-select forever.
    const noWrite = recordingKnex([]);
    noWrite.knex.raw = vi.fn((sql: string) => (/^\s*SELECT/i.test(sql)
      ? Promise.resolve({ rows: [DOC] })
      : Promise.resolve({ rowCount: 0 })));
    await migration.up(noWrite.knex);
    expect(noWrite.knex.raw).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the search index table does not exist', async () => {
    const { knex, statements } = recordingKnex([[DOC]]);
    knex.schema.hasTable.mockResolvedValue(false);
    await migration.up(knex);
    expect(statements).toHaveLength(0);
  });
});
