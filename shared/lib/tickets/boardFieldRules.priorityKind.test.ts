import knex from 'knex';
import { describe, expect, it } from 'vitest';
import { applyPriorityKindFilter } from './boardFieldRules';

describe('priority family query filter', () => {
  it.each(['custom', 'itil'] as const)('keeps tenant and item scope grouped for %s priorities', kind => {
    const db = knex({ client: 'pg' });
    const query = db('priorities').where({ tenant: 'tenant-1', item_type: 'ticket' });
    expect(applyPriorityKindFilter(query, kind)).toBe(query);
    const compiled = query.toSQL();
    expect(compiled.bindings).toEqual(['tenant-1', 'ticket', kind === 'itil']);
    expect(compiled.sql).toBe(kind === 'itil'
      ? 'select * from "priorities" where "tenant" = ? and "item_type" = ? and "is_from_itil_standard" = ?'
      : 'select * from "priorities" where "tenant" = ? and "item_type" = ? and ("is_from_itil_standard" = ? or "is_from_itil_standard" is null)');
  });
});
