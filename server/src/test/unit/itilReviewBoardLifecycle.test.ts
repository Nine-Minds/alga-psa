import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withTransaction } from '@alga-psa/db';
import { createBoardRecord } from '@alga-psa/shared/lib/tickets/boardCreateCore';
import { summariseBoardTypeSwitch, updateBoardCore } from '@alga-psa/tickets/services/boardLifecycle';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

const published = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: published }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({ saveBoardTicketStatusesForBoard: vi.fn() }));
let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), otherTenant = randomUUID(), userId = randomUUID();
beforeEach(async () => {
  fixture = itilSqliteKnex();
  published.mockReset();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, description text, display_order integer,
      is_default integer, is_inactive integer, category_type text, priority_type text, default_priority_id text,
      default_assigned_to text, default_assigned_team_id text, manager_user_id text, sla_policy_id text,
      inbound_reply_reopen_enabled integer, inbound_reply_reopen_cutoff_hours integer, inbound_reply_reopen_status_id text,
      inbound_reply_ai_ack_suppression_enabled integer, client_portal_visible integer, use_client_default_contact_group integer, is_pinned integer);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, item_type text, is_from_itil_standard integer, itil_priority_level integer, order_number integer);
    CREATE TABLE ticket_templates (tenant text, template_id text, board_id text, priority_id text);
    CREATE TABLE recurring_ticket_definitions (tenant text, definition_id text, ticket_template_id text, board_id text, priority_id text, overrides text);
    CREATE TABLE recurring_ticket_definition_clients (tenant text, definition_id text, overrides text);
    CREATE TABLE tickets (tenant text, board_id text, priority_id text, is_closed integer);
    CREATE TABLE inbound_ticket_defaults (tenant text, board_id text, priority_id text);
    CREATE TABLE sla_policies (tenant text, sla_policy_id text, policy_name text);
    CREATE TABLE sla_policy_targets (tenant text, sla_policy_id text, priority_id text);
  `);
  await fixture.db('priorities').insert([
    { tenant, priority_id: 'legacy', priority_name: 'Routine', item_type: 'ticket', is_from_itil_standard: null, order_number: 1 },
    { tenant, priority_id: 'itil', priority_name: 'ITIL', item_type: 'ticket', is_from_itil_standard: true, order_number: 2 },
  ]);
});
afterEach(async () => fixture.close());

it('counts modern schedules using template, definition and client inheritance, once per schedule and within the tenant', async () => {
  await fixture.db('boards').insert({ tenant, board_id: 'board', board_name: 'Board', category_type: 'custom', priority_type: 'custom' });
  await fixture.db('ticket_templates').insert([
    { tenant, template_id: 'template', board_id: 'board', priority_id: 'legacy' },
    { tenant, template_id: 'elsewhere', board_id: 'other', priority_id: 'itil' },
  ]);
  await fixture.db('recurring_ticket_definitions').insert([
    { tenant, definition_id: 'inherited', ticket_template_id: 'template', overrides: '{}' },
    { tenant, definition_id: 'fitting', ticket_template_id: 'template', overrides: JSON.stringify({ priority: { priority_id: 'itil' } }) },
    { tenant, definition_id: 'client-only', ticket_template_id: 'elsewhere', overrides: '{}' },
    { tenant, definition_id: 'definition-board', ticket_template_id: 'elsewhere', overrides: JSON.stringify({ board: { board_id: 'board' }, priority: { priority_id: 'legacy' } }) },
    { tenant: otherTenant, definition_id: 'foreign', ticket_template_id: 'template', overrides: '{}' },
  ]);
  await fixture.db('recurring_ticket_definition_clients').insert([
    { tenant, definition_id: 'client-only', overrides: JSON.stringify({ board: { board_id: 'board' }, priority: { priority_id: 'legacy' } }) },
    { tenant, definition_id: 'inherited', overrides: '{}' },
    { tenant, definition_id: 'inherited', overrides: '{}' },
    { tenant: otherTenant, definition_id: 'fitting', overrides: JSON.stringify({ priority: { priority_id: 'legacy' } }) },
  ]);
  expect(await summariseBoardTypeSwitch(fixture.db, tenant, 'board', 'itil')).toMatchObject({ schedules: 3, templates: 1 });
});

it('recognizes a NULL-flag custom SLA target and excludes other tenants targets', async () => {
  await fixture.db('boards').insert({ tenant, board_id: 'board', board_name: 'Board', priority_type: 'itil', sla_policy_id: 'policy' });
  await fixture.db('sla_policies').insert({ tenant, sla_policy_id: 'policy', policy_name: 'Policy' });
  await fixture.db('sla_policy_targets').insert({ tenant, sla_policy_id: 'policy', priority_id: 'legacy' });
  expect((await summariseBoardTypeSwitch(fixture.db, tenant, 'board', 'custom')).sla).toEqual({ state: 'ok', policyName: 'Policy' });
  await fixture.db('sla_policy_targets').where({ tenant }).update({ tenant: otherTenant });
  await fixture.db('priorities').insert({ tenant, priority_id: 'project', item_type: 'project_task', is_from_itil_standard: false });
  await fixture.db('sla_policy_targets').insert({ tenant, sla_policy_id: 'policy', priority_id: 'project' });
  expect((await summariseBoardTypeSwitch(fixture.db, tenant, 'board', 'custom')).sla.state).toBe('no-targets');
});

// A board the tenant does not have is a refusal the caller can act on, and it carries the kind the
// REST board service turns into a 404 (`BoardService.rethrowBoardLifecycleRefusal`); a plain Error
// here came back to an API caller as a 500 with the reason hidden.
it.each([
  ['an update', (boardId: string) => updateBoardCore(fixture.db as any, tenant, { userId }, boardId, { board_name: 'X' } as any)],
  ['a type-switch summary', (boardId: string) => summariseBoardTypeSwitch(fixture.db, tenant, boardId, 'itil')],
])('reports a board this tenant does not have as a not-found refusal from %s', async (_label, call) => {
  await fixture.db('boards').insert({ tenant: otherTenant, board_id: 'foreign', board_name: 'Foreign', category_type: 'custom', priority_type: 'custom' });
  for (const boardId of [randomUUID(), 'foreign']) {
    await expect(call(boardId), boardId).rejects.toMatchObject({
      name: 'BoardLifecycleError',
      code: 'BOARD_LIFECYCLE_REFUSED',
      refusal: 'not_found',
      message: 'Board not found',
    });
  }
});

it.each(['commit', 'rollback'])('publishes the final created/updated row only after %s', async outcome => {
  const mutate = () => withTransaction(fixture.db, async trx => {
    await createBoardRecord(trx, tenant, { userId }, { board_id: 'new', board_name: 'New' }, { seedStatuses: async () => {} });
    expect(published).not.toHaveBeenCalled();
    await updateBoardCore(trx, tenant, { userId }, 'new', { board_name: 'Renamed' } as any);
    expect(published).not.toHaveBeenCalled();
    if (outcome === 'rollback') throw new Error('rollback');
  });
  if (outcome === 'rollback') {
    await expect(mutate()).rejects.toThrow('rollback');
    expect(published).not.toHaveBeenCalled();
    expect(await fixture.db('boards').where({ tenant, board_id: 'new' }).first()).toBeUndefined();
  } else {
    published.mockImplementation(async () => {
      expect((await fixture.db('boards').where({ tenant, board_id: 'new' }).first()).board_name).toBe('Renamed');
    });
    await mutate();
    expect(published).toHaveBeenCalledTimes(2);
    expect(published.mock.calls.map(([event]) => [event.eventType, event.payload.changes.after.board_name, event.payload.changes.after.default_priority_id]))
      .toEqual([['BOARD_CREATED', 'New', 'legacy'], ['BOARD_UPDATED', 'Renamed', 'legacy']]);
  }
});
