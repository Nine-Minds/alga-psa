/**
 * Deleting a single standard category keeps its identity, the way deleting its board does.
 *
 * Every ITIL board owns its own copy of each standard category (D9), and a selection that spans
 * boards is matched through the standard identity (R9). A board delete journals that identity
 * before dropping its copies, so a boardless saved selection naming one board's copy still matches
 * the other boards' copies. A single delete has to do the same, or the selection silently stops
 * matching: two ITIL boards created after deployment, a saved cross-board selection holding the
 * first board's copy, that board switched to custom, its now-unused copy deleted.
 *
 * Every delete — the one in settings (with its cascade), the REST one and the generic
 * reference-data one behind the onboarding wizard's category table — goes through the shared
 * `retainStandardCategoryIdentities`, so this exercises the real path on each side and then the
 * real matching layer, not another copy of the loop.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachRetainedCategoryFilterIds,
  retainStandardCategoryIdentities,
} from '@alga-psa/shared/lib/tickets/boardFieldRules';
import {
  matchesStandardCategoryFilter,
  standardCategoryFilterOptions,
} from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import { itilSqliteKnex } from '../../../../shared/test-utils/itilSqliteKnex';

let fixture: ReturnType<typeof itilSqliteKnex>;
const tenant = randomUUID(), foreignTenant = randomUUID(), userId = randomUUID();
const standard = randomUUID();
const boards = { switched: randomUUID(), itil: randomUUID() };
const copies = { switched: randomUUID(), itil: randomUUID(), foreign: randomUUID() };

vi.mock('@alga-psa/auth', async original => ({
  ...await original<any>(),
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: userId }, { tenant }, ...args),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<any>(),
  createTenantKnex: async () => ({ knex: fixture.db }),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn() }));
vi.mock('@alga-psa/core/server', () => ({
  deleteEntityWithValidation: async (_entity: string, _id: string, db: any, tenantId: string, run: any) => {
    await db.transaction((trx: any) => run(trx, tenantId));
    return { deleted: true, dependencies: [], alternatives: [] };
  },
}));

beforeEach(async () => {
  fixture = itilSqliteKnex();
  fixture.sqlite.exec(`
    CREATE TABLE boards (tenant text, board_id text, board_name text, category_type text, priority_type text);
    CREATE TABLE categories (tenant text, category_id text, category_name text, display_order integer,
      board_id text, parent_category text, standard_category_id text, is_from_itil_standard integer);
    CREATE TABLE itil_category_remap (tenant text, remap_id text, kind text, board_id text,
      old_category_id text, standard_category_id text, new_category_id text, old_parent_category text);
    CREATE TABLE tickets (tenant text, ticket_id text, board_id text, category_id text, subcategory_id text);
  `);
  await fixture.db('boards').insert([
    // The board that was switched back to its own categories: its copies are now editable.
    { tenant, board_id: boards.switched, board_name: 'Switched', category_type: 'custom', priority_type: 'custom' },
    { tenant, board_id: boards.itil, board_name: 'ITIL', category_type: 'itil', priority_type: 'itil' },
  ]);
  await fixture.db('categories').insert([
    { tenant, category_id: copies.switched, category_name: 'Hardware', board_id: boards.switched, standard_category_id: standard },
    { tenant, category_id: copies.itil, category_name: 'Hardware', board_id: boards.itil, standard_category_id: standard },
    { tenant: foreignTenant, category_id: copies.foreign, category_name: 'Hardware', board_id: boards.switched, standard_category_id: standard },
  ]);
});
afterEach(async () => fixture.close());

/** The saved selection holds the deleted copy's id; does it still reach the surviving copy? */
async function savedSelectionStillMatches(selectedId: string, liveId: string): Promise<boolean> {
  const live = await attachRetainedCategoryFilterIds(
    fixture.db,
    tenant,
    await fixture.db('categories').where({ tenant }).select('*')
  );
  const { aliases, retainedAliases } = standardCategoryFilterOptions(live);
  return matchesStandardCategoryFilter(liveId, [selectedId], aliases, retainedAliases);
}

