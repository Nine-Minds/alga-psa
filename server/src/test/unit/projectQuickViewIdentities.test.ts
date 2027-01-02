import type { Knex } from 'knex';
import { describe, expect, it, vi } from 'vitest';
import { createQuickViewFixtureNames, setupQuickViewIdentities } from '../e2e/helpers/projectQuickViewIdentities';

const hashPassword = vi.hoisted(() => vi.fn(async (_password: string) => `fixture-hash-${hashPassword.mock.calls.length}`));
vi.mock('@alga-psa/core/encryption', () => ({ hashPassword }));

type Row = Record<string, unknown>;
const tenant = 'fixture-tenant';
const existingUser = { tenant, user_id: 'human-reviewer', hashed_password: 'existing-hash', two_factor_enabled: true, is_inactive: false };
const existingReviewClients = [
  { tenant, client_id: 'review-allowed', client_name: 'QuickView3048 Allowed Client' },
  { tenant, client_id: 'review-excluded', client_name: 'QuickView3048 Excluded Client' },
  { tenant, client_id: 'review-saved', client_name: 'QuickView3048 Saved Client' },
  { tenant, client_id: 'review-redacted', client_name: 'QuickView3048 Redacted Saved Client' },
];
const existingMembership = { tenant, user_id: existingUser.user_id, role_id: 'qa-role' };
const permissionNames = [
  'project:read', 'project:update', 'client:read', 'client:update', 'client:delete',
  'contact:read', 'ticket:read', 'ticket:create', 'user:read', 'billing:read',
];

function database() {
  let tables: Record<string, Row[]> = {
    users: [{ ...existingUser }],
    clients: structuredClone(existingReviewClients),
    user_roles: [{ ...existingMembership }],
    sessions: [{ tenant, user_id: existingUser.user_id }],
    permissions: permissionNames.map(permission_id => {
      const [resource, action] = permission_id.split(':');
      return { tenant, permission_id, resource, action, msp: true };
    }),
  };
  const db = {
    async transaction<T>(prepare: (trx: (table: string) => unknown) => Promise<T>) {
      const draft = structuredClone(tables);
      const result = await prepare(table => {
        draft[table] ??= [];
        const rows = draft[table];
        const matches: Array<(row: Row) => boolean> = [];
        const selected = (row: Row) => matches.every(match => match(row));
        const query = {
          where(fields: Row) {
            matches.push(row => Object.entries(fields).every(([key, value]) => row[key] === value));
            return query;
          },
          whereIn(key: string, values: unknown[]) {
            matches.push(row => values.includes(row[key]));
            return query;
          },
          select: async () => rows.filter(selected),
          insert: async (payload: Row | Row[]) => { rows.push(...structuredClone(Array.isArray(payload) ? payload : [payload])); },
          update: async (patch: Row) => { rows.filter(selected).forEach(row => Object.assign(row, patch)); },
          delete: async () => { draft[table] = rows.filter(row => !selected(row)); },
        };
        return query;
      });
      // Match the clients UNIQUE (tenant, client_name) constraint at commit.
      const clientNames = draft.clients.map(row => JSON.stringify([row.tenant, row.client_name]));
      if (new Set(clientNames).size !== clientNames.length) throw new Error('Duplicate client name in tenant');
      tables = draft;
      return result;
    },
  };
  return { db: db as unknown as Knex, rows: (table: string) => tables[table] ?? [] };
}

