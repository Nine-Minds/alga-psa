import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', () => ({
  captureTicketTransitionSnapshot: vi.fn(async () => ({})),
  publishTicketTransitionsAfterCommit: vi.fn(),
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', async original => ({ ...await original<any>(), writeTicketActivity: vi.fn() }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), registerAfterCommit: vi.fn() }));
import { propagateBundleMasterStatus } from '@alga-psa/tickets/actions/ticketBundleUtils';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), otherTenant = randomUUID();
beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text, default_priority_id text);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, color text, item_type text, is_from_itil_standard integer, itil_priority_level integer, order_number integer);
    CREATE TABLE statuses (tenant text, status_id text, is_closed integer);
    CREATE TABLE tickets (tenant text, ticket_id text, master_ticket_id text, board_id text, ticket_number text, title text,
      priority_id text, itil_impact integer, itil_urgency integer, assigned_to text, assigned_team_id text, status_id text,
      closed_at text, closed_by text, is_closed integer, updated_at text, updated_by text, status_changed_at text);
    CREATE TABLE ticket_bundle_settings (tenant text, master_ticket_id text, mode text);
    CREATE TABLE ticket_bundle_status_propagations (tenant text, propagation_id text, master_ticket_id text, child_ticket_id text,
      action text, child_previous_status_id text, propagated_by text, propagated_at text, reverted_at text, reverted_by text);
    CREATE TABLE ticket_audit_logs (audit_id text, tenant text, ticket_id text, event_type text, entity_type text, entity_id text,
      actor_type text, actor_user_id text, actor_contact_id text, actor_display_name text, source text, changes text, details text,
      occurred_at text, created_at text);
  `);
  await fixture.db('boards').insert([
    { tenant, board_id: 'itil', board_name: 'ITIL board', priority_type: 'itil' },
    { tenant, board_id: 'custom', board_name: 'Custom board', priority_type: 'custom' },
  ]);
  await fixture.db('priorities').insert([
    { tenant, priority_id: 'p1', priority_name: 'Critical', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 1 },
    { tenant, priority_id: 'p4', priority_name: 'Low', item_type: 'ticket', is_from_itil_standard: true, itil_priority_level: 4 },
    { tenant, priority_id: 'own', priority_name: 'Routine', item_type: 'ticket', is_from_itil_standard: false, itil_priority_level: null },
  ]);
  await fixture.db('statuses').insert([{ tenant, status_id: 'open', is_closed: false }, { tenant, status_id: 'closed', is_closed: true }]);
  await fixture.db('ticket_bundle_settings').insert({ tenant, master_ticket_id: 'master', mode: 'sync_updates' });
});
afterEach(async () => fixture.close());

it.each(['mirror', 'close', 'reopen'])('%s prepares every child patch: clears a changed ITIL assessment, preserves refused and unchanged priorities', async mode => {
  const previousStatus = mode === 'reopen' ? 'closed' : 'open';
  const nextStatus = mode === 'close' ? 'closed' : 'open';
  const child = (id: string, board_id = 'itil', priority_id = 'p1', impact: number | null = 1) => ({
    tenant, ticket_id: id, master_ticket_id: 'master', board_id, priority_id,
    itil_impact: impact, itil_urgency: impact, is_closed: previousStatus === 'closed', status_id: previousStatus,
  });
  await fixture.db('tickets').insert({ tenant, ticket_id: 'master', status_id: nextStatus, is_closed: nextStatus === 'closed' });
  await fixture.db('tickets').insert([
    child('assessed'), child('empty', 'itil', 'p1', null), child('same', 'itil', 'p4'), child('refused', 'custom', 'own'),
    { ...child('foreign'), tenant: otherTenant },
  ]);
  if (mode === 'reopen') {
    await fixture.db('ticket_bundle_status_propagations').insert(['assessed', 'empty', 'same', 'refused'].map(id => ({
      tenant, propagation_id: randomUUID(), master_ticket_id: 'master', child_ticket_id: id, action: 'close', child_previous_status_id: 'open',
    })));
  }
  await propagateBundleMasterStatus(fixture.db as any, {
    tenant, user: { user_id: 'actor', first_name: 'Test', last_name: 'User' }, previousMasterStatusId: previousStatus,
  } as any, 'master', { priority_id: 'p4', status_id: nextStatus }, { propagateToChildren: true });
  const read = (ticket_id: string) => fixture.db('tickets').where({ tenant, ticket_id }).first();
  expect(await read('assessed')).toMatchObject({ priority_id: 'p4', itil_impact: null, itil_urgency: null, status_id: nextStatus });
  expect(await read('empty')).toMatchObject({ priority_id: 'p4', itil_impact: null, itil_urgency: null });
  expect(await read('same')).toMatchObject({ priority_id: 'p4', itil_impact: 1, itil_urgency: 1 });
  expect(await read('refused')).toMatchObject({ priority_id: 'own', itil_impact: 1, itil_urgency: 1, status_id: nextStatus });
  expect(await fixture.db('tickets').where({ tenant: otherTenant }).first()).toMatchObject({ priority_id: 'p1', itil_impact: 1, itil_urgency: 1, status_id: previousStatus });
});
