import knex from 'knex';
import { expect, it } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';

/** No migration creates it, and every reader asks whether a table is there first. */
const NOT_PROVISIONED = 'handoff_history';

// Imports no other export module on purpose: the export dialog counts the mapped tables with this helper alone.
it('reads every mapped table, whichever other modules are loaded', () => {
  const own = tenantDb(knex({ client: 'pg' }), 'tenant-1');
  const tables = Object.values(WORKSPACE_MAPPING).map(mapping => mapping.table).filter(table => table !== NOT_PROVISIONED);
  expect(tables).toContain('tax_holidays');
  for (const table of tables) {
    expect(ownRows(own, table).count({ count: '*' }).toSQL().bindings, table).toContain('tenant-1');
  }
});
