/** F025/F026/T013: preference actions are owner-only; the owner is the authenticated user. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prefs = vi.hoisted(() => ({
  get: vi.fn(async () => null as any),
  getAllForUser: vi.fn(async () => [] as any[]),
  upsert: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/db/models/userPreferences', () => ({ default: prefs }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_k: unknown, fn: any) => fn({}),
  tenantDb: () => ({}),
}));
vi.mock('@alga-psa/db/models/user', () => ({ default: {} }));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'caller', tenant: 't', user_type: 'internal' }, { tenant: 't' }, ...args),
  withOptionalAuth: (fn: any) => fn,
  getCurrentUser: vi.fn(),
}));
vi.mock('../lib/permissions', () => ({ hasPermission: async () => true }));
vi.mock('../lib/seatPeople', () => ({}));
vi.mock('../lib/avatarUtils', () => ({ getUserAvatarUrl: async () => null }));
vi.mock('../lib/currentUserProjection', () => ({ projectCurrentUserForClient: (u: any) => u }));

import { getUserPreference, getUserPreferencesBatch, setUserPreference } from './userQueryActions';

describe('user preference actions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('takes no userId: reads and writes always address the authenticated user', async () => {

    // Reads share one per-user query (loadAllUserPreferences), keyed by the authenticated user.
    await (getUserPreference as any)('theme');
    expect(prefs.getAllForUser).toHaveBeenCalledWith(expect.anything(), 'caller');
    await (getUserPreferencesBatch as any)(['a', 'b']);
    expect(prefs.getAllForUser).toHaveBeenCalledWith(expect.anything(), 'caller');
    await (setUserPreference as any)('theme', 'dark');
    expect(prefs.upsert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ user_id: 'caller', setting_name: 'theme' }));
  });

  it('a peer user id smuggled in as the first argument is treated as a setting name, never a target', async () => {
    await (setUserPreference as any)('peer-user-id', 'theme', 'evil');
    const row = (prefs.upsert.mock.calls[0] as any[])[1];
    expect(row.user_id).toBe('caller');
    expect(row.setting_name).toBe('peer-user-id');
  });
});
