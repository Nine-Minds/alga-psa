import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getAll: vi.fn() }));
vi.mock('react', async (orig) => {
  const actual = await orig<typeof import('react')>();
  // A request-scoped cache for the test: memoise by arguments until reset.
  return { ...actual, cache: <A extends unknown[], R>(fn: (...a: A) => R) => { const m = new Map<string, R>(); return (...a: A) => { const k = JSON.stringify(a); if (!m.has(k)) m.set(k, fn(...a)); return m.get(k)!; }; } };
});
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => async (...a: any[]) => fn({ user_id: 'u1', tenant: 't1' }, { tenant: 't1' }, ...a),
  withOptionalAuth: (fn: any) => async (...a: any[]) => fn({ user_id: 'u1', tenant: 't1' }, { tenant: 't1' }, ...a),
  getCurrentUser: vi.fn(), hasPermission: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {}, tenant: 't1' }),
  withTransaction: (k: unknown, fn: (t: unknown) => unknown) => fn(k),
  tenantDb: () => ({ table: () => ({}) }),
}));
vi.mock('@alga-psa/db/models/user', () => ({ default: {} }));
vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: { getAllForUser: mocks.getAll } }));
vi.mock('@alga-psa/core/logger', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

beforeEach(() => { vi.resetModules(); mocks.getAll.mockReset(); });

it('the theme read and the batch read share one preference query per request', async () => {
  mocks.getAll.mockResolvedValue([
    { setting_name: 'theme', setting_value: '"dark"' },
    { setting_name: 'keyboard_shortcuts', setting_value: '{"a":1}' },
  ]);
  const { getUserPreferencesBatch } = await import('../../../../packages/user-composition/src/actions/userQueryActions');
  const { getThemePreferenceAction } = await import('../../../../packages/user-composition/src/actions/themeActions');
  await expect(getUserPreferencesBatch('u1', ['keyboard_shortcuts'])).resolves.toEqual({ keyboard_shortcuts: { a: 1 } });
  await expect(getThemePreferenceAction()).resolves.toBe('dark');
  expect(mocks.getAll).toHaveBeenCalledTimes(1);
});

it('an unknown or missing theme value is no preference', async () => {
  mocks.getAll.mockResolvedValue([{ setting_name: 'theme', setting_value: '"neon"' }]);
  const { getThemePreferenceAction } = await import('../../../../packages/user-composition/src/actions/themeActions');
  await expect(getThemePreferenceAction()).resolves.toBeNull();
});
