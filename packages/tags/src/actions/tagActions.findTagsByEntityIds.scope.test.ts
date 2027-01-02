import { beforeEach, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ narrowed: false }));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => fn,
  withOptionalAuth: (fn: any) => fn,
}));
vi.mock('../lib/authHelpers', () => ({
  hasPermissionAsync: vi.fn(async () => true),
  throwPermissionErrorAsync: vi.fn(),
}));
vi.mock('../lib/uiHelpers', () => ({ generateEntityColorAsync: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  registerAfterCommit: vi.fn(),
  tenantDb: vi.fn(),
  withTransaction: async (_db: unknown, callback: (trx: object) => Promise<unknown>) => callback({}),
}));
// A narrowed subject reads client A's records only; the scope filters the mapping rows it is applied to.
vi.mock('../lib/clientTagAuthorization', () => ({
  readableClientTagIds: async (_trx: unknown, _tenant: string, _user: unknown, ids: string[]) => ids,
}));
vi.mock('../lib/tagReadScope', () => ({
  resolveTagReadScope: vi.fn(async () =>
    scope.narrowed ? { applyToMappings: (rows: any) => { rows.keep = (r: any) => r.tagged_id.startsWith('a-'); } } : null),
}));
// The model stands in for the DB: it returns the rows, then lets the narrowing callback filter them.
const rows = [
  { mapping_id: 'm1', tag_text: 'tagA', tagged_id: 'a-1', tagged_type: 'client' },
  { mapping_id: 'm2', tag_text: 'tagB', tagged_id: 'b-1', tagged_type: 'client' },
];
const run = (ids: string[], narrow?: (q: any) => void) => {
  const query: any = {};
  narrow?.(query);
  return rows.filter((r) => ids.includes(r.tagged_id) && (!query.keep || query.keep(r)));
};
vi.mock('../models/tagMapping', () => ({
  default: {
    getByEntities: vi.fn(async (_t: unknown, _tenant: string, ids: string[], _type: string, narrow?: (q: any) => void) => run(ids, narrow)),
    getByEntity: vi.fn(async (_t: unknown, _tenant: string, id: string, _type: string, narrow?: (q: any) => void) => run([id], narrow)),
  },
}));

import { findTagsByEntityId, findTagsByEntityIds } from './tagActions';

const user = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' };
const ctx = { tenant: 'tenant-1' };

describe('findTagsByEntityIds / findTagsByEntityId read scope', () => {
  beforeEach(() => { scope.narrowed = false; });

  it('findTagsByEntityIds: a narrowed subject gets only the mappings on records it may read', async () => {
    scope.narrowed = true;
    const tags = await (findTagsByEntityIds as any)(user, ctx, ['a-1', 'b-1'], 'client');
    expect(tags.map((t: any) => t.tagged_id)).toEqual(['a-1']);
  });

  it('findTagsByEntityIds: an unscoped subject gets both', async () => {
    const tags = await (findTagsByEntityIds as any)(user, ctx, ['a-1', 'b-1'], 'client');
    expect(tags.map((t: any) => t.tagged_id)).toEqual(['a-1', 'b-1']);
  });

  it('findTagsByEntityId: a narrowed subject gets [] for the hidden entity', async () => {
    scope.narrowed = true;
    expect(await (findTagsByEntityId as any)(user, ctx, 'b-1', 'client')).toEqual([]);
    expect(await (findTagsByEntityId as any)(user, ctx, 'a-1', 'client')).toHaveLength(1);
  });

  it('findTagsByEntityId: an unscoped subject gets the hidden entity\'s tags', async () => {
    expect(await (findTagsByEntityId as any)(user, ctx, 'b-1', 'client')).toHaveLength(1);
  });
});
