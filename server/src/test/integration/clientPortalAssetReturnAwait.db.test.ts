// @vitest-environment node

import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { AuthContext } from '@alga-psa/auth';
import type { IUserWithRoles } from '@alga-psa/types';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';

const session = vi.hoisted(() => ({
  trx: undefined as Knex.Transaction | undefined,
  user: undefined as IUserWithRoles | undefined,
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: <Args extends unknown[], Result>(
    action: (user: IUserWithRoles, context: AuthContext, ...args: Args) => Promise<Result>,
  ) => (...args: Args) => {
    if (!session.user) throw new Error('Test session is missing');
    return action(session.user, { tenant: session.user.tenant }, ...args);
  },
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => {
    if (!session.trx) throw new Error('Test transaction is missing');
    return { knex: session.trx };
  },
}));

let db: Knex;

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection({ recreate: false, runSeeds: false });
}, 180_000);

afterAll(async () => {
  await db?.destroy();
});

it('returns a visible asset, conceals inaccessible assets and maps a missing contact', async () => {
  const trx = await db.transaction();
  session.trx = trx;
  try {
    const tenant = randomUUID();
    const client = randomUUID();
    const otherClient = randomUUID();
    const contact = randomUUID();
    const visibleAsset = randomUUID();
    const hiddenAsset = randomUUID();
    await trx('tenants').insert({ tenant, client_name: 'Portal test tenant', email: `${tenant}@example.test` });
    await trx('clients').insert([
      { tenant, client_id: client, client_name: 'Visible client' },
      { tenant, client_id: otherClient, client_name: 'Other client' },
    ]);
    await trx('contacts').insert({
      tenant, contact_name_id: contact, client_id: client, full_name: 'Portal contact', email: 'portal@example.test',
    });
    await trx('assets').insert([
      { tenant, asset_id: visibleAsset, asset_tag: 'VISIBLE', client_id: client, asset_type: 'unknown', name: 'Visible asset', status: 'active' },
      { tenant, asset_id: hiddenAsset, asset_tag: 'HIDDEN', client_id: otherClient, asset_type: 'unknown', name: 'Hidden asset', status: 'active' },
    ]);

    session.user = {
      tenant,
      user_id: randomUUID(),
      username: 'portal-contact',
      email: 'portal@example.test',
      is_inactive: false,
      user_type: 'client',
      clientId: client,
      contact_id: contact,
      roles: [],
    };
    const { getClientAssetById } = await import('@alga-psa/client-portal/actions/client-portal-actions/client-assets');

    await expect(getClientAssetById(visibleAsset)).resolves.toMatchObject({
      asset_id: visibleAsset, name: 'Visible asset',
    });
    await expect(getClientAssetById(hiddenAsset)).resolves.toBeNull();
    await expect(getClientAssetById(randomUUID())).resolves.toBeNull();

    session.user = { ...session.user, contact_id: undefined };
    await expect(getClientAssetById(hiddenAsset)).resolves.toEqual({
      permissionError: 'Unauthorized: Contact information not found',
    });
  } finally {
    session.user = undefined;
    session.trx = undefined;
    await trx.rollback();
  }
});
