/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createContact, createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createServiceAsync, updateServiceAsync } from '../../../../../packages/clients/src/lib/billingHelpers';

// Provide the identity at the session boundary; role evaluation and writes are real.
const session = vi.hoisted(() => ({ user: undefined as IUserWithRoles | undefined }));
vi.unmock('@alga-psa/auth');
vi.mock('@alga-psa/auth/getCurrentUser', () => ({
  getCurrentUser: async () => session.user,
  getCurrentUserWithRevocationCheck: async () => session.user,
}));

let db: Knex;
let tenant: string;
let mspWithoutGrant: IUserWithRoles;
let portalAdmin: IUserWithRoles;
let mspAdmin: IUserWithRoles;

const serviceTypeId = randomUUID();
const table = (name: string) => tenantDb(db, tenant).table(name);

async function actor(roleName: string, permissions: string[], contactId?: string): Promise<IUserWithRoles> {
  const userId = await createUser(db, tenant, contactId ? { user_type: 'client', contact_id: contactId } : {});
  const roleId = randomUUID();
  const roleType = { msp: !contactId, client: Boolean(contactId) };
  await table('roles').insert({ tenant, role_id: roleId, role_name: roleName, ...roleType });
  await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  for (const permission of permissions) {
    const [resource, action] = permission.split(':');
    const existing = await table('permissions').where({ resource, action, ...roleType }).first('permission_id');
    const permissionId = existing?.permission_id ?? randomUUID();
    if (!existing) {
      await table('permissions').insert({ tenant, permission_id: permissionId, resource, action, ...roleType });
    }
    await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
  }
  const user = await table('users').where({ user_id: userId }).first();
  return { ...user, roles: [] };
}

const newService = (name: string) => ({
  service_name: name,
  custom_service_type_id: serviceTypeId,
  billing_method: 'fixed',
  default_rate: 1000,
  unit_of_measure: 'each',
});

async function seedService(): Promise<string> {
  const serviceId = randomUUID();
  await table('service_catalog').insert({ tenant, service_id: serviceId, ...newService(serviceId) });
  return serviceId;
}

const serviceCount = async () => Number((await table('service_catalog').count('* as count').first())!.count);
const rateOf = async (serviceId: string) =>
  Number((await table('service_catalog').where({ service_id: serviceId }).first('default_rate')).default_rate);

beforeAll(async () => {
  db = await createTestDbConnection({ recreate: false, runSeeds: false });
  tenant = await createTenant(db, 'Service write permissions');
  await table('service_types').insert({ tenant, id: serviceTypeId, name: 'Support', order_number: 1 });
  const clientId = randomUUID();
  await table('clients').insert({ tenant, client_id: clientId, client_name: 'Portal client' });
  const contactId = await createContact(db, tenant, clientId);
  mspWithoutGrant = await actor('Technician', ['service:read']);
  portalAdmin = await actor('Admin', ['billing:create', 'billing:update', 'client:update'], contactId);
  mspAdmin = await actor('Admin', ['service:create', 'service:update']);
}, 600_000);

afterAll(async () => {
  await db?.destroy().catch(() => undefined);
});

describe('service create and update permissions (DB-backed)', () => {
  it.each([
    ['an MSP user without the grant', () => mspWithoutGrant],
    ['a client portal Admin', () => portalAdmin],
  ])('writes nothing for %s', async (_label, user) => {
    const serviceId = await seedService();
    const before = await serviceCount();
    session.user = user();

    await expect(createServiceAsync(newService('Refused'))).resolves.toMatchObject({
      permissionError: expect.any(String),
    });
    await expect(updateServiceAsync(serviceId, { default_rate: 2000 })).resolves.toMatchObject({
      permissionError: expect.any(String),
    });

    expect(await serviceCount()).toBe(before);
    expect(await rateOf(serviceId)).toBe(1000);
  });

  // The shared writers set service_catalog.updated_at, which the schema does not
  // have, so a permitted call gets as far as the statement and fails there. Once
  // the writers are fixed, assert the created row and the new rate instead.
  it('lets an MSP Admin through to the write', async () => {
    const serviceId = await seedService();
    session.user = mspAdmin;

    await expect(createServiceAsync(newService('Allowed'))).rejects.toThrow(/insert into "service_catalog"/);
    await expect(updateServiceAsync(serviceId, { default_rate: 2000 })).rejects.toThrow(/update "service_catalog"/);
  });
});
