import { afterEach, beforeEach, expect, it } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { compareHistoricalTimestamps } from '@alga-psa/shared/lib/tickets/historicalTimestamp';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
let service: AmpExportService;
const queries: string[] = [];
beforeEach(() => {
  fixture = itilSqliteKnex();
  service = new AmpExportService(fixture.db, 'tenant-a');
  queries.length = 0;
  fixture.db.on('query', query => queries.push(query.sql));
  fixture.sqlite.exec(`CREATE TABLE tickets (tenant text, ticket_id text, ticket_number text,
    board_id text, status_id text, priority_id text, category_id text, assigned_to text,
    attributes text, title text, client_id text, contact_name_id text, location_id text,
    entered_at text, updated_at text, closed_at text);
    CREATE TABLE statuses (tenant text, status_id text, name text);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text);
    CREATE TABLE categories (tenant text, category_id text, category_name text);
    CREATE TABLE clients (tenant text, client_id text);
    CREATE TABLE comments (tenant text, comment_id text, ticket_id text, note text,
    is_internal boolean, contact_id text, thread_id text, user_id text, parent_comment_id text,
    actor_reference_id text, actor_display_name text, actor_organization_name text,
    publish_state text, scheduled_publish_at text, published_at text, created_at text,
    updated_at text, deleted_at text);
    CREATE TABLE comment_threads (tenant text, thread_id text, conversation_id text);`);
});
afterEach(async () => fixture.close());

it('exports ticket dates as text and retains their fractions and UTC instant', async () => {
  await fixture.db('tickets').insert({ tenant: 'tenant-a', ticket_id: 'ticket',
    entered_at: '2024-01-01 04:00:00.100100-05', updated_at: '2024-01-01 09:00:00.100900+00',
    closed_at: '2024-01-01 09:00:00.100800+00' });
  const [ticket] = await (service as any).exportTickets(tenantDb(fixture.db, 'tenant-a'), 'alga:test');
  expect(ticket).toMatchObject({ created_at: '2024-01-01T09:00:00.100100Z',
    updated_at: '2024-01-01T09:00:00.100900Z', closed_at: '2024-01-01T09:00:00.100800Z' });
  const sql = queries.find(query => query.startsWith('select'))!;
  for (const field of ['entered_at', 'updated_at', 'closed_at']) {
    expect(sql).toContain(`"t"."${field}"::text AS "${field}"`);
  }
});

it('keeps sub-millisecond comment ordering after export, independently of record IDs', async () => {
  for (const [id, fraction, tenant] of [['z-first', '100100', 'tenant-a'],
    ['a-second', '100900', 'tenant-a'], ['foreign', '100500', 'tenant-b']]) {
    await fixture.db('comments').insert({ tenant, comment_id: id, ticket_id: 'ticket', note: id,
      created_at: `2024-01-01 09:00:00.${fraction}+00`,
      updated_at: `2024-01-01 09:00:00.${fraction}+00`,
      published_at: `2024-01-01 09:00:00.${fraction}+00` });
  }
  const comments = await (service as any).exportTicketComments(tenantDb(fixture.db, 'tenant-a'), 'alga:test');
  comments.sort((a: any, b: any) => compareHistoricalTimestamps(a.created_at, b.created_at));
  expect(comments.map((row: any) => row.source_record_id)).toEqual(['z-first', 'a-second']);
  expect(comments.map((row: any) => row.created_at)).toEqual([
    '2024-01-01T09:00:00.100100Z', '2024-01-01T09:00:00.100900Z',
  ]);
  expect(comments[0].updated_at).toBe(comments[0].created_at);
  expect(comments[0].published_at).toBe(comments[0].created_at);
  expect(comments[0].scheduled_at).toBeNull();
  const sql = queries.find(query => query.startsWith('select'))!;
  for (const field of ['created_at', 'updated_at', 'published_at', 'scheduled_publish_at']) {
    expect(sql).toContain(`"${field}"::text AS "${field}"`);
  }
});