describe('quick-view browser fixture identities', () => {
  it.each(['success', 'assertion failure'])('revokes only run-owned identities after %s', async (outcome) => {
    hashPassword.mockClear();
    const { db, rows } = database();
    const fixture = await setupQuickViewIdentities(db, tenant, async (trx, identities) => {
      for (const { userId } of Object.values(identities)) {
        await trx('sessions').insert({ tenant, user_id: userId });
        await trx('authorization_bundle_assignments').insert({ tenant, target_type: 'user', target_id: userId });
      }
    });
    const grants = (scenario: keyof typeof fixture.identities) => rows('role_permissions')
      .filter(row => row.role_id === fixture.identities[scenario].roleId).map(row => row.permission_id);
    try {
      const credentialInputs = hashPassword.mock.calls.map(([password]) => password);
      expect(credentialInputs).toHaveLength(6);
      expect(new Set(credentialInputs).size).toBe(credentialInputs.length);
      expect(credentialInputs.every(password => password.length >= 40)).toBe(true);
      expect(rows('users').slice(1).every(row => row.hashed_password !== existingUser.hashed_password)).toBe(true);
      expect(grants('authorized')).toEqual(['project:read', 'client:read', 'client:update', 'contact:read', 'ticket:read', 'ticket:create', 'user:read']);
      expect(grants('redacted')).toEqual(grants('authorized'));
      expect(grants('readonly')).toEqual(['project:read', 'client:read', 'contact:read']);
      expect(grants('noclient')).toEqual(['project:read']);
      expect(grants('maskedProjectClient')).toEqual(['project:read', 'client:read']);
      expect(grants('unrestricted')).toEqual(grants('readonly'));
      const execute = async () => {
        try {
          if (outcome === 'assertion failure') throw new Error('Fixture scenario failed');
        } finally {
          await fixture.cleanup();
        }
      };
      if (outcome === 'assertion failure') await expect(execute()).rejects.toThrow('Fixture scenario failed');
      else await execute();
    } finally {
      // Idempotent cleanup also covers assertions made before execution.
      await fixture.cleanup();
    }
    expect(rows('users').filter(row => row.is_inactive === false)).toEqual([existingUser]);
    expect(rows('user_roles')).toEqual([existingMembership]);
    expect(rows('sessions')).toEqual([{ tenant, user_id: existingUser.user_id }]);
    expect(rows('authorization_bundle_assignments')).toEqual([]);
  });

  it('can seed and rename clients in successive runs while preserving the review fixtures', async () => {
    const { db, rows } = database();

    async function runFixture(run: number) {
      const names = createQuickViewFixtureNames();
      const clientId = `allowed-${run}`;
      const fixture = await setupQuickViewIdentities(db, tenant, async (trx) => {
        await trx('clients').insert([
          { tenant, client_id: clientId, client_name: names.allowedClient },
          { tenant, client_id: `excluded-${run}`, client_name: names.excludedClient },
        ]);
      });
      try {
        for (const client_name of [names.savedClient, names.redactedSavedClient]) {
          await db.transaction(async (trx) => {
            await trx('clients').where({ tenant, client_id: clientId }).update({ client_name });
          });
          expect(rows('clients').find(row => row.client_id === clientId)?.client_name).toBe(client_name);
        }
      } finally {
        await fixture.cleanup();
      }
      return names;
    }

    const first = await runFixture(1);
    const second = await runFixture(2);
    expect(rows('clients')).toEqual([
      ...existingReviewClients,
      { tenant, client_id: 'allowed-1', client_name: first.redactedSavedClient },
      { tenant, client_id: 'excluded-1', client_name: first.excludedClient },
      { tenant, client_id: 'allowed-2', client_name: second.redactedSavedClient },
      { tenant, client_id: 'excluded-2', client_name: second.excludedClient },
    ]);
    expect(rows('users').filter(row => row.is_inactive === false)).toEqual([existingUser]);
  });

  it('rolls back all identities if preparation fails after the inserts', async () => {
    const { db, rows } = database();
    await expect(setupQuickViewIdentities(db, tenant, async (trx, identities) => {
      await trx('sessions').insert({ tenant, user_id: identities.authorized.userId });
      throw new Error('Fixture setup failed');
    })).rejects.toThrow('Fixture setup failed');
    expect(rows('users')).toEqual([existingUser]);
    expect(rows('user_roles')).toEqual([existingMembership]);
    expect(rows('roles')).toEqual([]);
    expect(rows('role_permissions')).toEqual([]);
    expect(rows('sessions')).toEqual([{ tenant, user_id: existingUser.user_id }]);
  });
});
