import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { itilSqliteKnex, PRIORITY_REFERRER_TABLES_SQL } from '../../../../shared/test-utils/itilSqliteKnex';
import { ItilStandardsService } from './itilStandardsService';

describe('ItilStandardsService.copyItilPrioritiesToTenant', () => {
  let fixture: ReturnType<typeof itilSqliteKnex>;
  const tenant = randomUUID();
  const userId = randomUUID();

  beforeEach(async () => {
    fixture = itilSqliteKnex();
    fixture.sqlite.exec(`
      CREATE TABLE standard_priorities (
        priority_id text,
        priority_name text,
        item_type text,
        itil_priority_level integer,
        is_itil_standard integer,
        order_number integer,
        color text
      );
      CREATE TABLE priorities (
        tenant text,
        priority_id text,
        priority_name text,
        item_type text,
        is_from_itil_standard integer,
        itil_priority_level integer,
        order_number integer,
        color text,
        created_by text,
        created_at text,
        updated_at text
      );
    `);
    fixture.sqlite.exec(PRIORITY_REFERRER_TABLES_SQL);

    await fixture.db('standard_priorities').insert([
      { priority_id: 'std-1', priority_name: 'Critical', item_type: 'ticket', itil_priority_level: 1, is_itil_standard: true, order_number: 1, color: '#ef4444' },
      { priority_id: 'std-2', priority_name: 'High', item_type: 'ticket', itil_priority_level: 2, is_itil_standard: true, order_number: 2, color: '#f97316' },
      { priority_id: 'std-3', priority_name: 'Medium', item_type: 'ticket', itil_priority_level: 3, is_itil_standard: true, order_number: 3, color: '#eab308' },
    ]);
  });

  afterEach(async () => {
    await fixture.close();
  });

  it('adopts existing unflagged tenant priorities matching (priority_name, item_type) in place', async () => {
    const existingCriticalId = randomUUID();
    const projectTaskCriticalId = randomUUID();
    await fixture.db('priorities').insert([
      {
        tenant,
        priority_id: existingCriticalId,
        priority_name: 'Critical',
        item_type: 'ticket',
        is_from_itil_standard: false,
        itil_priority_level: null,
        order_number: 1,
        color: '#dc2626',
        created_by: userId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
      {
        tenant,
        priority_id: projectTaskCriticalId,
        priority_name: 'Critical',
        item_type: 'project_task',
        is_from_itil_standard: false,
        itil_priority_level: null,
        order_number: 1,
        color: '#dc2626',
        created_by: userId,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);

    await ItilStandardsService.copyItilPrioritiesToTenant(fixture.db as any, tenant, userId);

    const ticketRows = await fixture.db('priorities')
      .where({ tenant, item_type: 'ticket' })
      .orderBy('itil_priority_level', 'asc');
    expect(ticketRows).toHaveLength(3);
    expect(ticketRows[0]).toMatchObject({
      priority_id: existingCriticalId,
      priority_name: 'Critical',
      is_from_itil_standard: true,
      itil_priority_level: 1,
    });
    expect(ticketRows[0].updated_at).not.toBe('2026-01-01T00:00:00.000Z');
    expect(ticketRows.map((row: any) => [row.priority_name, row.itil_priority_level, Boolean(row.is_from_itil_standard)])).toEqual([
      ['Critical', 1, true],
      ['High', 2, true],
      ['Medium', 3, true],
    ]);

    // Project-task priority with the same name must not be adopted.
    const projectTaskRow = await fixture.db('priorities')
      .where({ tenant, priority_id: projectTaskCriticalId })
      .first();
    expect(Boolean(projectTaskRow.is_from_itil_standard)).toBe(false);
    expect(projectTaskRow.itil_priority_level).toBeNull();
  });

  it('is idempotent when run repeatedly after adoption', async () => {
    const existingId = randomUUID();
    await fixture.db('priorities').insert({
      tenant,
      priority_id: existingId,
      priority_name: 'High',
      item_type: 'ticket',
      is_from_itil_standard: false,
      itil_priority_level: null,
      order_number: 2,
      color: '#f97316',
      created_by: userId,
    });

    await ItilStandardsService.copyItilPrioritiesToTenant(fixture.db as any, tenant, userId);
    await ItilStandardsService.copyItilPrioritiesToTenant(fixture.db as any, tenant, userId);

    const rows = await fixture.db('priorities')
      .where({ tenant, item_type: 'ticket' })
      .orderBy('itil_priority_level', 'asc');
    expect(rows).toHaveLength(3);
    expect(rows.find((row: any) => row.priority_name === 'High')?.priority_id).toBe(existingId);
  });
});
