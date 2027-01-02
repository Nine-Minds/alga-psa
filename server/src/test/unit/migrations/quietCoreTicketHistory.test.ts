import { afterEach, beforeEach, expect, it } from 'vitest';
import { applyQuietCore } from '@/lib/migrations/appliers/quietCoreApplier';
import { carriedTicketDates } from '@/lib/migrations/appliers/carriedHistory';
import { ApplierContext } from '@/lib/migrations/appliers/context';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

/**
 * A restored ticket keeps the day it was raised and the number the source
 * showed a human. The destination reallocates Alga's own `ticket_number`, so
 * without the carried origin identity nothing in the new tenant still answers
 * to the number the customer quotes.
 */

let fixture: ReturnType<typeof itilSqliteKnex>;
beforeEach(() => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`CREATE TABLE tickets (
    tenant text, ticket_id text, ticket_number text, title text, client_id text, contact_name_id text,
    location_id text, board_id text, status_id text, priority_id text, category_id text, assigned_to text,
    entered_by text, entered_at text DEFAULT CURRENT_TIMESTAMP, closed_at text, is_closed integer,
    source text, attributes text);
    CREATE TABLE external_entity_links (
    tenant text, link_id text, portal_visible boolean, entity_type text, entity_id text,
    ticket_id text, system text, external_id text, external_parent_id text, realm text,
    url text, title text, relationship text, actor text, external_status text,
    external_updated_at text, metadata text, created_by text);
    CREATE UNIQUE INDEX identity_unique ON external_entity_links
      (tenant, entity_type, system, external_id, COALESCE(external_parent_id, ''))
      WHERE relationship IN ('origin', 'mirror');`);
});
afterEach(async () => fixture.close());

const configuration = {
  tickets: { boardId: 'board-a', defaultRequesterClientId: 'client-a', statusMapping: {}, priorityMapping: {} },
} as any;
const context = () => new ApplierContext('tenant-a', 'job-a', 1, 'actor-a', configuration, {} as any, { pauseDispatch: true } as any, 'alga-psa');

const restore = (row: Record<string, unknown>) =>
  applyQuietCore(fixture.db as any, context(), 'tickets', {
    package_record_id: 'ticket-1', external_identifier_namespace: 'account-a',
    title: 'Printer offline', closed_at: null, ...row,
  });

it('restores the source opening date and the number the source showed a human', async () => {
  const applied = await restore({ created_at: '2024-03-04T09:15:00.123400Z', source_ticket_number: 'T-1024' });
  expect(applied.warnings).toBeUndefined();
  const ticket = await fixture.db('tickets').where({ ticket_id: applied.targetEntityId }).first();
  expect(ticket.entered_at).toBe('2024-03-04T09:15:00.123400Z');
  // Alga's own number is reallocated on the destination, never the carried one.
  expect(ticket.ticket_number).not.toBe('T-1024');
  expect(await fixture.db('external_entity_links').where({ entity_id: applied.targetEntityId })
    .first('external_id', 'relationship', 'portal_visible')).toMatchObject({ external_id: 'T-1024', relationship: 'origin' });
});

it('keeps the closure instant and reports dates it cannot use', async () => {
  const closed = await restore({ created_at: '2024-03-04T09:15:00Z', closed_at: '2024-03-05T10:00:00Z' });
  expect(await fixture.db('tickets').where({ ticket_id: closed.targetEntityId }).first('closed_at', 'is_closed'))
    .toMatchObject({ closed_at: '2024-03-05T10:00:00.000Z', is_closed: true });

  // A date that breaks the model's invariants costs the warning, not the ticket.
  const future = await restore({ created_at: '2999-01-01T00:00:00Z' });
  expect(future.warnings).toEqual(['TICKET_SOURCE_DATES_UNUSABLE']);
  expect((await fixture.db('tickets').where({ ticket_id: future.targetEntityId }).first('entered_at')).entered_at)
    .not.toBe('2999-01-01T00:00:00Z');
  const reordered = await restore({ created_at: '2024-03-04T09:15:00Z', closed_at: '2024-01-01T00:00:00Z' });
  expect(reordered.warnings).toEqual(['TICKET_SOURCE_DATES_UNUSABLE']);
});

it('reports a source number another ticket already claimed', async () => {
  await restore({ created_at: '2024-03-04T09:15:00Z', source_ticket_number: 'T-1024' });
  const second = await restore({ created_at: '2024-03-04T09:16:00Z', source_ticket_number: 'T-1024' });
  expect(second.warnings).toEqual(['SOURCE_NUMBER_CONFLICT']);
});

it('carries no date when the package has none', async () => {
  const applied = await restore({});
  expect(applied.warnings).toBeUndefined();
  expect(carriedTicketDates({})).toBeNull();
  expect(carriedTicketDates({ created_at: '2024-03-04T09:15:00Z', closed_at: 'nonsense' })).toBeNull();
  expect(carriedTicketDates({ created_at: '2024-03-04T09:15:00Z' }))
    .toEqual({ entered_at: '2024-03-04T09:15:00.000Z', closed_at: null });
  expect((await fixture.db('tickets').where({ ticket_id: applied.targetEntityId }).first('entered_at')).entered_at)
    .toBeTruthy();
});
