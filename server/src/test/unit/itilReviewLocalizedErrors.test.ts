import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), userId = randomUUID();
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId, user_type: 'internal' }, { tenant }, ...args) }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', async original => ({ ...await original<any>(), createTenantKnex: async () => ({ knex: fixture.db }) }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, ns: string) => {
    const instance = createInstance();
    const pack = JSON.parse(readFileSync(resolve(__dirname, '../../../public/locales/es', `${ns}.json`), 'utf8'));
    await instance.init({ lng: 'es', resources: { es: { [ns]: pack } }, defaultNS: ns, interpolation: { escapeValue: false } });
    return { t: instance.t.bind(instance) };
  },
}));
import { localizeActionError } from '../../../../packages/auth/src/lib/localizeActionError';
import { createInboundTicketDefaults, updateInboundTicketDefaults } from '@alga-psa/integrations/actions/email-actions/inboundTicketDefaultsActions';
import { BoardFieldRuleError, findBoardFieldProblems } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import { ticketActionErrorFrom } from '@alga-psa/tickets/actions/ticketActionErrors';

beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text, default_priority_id text);
    CREATE TABLE priorities (tenant text, priority_id text, priority_name text, item_type text, order_number integer, color text, is_from_itil_standard integer, itil_priority_level integer);
    CREATE TABLE statuses (tenant text, status_id text, board_id text, status_type text);
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer);
    CREATE TABLE inbound_ticket_defaults (tenant text, id text, board_id text, status_id text, priority_id text, client_id text, location_id text);
  `);
  await fixture.db('boards').insert({ tenant, board_id: 'board', board_name: 'Support', priority_type: 'itil' });
  await fixture.db('priorities').insert({ tenant, priority_id: 'priority', priority_name: 'Routine', item_type: 'ticket', is_from_itil_standard: false });
  await fixture.db('priorities').insert({ tenant, priority_id: 'project', priority_name: 'Project', item_type: 'project_task', is_from_itil_standard: false });
  await fixture.db('statuses').insert({ tenant, status_id: 'status', board_id: 'board', status_type: 'ticket' });
  await fixture.db('inbound_ticket_defaults').insert({ tenant, id: 'defaults', board_id: 'board', status_id: 'status', priority_id: 'priority' });
  await fixture.db('categories').insert([
    { tenant, category_id: 'foreign', category_name: 'Hardware', board_id: 'other', parent_category: null },
    { tenant, category_id: 'boardless', category_name: 'Hardware', board_id: null, parent_category: null },
    { tenant, category_id: 'parent', category_name: 'Hardware', board_id: 'board', parent_category: null },
    { tenant, category_id: 'child', category_name: 'Server', board_id: 'board', parent_category: 'parent' },
  ]);
});
afterEach(async () => fixture.close());

it.each(['create', 'update'])('inbound-default %s preserves priority and board names through the localization boundary', async operation => {
  const result = operation === 'create'
    ? await createInboundTicketDefaults({ short_name: 'test', display_name: 'Test', board_id: 'board', status_id: 'status', priority_id: 'priority' })
    : await updateInboundTicketDefaults('defaults', { display_name: 'Renamed' });
  expect(result).toMatchObject({ messageParams: { priority: 'Routine', board: 'Support' } });
  const localized = await localizeActionError(result) as any;
  expect(localized.actionError).toContain('Routine');
  expect(localized.actionError).toContain('Support');
  expect(localized.actionError).not.toContain('{{');
  expect(localized.actionError).not.toBe((result as any).actionError);
});

it.each([
  { categoryId: 'foreign' }, { categoryId: 'boardless' }, { categoryId: 'missing' },
  { categoryId: 'child' }, { subcategoryId: 'child' },
  { categoryId: 'parent', subcategoryId: 'missing' },
  { categoryId: 'parent', subcategoryId: 'foreign' }, { priorityId: 'missing' },
  { priorityId: 'project' }, { boardId: 'missing', categoryId: 'foreign' },
])('localizes a rule refusal through ticketActionErrorFrom: %j', async candidate => {
  const [problem] = await findBoardFieldProblems(fixture.db, tenant, { boardId: 'board', ...candidate });
  const result = ticketActionErrorFrom(new BoardFieldRuleError(problem))!;
  const localized = await localizeActionError(result) as any;
  expect(localized.actionError).not.toBe(problem.message);
  expect(localized.actionError).not.toContain('{{');
  for (const value of Object.values(problem.messageParams ?? {})) expect(localized.actionError).toContain(value);
});
