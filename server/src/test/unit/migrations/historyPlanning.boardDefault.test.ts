import { afterEach, beforeEach, expect, it } from 'vitest';
import { MigrationPlanner } from '@/lib/migrations/MigrationPlanner';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE statuses (tenant text, status_id text, board_id text, status_type text, is_closed boolean, is_default boolean, order_number integer);
    CREATE TABLE migration_staged_records (tenant text, migration_job_id text, entity_type text, package_record_id text, namespace text, source_record_id text, payload text);
    CREATE TABLE migration_identity_mappings (tenant text, namespace text, entity_type text, source_record_id text, target_entity_id text);
    CREATE TABLE tickets (tenant text, ticket_id text, entered_at text);
  `);
  await fixture.db('statuses').insert([
    { tenant: 'tenant-a', status_id: 'open', board_id: 'board-a', status_type: 'ticket', is_closed: false, is_default: true, order_number: 2 },
    { tenant: 'tenant-a', status_id: 'closed', board_id: 'board-a', status_type: 'ticket', is_closed: true, is_default: false, order_number: 1 },
    { tenant: 'tenant-a', status_id: 'other-board', board_id: 'board-b', status_type: 'ticket', is_closed: true, is_default: true, order_number: 0 },
    { tenant: 'tenant-b', status_id: 'foreign', board_id: 'board-a', status_type: 'ticket', is_closed: true, is_default: true, order_number: 0 },
  ]);
  await fixture.db('migration_staged_records').insert({ tenant: 'tenant-a', migration_job_id: 'job', entity_type: 'tickets', package_record_id: 'ticket',
    payload: JSON.stringify({ created_at: '2024-01-01T00:00:00Z', closed_at: '2024-02-01T00:00:00Z' }) });
});
afterEach(async () => fixture.close());
it('preflight resolves the actual board default, including its ordered fallback', async () => {
  const planner = new MigrationPlanner(fixture.db, 'tenant-a');
  const check = () => (planner as any).checkCarriedDates('job', { tickets: 1 }, { tickets: { boardId: 'board-a', statusMapping: {}, priorityMapping: {} } });
  expect(await check()).toMatchObject([{ code: 'TICKET_SOURCE_DATES_UNUSABLE' }]);
  await fixture.db('statuses').where({ tenant: 'tenant-a', board_id: 'board-a' }).update({ is_default: false });
  expect(await check()).toEqual([]);
});
