import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { itilSqliteKnex, PRIORITY_REFERRER_TABLES_SQL } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), userId = randomUUID(), boardId = randomUUID();
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: 'internal' }, { tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: fixture.db }) }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/tickets/actions/board-actions/boardTicketStatusActions', () => ({ saveBoardTicketStatusesForBoard: vi.fn() }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, ns: string) => {
    const instance = createInstance();
    const pack = JSON.parse(readFileSync(resolve(__dirname, '../../../public/locales/es', `${ns}.json`), 'utf8'));
    await instance.init({ lng: 'es', resources: { es: { [ns]: pack } }, defaultNS: ns, interpolation: { escapeValue: false } });
    return { t: instance.t.bind(instance) };
  },
}));
import { localizeActionError } from '../../../../packages/auth/src/lib/localizeActionError';
import { createBoard, switchBoardType } from '@alga-psa/tickets/actions/board-actions/boardActions';
import { clearSlaIntegrationHooksForTest, registerItilSlaConfigurationHook } from '@alga-psa/tickets/lib/slaIntegrationHooks';

beforeEach(async () => {
  fixture = itilSqliteKnex();
  clearSlaIntegrationHooksForTest();
  registerItilSlaConfigurationHook(async () => ({ created: false }));
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text DEFAULT (lower(hex(randomblob(16)))), board_name text, description text, display_order integer,
      is_default integer, is_inactive integer, category_type text, priority_type text, default_priority_id text,
      default_assigned_to text, default_assigned_team_id text, manager_user_id text, sla_policy_id text,
      inbound_reply_reopen_enabled integer, inbound_reply_reopen_cutoff_hours integer, inbound_reply_reopen_status_id text,
      inbound_reply_ai_ack_suppression_enabled integer, client_portal_visible integer, use_client_default_contact_group integer, is_pinned integer, enable_live_ticket_timer integer);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, item_type text, is_from_itil_standard integer, itil_priority_level integer, order_number integer, color text, created_by text, created_at text, updated_at text);
    CREATE TABLE standard_categories (id text, category_name text, parent_category_uuid text, display_order integer, is_itil_standard integer);
    CREATE TABLE categories (tenant text, category_id text, category_name text, parent_category text, board_id text, standard_category_id text, is_from_itil_standard integer, display_order integer, created_by text, created_at text);
    CREATE TABLE standard_statuses (item_type text, display_order integer, name text);
    CREATE TABLE statuses (tenant text, board_id text, status_id text, status_type text);
    CREATE TABLE tenants (tenant text, product_code text);
    CREATE TABLE ticket_templates (tenant text, template_id text, board_id text, priority_id text);
    CREATE TABLE recurring_ticket_definitions (tenant text, definition_id text, ticket_template_id text, board_id text, priority_id text, overrides text);
    CREATE TABLE recurring_ticket_definition_clients (tenant text, definition_id text, overrides text);
    CREATE TABLE tickets (tenant text, board_id text, priority_id text, is_closed integer);
    CREATE TABLE inbound_ticket_defaults (tenant text, board_id text, priority_id text);
    CREATE TABLE sla_policies (tenant text, sla_policy_id text, policy_name text);
    CREATE TABLE sla_policy_targets (tenant text, sla_policy_id text, priority_id text);
  `);

  fixture.sqlite.exec(PRIORITY_REFERRER_TABLES_SQL);
  fixture.sqlite.exec(`CREATE TABLE standard_priorities (priority_name text, item_type text, itil_priority_level integer, is_itil_standard integer, order_number integer, color text);`);
  await fixture.db('tenants').insert({ tenant, product_code: 'psa' });
  await fixture.db('boards').insert({ tenant, board_id: boardId, board_name: 'Support', category_type: 'custom', priority_type: 'custom' });
});
afterEach(async () => {
  clearSlaIntegrationHooksForTest();
  await fixture.close();
});

it.each([
  ['defaultPriorityMissing', 'itil', null],
  ['defaultPriorityNotTicket', 'itil', { item_type: 'project_task', is_from_itil_standard: true }],
  ['defaultPriorityRequiresItil', 'itil', { item_type: 'ticket', is_from_itil_standard: false }],
  ['defaultPriorityRequiresCustom', 'custom', { item_type: 'ticket', is_from_itil_standard: true }],
] as const)('returns and localizes %s through the real board create action', async (key, kind, priority) => {
  const id = randomUUID();
  if (priority) await fixture.db('priorities').insert({ tenant, priority_id: id, priority_name: 'Routine', ...priority });
  const result = await createBoard({ board_name: 'New board', priority_type: kind, category_type: kind, default_priority_id: id } as any);
  expect(result).toMatchObject({ messageKey: `features/tickets:errors.board.${key}` });
  const translated = await localizeActionError(result) as any;
  expect(translated.actionError).not.toBe((result as any).actionError);
  expect(translated.actionError).not.toContain('{{');
  if (priority) expect(translated.actionError).toContain('Routine');
  expect(await fixture.db('boards').where({ tenant }).count('* as count').first()).toEqual({ count: 1 });
});

it.each(['create', 'switch'])('adopts an existing matching priority on %s without throwing a name collision', async operation => {
  const existingPriorityId = randomUUID();
  await fixture.db('standard_priorities').insert({ priority_name: 'Critical', item_type: 'ticket', itil_priority_level: 1, is_itil_standard: true, order_number: 1, color: '#ff0000' });
  await fixture.db('priorities').insert({ tenant, priority_id: existingPriorityId, priority_name: 'Critical', item_type: 'ticket', is_from_itil_standard: false, itil_priority_level: null, order_number: 1 });
  const result = operation === 'create'
    ? await createBoard({ board_name: 'New board', priority_type: 'itil', category_type: 'itil' } as any)
    : await switchBoardType(boardId, 'itil');
  expect(result).not.toHaveProperty('actionError');
  expect(result).toMatchObject({ priority_type: 'itil', category_type: 'itil' });
  const priorities = await fixture.db('priorities').where({ tenant }).select('priority_id', 'is_from_itil_standard', 'itil_priority_level');
  expect(priorities).toEqual([{ priority_id: existingPriorityId, is_from_itil_standard: true, itil_priority_level: 1 }]);
});

it.each(['create', 'switch'])('returns a localized, actionable name collision on %s for an in-use priority and rolls back', async operation => {
  const usedPriorityId = randomUUID();
  await fixture.db('standard_priorities').insert({ priority_name: 'Critical', item_type: 'ticket', itil_priority_level: 1, is_itil_standard: true, order_number: 1, color: '#ff0000' });
  await fixture.db('priorities').insert({ tenant, priority_id: usedPriorityId, priority_name: 'Critical', item_type: 'ticket', is_from_itil_standard: false });
  await fixture.db('tickets').insert({ tenant, board_id: boardId, priority_id: usedPriorityId, is_closed: 0 });
  const result = operation === 'create'
    ? await createBoard({ board_name: 'New board', priority_type: 'itil', category_type: 'itil' } as any)
    : await switchBoardType(boardId, 'itil');
  expect(result).toMatchObject({ messageKey: 'features/tickets:errors.board.itilPriorityNameCollision', messageParams: { priority: 'Critical' } });
  const translated = await localizeActionError(result) as any;
  expect(translated.actionError).toContain('Critical');
  expect(translated.actionError).toContain('Cambie el nombre');
  expect(translated.actionError).not.toContain('{{');
  expect(await fixture.db('boards').where({ tenant }).select('priority_type')).toEqual([{ priority_type: 'custom' }]);
  expect(await fixture.db('priorities').where({ tenant }).select('priority_id', 'is_from_itil_standard', 'itil_priority_level'))
    .toEqual([{ priority_id: usedPriorityId, is_from_itil_standard: false, itil_priority_level: null }]);
});
