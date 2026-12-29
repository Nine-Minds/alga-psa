import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const migration = require(path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../ee/server/migrations/20261229120000_add_teams_app_branding.cjs',
));

/** Records each column definition as one chained expression. */
function fakeKnex(columns: Set<string>, hasTable = true) {
  const operations: string[] = [];
  const define = (type: string) => (column: string) => {
    const index = operations.push(`${type}(${column})`) - 1;
    const chain = new Proxy({}, {
      get: (_target, method: string) => (...args: unknown[]) => {
        operations[index] += `.${method}(${args.join()})`;
        return chain;
      },
    });
    return chain;
  };
  const table = {
    boolean: define('boolean'),
    jsonb: define('jsonb'),
    integer: define('integer'),
    dropColumn: define('drop'),
  };
  return {
    operations,
    knex: {
      schema: {
        hasTable: async () => hasTable,
        hasColumn: async (_table: string, column: string) => columns.has(column),
        alterTable: async (_table: string, callback: (builder: typeof table) => void) => callback(table),
      },
    },
  };
}

const ALL = ['branding_enabled', 'branding', 'branding_revision'];

describe('Teams app branding migration', () => {
  it('adds the columns with branding off for every existing tenant', async () => {
    const { knex, operations } = fakeKnex(new Set());
    await migration.up(knex);
    expect(operations).toEqual([
      'boolean(branding_enabled).notNullable().defaultTo(false)',
      'jsonb(branding).nullable()',
      'integer(branding_revision).notNullable().defaultTo(0)',
    ]);
  });

  it('can run again and finishes a half-done run', async () => {
    const done = fakeKnex(new Set(ALL));
    await migration.up(done.knex);
    expect(done.operations).toEqual([]);

    const half = fakeKnex(new Set(['branding_enabled', 'branding']));
    await migration.up(half.knex);
    expect(half.operations).toHaveLength(1);
  });

  it('removes the columns on the way down and skips a database without the table', async () => {
    const { knex, operations } = fakeKnex(new Set(ALL));
    await migration.down(knex);
    expect(operations).toEqual(['drop(branding_revision)', 'drop(branding)', 'drop(branding_enabled)']);

    const none = fakeKnex(new Set(), false);
    await migration.up(none.knex);
    await migration.down(none.knex);
    expect(none.operations).toEqual([]);
  });
});
