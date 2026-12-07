import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), otherTenant = randomUUID(), userId = randomUUID();
let allowed = true;
const published = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/db', async importOriginal => ({ ...await importOriginal<any>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, hasPermission: async (_user: any, resource: string) => resource !== 'ticket_settings' || allowed }));
vi.mock('@alga-psa/tenancy/server', () => ({ persistTenantOnboardingProgress: vi.fn() }));
vi.mock('@alga-psa/tenancy/actions/tenant-settings-actions/tenantSettingsActions', () => ({ saveTenantOnboardingProgress: vi.fn(), updateTenantOnboardingStatus: vi.fn() }));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword: vi.fn() }));
vi.mock('@alga-psa/core', () => ({ isValidEmail: () => false }));
vi.mock('@alga-psa/clients/actions/clientActions', () => ({ createClient: vi.fn() }));
vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({ createClientContact: vi.fn() }));
vi.mock('@alga-psa/licensing/server', () => ({ getLicenseUsage: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: published }));
vi.mock('@alga-psa/tickets/services/itilStandardsService', () => ({ ItilStandardsService: { handleItilConfiguration: vi.fn() } }));
import { configureTicketing } from '@alga-psa/onboarding/actions/onboarding-actions/onboardingActions';
import { deleteReferenceDataItem } from '@alga-psa/reference-data/actions/referenceDataActions';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));


beforeEach(async () => {
  allowed = true;
  fixture = itilSqliteKnex();
  // SQLite exercises queries and rollback; row-lock syntax belongs to PostgreSQL.
  const query = (fixture.db.client as any)._query;
  const portableQuery = (connection: unknown, statement: any) =>
    query(connection, { ...statement, sql: statement.sql.replace(/ for update\b/gi, '') });
  (fixture.db.client as any)._query = portableQuery;
  (fixture.db.client.constructor as any).prototype._query = portableQuery;
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, category_type text, is_default integer);
    CREATE TABLE categories (tenant text, category_id text, category_name text, board_id text,
      parent_category text, standard_category_id text, is_from_itil_standard integer,
      display_order integer, created_by text, created_at text);
  `);
  await fixture.db('boards').insert([
    { tenant, board_id: 'custom', category_type: 'custom', is_default: true },
    { tenant, board_id: 'itil', category_type: 'itil', is_default: false },
    { tenant: otherTenant, board_id: 'foreign', category_type: 'custom', is_default: false },
    { tenant: otherTenant, board_id: 'custom', category_type: 'itil', is_default: false },
  ]);
  await fixture.db('categories').insert([
    { tenant, category_id: 'own', category_name: 'Own', board_id: 'custom' },
    { tenant, category_id: 'standard', category_name: 'Hardware', board_id: 'itil', standard_category_id: 'hardware' },
    { tenant, category_id: 'child', category_name: 'Printer', board_id: 'itil', parent_category: 'standard', standard_category_id: 'printer' },
    { tenant, category_id: 'boardless', category_name: 'Retained', board_id: null },
    { tenant: otherTenant, category_id: 'foreign-parent', category_name: 'Foreign', board_id: 'custom' },
  ].map(row => ({ parent_category: null, standard_category_id: null, ...row })));
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

const configure = (data: Record<string, unknown> = {}) => configureTicketing(
  { user_id: userId, user_type: 'internal' } as any, { tenant }, {
    boardId: 'custom', boardName: 'Existing', supportEmail: '', priorities: [],
    categories: [{ category_id: 'manual-child', category_name: 'New child', parent_category: 'own' }],
    ...data,
  } as any);

it('T291: category writes need ticket settings permission as well as workspace setup permission', async () => {
  allowed = false;
  expect(await configure()).toMatchObject({ success: false, messageKey: 'features/tickets:errors.settings.updateDenied' });
  expect(await fixture.db('categories').where({ tenant, category_name: 'New child' })).toEqual([]);
});

it.each(['itil', 'missing', 'foreign'])('T292: refuses manual categories on %s and rolls back earlier default changes', async boardId => {
  const before = await fixture.db('boards').select('*');
  expect(await configure({ boardId, isDefaultBoard: true })).toMatchObject({ success: false,
    messageKey: boardId === 'itil' ? 'features/tickets:errors.category.itilBoardOwnsItsSet' : 'features/tickets:errors.category.referenceInvalid' });
  expect(await fixture.db('categories').where({ tenant, category_name: 'New child' })).toEqual([]);
  expect(await fixture.db('boards').select('*')).toEqual(before);
});

it.each(['standard', 'boardless', 'foreign-parent', 'missing'])('T292: refuses parent %s and rolls back preceding categories', async parent => {
  const categories = ['Valid first', { category_id: 'manual-child', category_name: 'New child', parent_category: parent }];
  expect(await configure({ categories })).toMatchObject({ success: false, messageKey: 'features/tickets:errors.category.referenceInvalid' });
  expect(await fixture.db('categories').where({ tenant }).whereIn('category_name', ['Valid first', 'New child'])).toEqual([]);
});

it('T292: accepts a custom-board root and its same-board parent, without changing foreign rows', async () => {
  const foreignBefore = await fixture.db('categories').where({ tenant: otherTenant });
  const result = await configure({ categories: ['New root', { category_id: 'manual-child', category_name: 'New child', parent_category: 'own' }] });
  expect(result.success).toBe(true);
  expect(await fixture.db('categories').where({ tenant, category_name: 'New child' }).first())
    .toMatchObject({ board_id: 'custom', parent_category: 'own', standard_category_id: null, created_by: userId });
  expect(await fixture.db('categories').where({ tenant, category_name: 'New root' }).first())
    .toMatchObject({ board_id: 'custom', parent_category: null });
  expect(await fixture.db('categories').where({ tenant: otherTenant })).toEqual(foreignBefore);
});

it('T292: already imported ITIL categories stay usable without another category write', async () => {
  allowed = false;
  const before = await fixture.db('categories').select('*');
  expect(await configure({ boardId: 'itil', categories: [{ category_id: 'standard', category_name: 'Hardware' }] }))
    .toMatchObject({ success: true });
  expect(await fixture.db('categories').select('*')).toEqual(before);
});

it.each(['standard', 'child'])('T293: standard category %s deletion returns localization metadata and never deletes', async id => {
  const result = await (deleteReferenceDataItem as any)({ user_id: userId }, { tenant }, 'categories', id);
  expect(result).toMatchObject({ success: false, canDelete: false, code: 'VALIDATION_FAILED',
    messageKey: 'features/tickets:errors.category.standardLocked', dependencies: [], alternatives: [] });
  expect(deleteEntityWithValidation).not.toHaveBeenCalled();
  expect(await fixture.db('categories').where({ tenant, category_id: id }).first()).toBeDefined();
});

it('T298: revoked category-delete permission returns localization metadata without deleting', async () => {
  allowed = false;
  const before = await fixture.db('categories').select('*');
  const result = await (deleteReferenceDataItem as any)({ user_id: userId }, { tenant }, 'categories', 'own');
  expect(result).toMatchObject({ success: false, canDelete: false, code: 'PERMISSION_DENIED',
    messageKey: 'features/tickets:errors.category.deleteDenied', dependencies: [], alternatives: [] });
  expect(deleteEntityWithValidation).not.toHaveBeenCalled();
  expect(await fixture.db('categories').select('*')).toEqual(before);
});
