import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ users: [] as any[], contacts: [] as any[] }));

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => ({}) }));
vi.mock('@alga-psa/db', () => ({
  tenantDb: (_knex: unknown, _tenant: string) => ({
    table: (name: 'users' | 'contacts') => {
      let match: Record<string, unknown> = {};
      const query: any = {
        where: (criteria: Record<string, unknown>) => {
          match = criteria;
          return query;
        },
        first: async () =>
          (name === 'users' ? state.users : state.contacts).find((row) =>
            Object.entries(match).every(([key, value]) => row[key] === value),
          ),
      };
      return query;
    },
  }),
}));

import { loadSessionUser } from './sessionTokenMinting';

const userRow = (overrides: Record<string, unknown>) => ({
  user_id: 'u-1',
  tenant: '11111111-2222-4333-8444-555555555555',
  email: 'u@example.com',
  username: 'u',
  first_name: 'Una',
  last_name: 'User',
  is_inactive: false,
  contact_id: 'contact-1',
  user_type: 'internal',
  ...overrides,
});

describe('loadSessionUser claims', () => {
  beforeEach(() => {
    state.users = [];
    state.contacts = [{ contact_name_id: 'contact-1', client_id: 'client-1' }];
  });

  it('gives an internal user with a contact_id no contactId or clientId claim', async () => {
    state.users = [userRow({ user_type: 'internal' })];
    const user = await loadSessionUser('11111111-2222-4333-8444-555555555555', 'u-1');
    expect(user).toBeDefined();
    expect(user?.contactId).toBeUndefined();
    expect(user?.clientId).toBeUndefined();
  });

  it('gives a client user their contactId and the contact client', async () => {
    state.users = [userRow({ user_type: 'client' })];
    const user = await loadSessionUser('11111111-2222-4333-8444-555555555555', 'u-1');
    expect(user?.contactId).toBe('contact-1');
    expect(user?.clientId).toBe('client-1');
  });
});