describe('single standard category delete keeps the identity cross-board filters match on', () => {
  it('the settings delete journals the identity, so a saved selection still matches the other board', async () => {
    const { deleteCategory } = await import('@alga-psa/tickets/actions/ticketCategoryActions');

    expect(await savedSelectionStillMatches(copies.itil, copies.switched)).toBe(true);
    const result = await deleteCategory(copies.switched);
    expect(result).toMatchObject({ success: true, deleted: true });
    expect(await fixture.db('categories').where({ tenant, category_id: copies.switched }).first()).toBeUndefined();

    expect(await fixture.db('itil_category_remap').where({ tenant }).select('kind', 'board_id', 'old_category_id', 'standard_category_id')).toEqual([
      { kind: 'identity', board_id: boards.switched, old_category_id: copies.switched, standard_category_id: standard },
    ]);
    expect(await savedSelectionStillMatches(copies.switched, copies.itil)).toBe(true);
  });

  it('the settings cascade delete keeps the identity of the children it takes with it', async () => {
    const child = randomUUID(), childStandard = randomUUID();
    await fixture.db('categories').insert({
      tenant, category_id: child, category_name: 'Server', board_id: boards.switched,
      parent_category: copies.switched, standard_category_id: childStandard,
    });
    const { deleteCategory } = await import('@alga-psa/tickets/actions/ticketCategoryActions');

    // Without force the subcategory dependency is reported and nothing is deleted or journalled.
    expect(await deleteCategory(copies.switched)).toMatchObject({ canDelete: false, success: false });
    expect(await fixture.db('itil_category_remap').where({ tenant })).toHaveLength(0);

    expect(await deleteCategory(copies.switched, true)).toMatchObject({ success: true, deleted: true });
    expect(await fixture.db('categories').where({ tenant }).pluck('category_id')).toEqual([copies.itil]);
    expect(await fixture.db('itil_category_remap').where({ tenant }).pluck('old_category_id').then(ids => ids.sort()))
      .toEqual([child, copies.switched].sort());
  });

  it('the REST delete journals the identity, so a saved selection still matches the other board', async () => {
    const { CategoryService } = await import('../../lib/api/services/CategoryService');
    const service = new CategoryService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });

    await service.deleteTicketCategory(copies.switched, { tenant, userId } as any);
    expect(await fixture.db('categories').where({ tenant, category_id: copies.switched }).first()).toBeUndefined();

    expect(await fixture.db('itil_category_remap').where({ tenant }).select('kind', 'board_id', 'old_category_id', 'standard_category_id')).toEqual([
      { kind: 'identity', board_id: boards.switched, old_category_id: copies.switched, standard_category_id: standard },
    ]);
    expect(await savedSelectionStillMatches(copies.switched, copies.itil)).toBe(true);
  });

  it('the REST delete still refuses a copy whose board uses the standard set, and journals nothing', async () => {
    const { CategoryService } = await import('../../lib/api/services/CategoryService');
    const service = new CategoryService();
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: fixture.db });

    await expect(service.deleteTicketCategory(copies.itil, { tenant, userId } as any)).rejects.toThrow(/standard ITIL categor/i);
    expect(await fixture.db('itil_category_remap').where({ tenant })).toHaveLength(0);
    expect(await fixture.db('categories').where({ tenant, category_id: copies.itil }).first()).toBeDefined();
  });

  it('the reference-data delete behind the onboarding wizard journals the identity too', async () => {
    const { deleteReferenceDataItem } = await import('@alga-psa/reference-data/actions/referenceDataActions');

    expect(await (deleteReferenceDataItem as any)('categories', copies.switched)).toMatchObject({ success: true, deleted: true });
    expect(await fixture.db('categories').where({ tenant, category_id: copies.switched }).first()).toBeUndefined();

    expect(await fixture.db('itil_category_remap').where({ tenant }).select('kind', 'board_id', 'old_category_id', 'standard_category_id')).toEqual([
      { kind: 'identity', board_id: boards.switched, old_category_id: copies.switched, standard_category_id: standard },
    ]);
    expect(await savedSelectionStillMatches(copies.switched, copies.itil)).toBe(true);
  });

  it('the reference-data delete still refuses a copy whose board uses the standard set, and journals nothing', async () => {
    const { deleteReferenceDataItem } = await import('@alga-psa/reference-data/actions/referenceDataActions');

    expect(await (deleteReferenceDataItem as any)('categories', copies.itil))
      .toMatchObject({ success: false, canDelete: false, code: 'VALIDATION_FAILED' });
    expect(await fixture.db('itil_category_remap').where({ tenant })).toHaveLength(0);
    expect(await fixture.db('categories').where({ tenant, category_id: copies.itil }).first()).toBeDefined();
  });

  it('the shared rule journals a tenant row once, skips a category with no standard link and stays inside the tenant', async () => {
    const own = randomUUID();
    await fixture.db('categories').insert({
      tenant, category_id: own, category_name: 'Own', board_id: boards.switched, standard_category_id: null,
    });

    expect(await retainStandardCategoryIdentities(fixture.db, tenant, [copies.switched, own])).toBe(1);
    // A second pass over the same rows adds nothing: the identity is already journalled.
    expect(await retainStandardCategoryIdentities(fixture.db, tenant, [copies.switched, own])).toBe(0);
    expect(await retainStandardCategoryIdentities(fixture.db, tenant, [])).toBe(0);
    // Another tenant's copy of the same standard category is not this tenant's to journal.
    expect(await retainStandardCategoryIdentities(fixture.db, tenant, [copies.foreign])).toBe(0);
    expect(await fixture.db('itil_category_remap').where({ tenant }).pluck('old_category_id')).toEqual([copies.switched]);
  });
});
