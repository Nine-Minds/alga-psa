import { expect, it } from 'vitest';
import { AMP_ENTITY_REFERENCES, AMP_ENTITY_ROW_SCHEMAS, AMP_TABLE_COLUMNS, AMP_WORKSPACE_TABLES } from '../src';

it.each([
  ['contracts', 'organizations', 'organization_package_record_id'],
  ['time_entries', 'tickets', 'ticket_package_record_id'],
] as const)('%s is a core table with a required parent', (table, targetTable, column) => {
  expect(AMP_WORKSPACE_TABLES).not.toContain(table);
  expect(AMP_ENTITY_REFERENCES[table]).toEqual([{ column, targetTable, required: true }]);
  const schema = AMP_ENTITY_ROW_SCHEMAS[table];
  expect(schema.required).toContain(column);
  expect(Object.keys(schema.properties as object).sort()).toEqual([...AMP_TABLE_COLUMNS[table]].sort());
});
