/**
 * Shared fixture for the extension authorization suites: a migrated database, staff with and without the
 * extension permissions, a client-portal user, a second tenant and an in-memory bundle bucket.
 *
 * Key storage, session-to-user loading and RBAC are real. Suites stub only the session source, the request
 * headers and the bucket (see the `*Mock` factories).
 */
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { vi } from 'vitest';
import { createTestDbConnection } from '../../../../../../server/test-utils/dbConfig';

const caller = { session: null as any, headers: new Headers() };

export const headersMock = () => ({
  headers: async () => caller.headers,
  cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }),
});

export const getSessionMock = () => ({
  getSession: async () => caller.session,
  getSessionWithRevocationCheck: async () => caller.session,
  logSessionRejection: async () => undefined,
});

/** No session at all, optionally with a tenant header the caller made up. */
export function signOut(spoofedTenant?: string) {
  caller.session = null;
  caller.headers = new Headers(spoofedTenant ? { 'x-tenant-id': spoofedTenant } : {});
}

export function signIn(user: TestUser) {
  caller.session = { user: { id: user.userId, tenant: user.tenant, user_type: user.userType, product_code: 'psa' } };
  caller.headers = new Headers();
}

/** The bundle bucket. `calls` records every storage operation, reads included. */
export const bucket = {
  objects: new Map<string, Buffer>(),
  calls: vi.fn(),
  failManifest: false,
  failCopy: false,
  reset() {
    bucket.objects.clear();
    bucket.calls.mockClear();
    bucket.failManifest = false;
    bucket.failCopy = false;
  },
};

async function toBuffer(body: any): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export const s3ClientMock = () => ({
  getBundleBucket: () => 'bundles',
  getS3Client: () => ({
    middlewareStack: { addRelativeTo: () => undefined, remove: () => undefined },
    send: async (command: any) => {
      const operation = command.constructor.name;
      bucket.calls(operation, command.input.Key);
      if (operation === 'DeleteObjectCommand') bucket.objects.delete(command.input.Key);
      if (operation === 'CopyObjectCommand') {
        bucket.objects.set(command.input.Key, bucket.objects.get(command.input.CopySource.replace('bundles/', ''))!);
        if (bucket.failCopy) throw new Error('Fixture ambiguous copy failure');
      }
      return {};
    },
  }),
});

export const bundleStoreMock = () => ({
  createS3BundleStore: () => ({
    headObject: async (key: string) => {
      bucket.calls('head', key);
      return { exists: bucket.objects.has(key) };
    },
    getObjectStream: async (key: string) => {
      bucket.calls('get', key);
      const object = bucket.objects.get(key)!;
      return { stream: Readable.from([object]), contentLength: object.length, eTag: 'etag' };
    },
    putObject: async (key: string, body: any) => {
      bucket.calls('put', key);
      if (bucket.failManifest && key.endsWith('/manifest.json')) throw new Error('Fixture write failure');
      bucket.objects.set(key, await toBuffer(body));
      return { eTag: 'etag' };
    },
  }),
});

export interface TestUser {
  tenant: string;
  userId: string;
  userType: 'internal' | 'client';
}

export interface ExtensionAuthHarness {
  db: Knex;
  tenant: string;
  otherTenant: string;
  otherPublisher: TestUser;
  /** extension:read and extension:write */
  publisher: TestUser;
  /** extension:read only */
  reader: TestUser;
  peer: TestUser;
  /** no extension permission */
  staff: TestUser;
  /** client-portal user whose role even carries both permissions */
  client: TestUser;
}

export async function bootExtensionAuth(): Promise<ExtensionAuthHarness> {
  const db = await createTestDbConnection();
  const { tenant } = await db('tenants').first('tenant');
  const otherTenant = randomUUID();
  await db('tenants').insert({ tenant: otherTenant, client_name: 'Other MSP', email: 'other@example.test' });

  const otherPublisher = { tenant: otherTenant, userType: 'internal' as const, userId: randomUUID() };
  await db('users').insert({
    tenant: otherTenant, user_id: otherPublisher.userId, username: otherPublisher.userId,
    email: 'other-publisher@example.test', first_name: 'Other', last_name: 'Publisher',
    hashed_password: 'fixture', user_type: 'internal', is_inactive: false,
  });
  const otherRole = randomUUID();
  const otherPermission = randomUUID();
  await db('roles').insert({ tenant: otherTenant, role_id: otherRole, role_name: 'Publisher', msp: true, client: false });
  await db('permissions').insert({ tenant: otherTenant, permission_id: otherPermission, resource: 'extension', action: 'write', msp: true, client: false });
  await db('user_roles').insert({ tenant: otherTenant, user_id: otherPublisher.userId, role_id: otherRole });
  await db('role_permissions').insert({ tenant: otherTenant, role_id: otherRole, permission_id: otherPermission });

  const permissionIds: Record<string, string> = {};
  for (const action of ['read', 'write']) {
    const permission = { tenant, resource: 'extension', action };
    const existing = await db('permissions').where(permission).first('permission_id');
    permissionIds[action] = existing?.permission_id ?? randomUUID();
    if (existing) {
      await db('permissions').where(permission).update({ msp: true, client: true });
    } else {
      await db('permissions').insert({ ...permission, permission_id: permissionIds[action], msp: true, client: true });
    }
  }

  async function user(userType: TestUser['userType'], actions: string[]): Promise<TestUser> {
    const userId = randomUUID();
    const roleId = randomUUID();
    await db('users').insert({
      tenant, user_id: userId, username: `ext-${userId}`, email: `${userId}@example.test`,
      first_name: 'Extension', last_name: 'Tester', hashed_password: 'x', user_type: userType, is_inactive: false,
    });
    await db('roles').insert({
      tenant, role_id: roleId, role_name: `Ext ${roleId}`, description: 'extension authorization test',
      msp: userType === 'internal', client: userType === 'client',
    });
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    for (const action of actions) {
      await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionIds[action] });
    }
    return { tenant, userId, userType };
  }

  return {
    db,
    tenant,
    otherTenant,
    otherPublisher,
    publisher: await user('internal', ['read', 'write']),
    reader: await user('internal', ['read']),
    peer: await user('internal', ['write']),
    staff: await user('internal', []),
    client: await user('client', ['read', 'write']),
  };
}

/** Row counts of the shared registry, to prove a refused call wrote nothing. */
export async function registryCounts(db: Knex) {
  const count = async (table: string) => Number((await db(table).count('* as n').first())!.n);
  return { registry: await count('extension_registry'), versions: await count('extension_version') };
}

export const manifest = (name = `ext-${randomUUID()}`) => JSON.stringify({
  name,
  publisher: 'Acme',
  version: '1.0.0',
  runtime: 'wasm-js@1',
  ui: {
    type: 'iframe',
    entry: 'ui/index.html',
    hooks: { appMenu: { label: 'Acme staff' }, clientPortalMenu: { label: 'Acme portal' } },
  },
  api: { endpoints: [] },
  assets: [],
});
