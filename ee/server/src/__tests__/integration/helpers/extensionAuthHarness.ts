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
import * as zlib from 'node:zlib';
import { Header } from 'tar';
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
  /** Makes every existence check fail the way an unreachable storage does. */
  headFails: false,
  /** Failures injected after a canonical write, to exercise compensation. */
  failManifest: false,
  failCopy: false,
  reset() {
    bucket.objects.clear();
    bucket.calls.mockClear();
    bucket.headFails = false;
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
      if (bucket.headFails) throw Object.assign(new Error('storage unavailable'), { httpStatusCode: 503 });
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
  /** extension:read and extension:write */
  publisher: TestUser;
  /** extension:read only */
  reader: TestUser;
  /** extension:write only, a second publisher in the same tenant */
  peer: TestUser;
  /** no extension permission */
  staff: TestUser;
  /** client-portal user whose role even carries both permissions */
  client: TestUser;
  /** extension:read and extension:write in the other tenant */
  otherPublisher: TestUser;
}

export async function bootExtensionAuth(): Promise<ExtensionAuthHarness> {
  const db = await createTestDbConnection();
  const { tenant } = await db('tenants').first('tenant');
  const otherTenant = randomUUID();
  await db('tenants').insert({ tenant: otherTenant, client_name: 'Other MSP', email: 'other@example.test' });

  const permissionIds: Record<string, string> = {};
  for (const owner of [tenant, otherTenant]) {
    for (const action of ['read', 'write']) {
      const permission = { tenant: owner, resource: 'extension', action };
      const existing = await db('permissions').where(permission).first('permission_id');
      const permissionId = existing?.permission_id ?? randomUUID();
      permissionIds[`${owner}:${action}`] = permissionId;
      if (existing) {
        await db('permissions').where(permission).update({ msp: true, client: true });
      } else {
        await db('permissions').insert({ ...permission, permission_id: permissionId, msp: true, client: true });
      }
    }
  }

  async function user(userType: TestUser['userType'], actions: string[], inTenant = tenant): Promise<TestUser> {
    const userId = randomUUID();
    const roleId = randomUUID();
    await db('users').insert({
      tenant: inTenant, user_id: userId, username: `ext-${userId}`, email: `${userId}@example.test`,
      first_name: 'Extension', last_name: 'Tester', hashed_password: 'x', user_type: userType, is_inactive: false,
    });
    await db('roles').insert({
      tenant: inTenant, role_id: roleId, role_name: `Ext ${roleId}`, description: 'extension authorization test',
      msp: userType === 'internal', client: userType === 'client',
    });
    await db('user_roles').insert({ tenant: inTenant, user_id: userId, role_id: roleId });
    for (const action of actions) {
      await db('role_permissions').insert({
        tenant: inTenant, role_id: roleId, permission_id: permissionIds[`${inTenant}:${action}`],
      });
    }
    return { tenant: inTenant, userId, userType };
  }

  return {
    db,
    tenant,
    otherTenant,
    publisher: await user('internal', ['read', 'write']),
    reader: await user('internal', ['read']),
    peer: await user('internal', ['write']),
    staff: await user('internal', []),
    client: await user('client', ['read', 'write']),
    otherPublisher: await user('internal', ['read', 'write'], otherTenant),
  };
}

/** Row counts of the shared registry, to prove a refused call wrote nothing. */
export async function registryCounts(db: Knex) {
  const count = async (table: string) => Number((await db(table).count('* as n').first())!.n);
  return { registry: await count('extension_registry'), versions: await count('extension_version') };
}

/** An entry with one version and bundle row, installed by `installers`. `owner: null` is an entry from before ownership. */
export async function seedEntry(db: Knex, entry: {
  owner: string | null; name?: string; publisher?: string; version?: string; hash?: string;
  installers?: Array<string | { tenant: string; enabled: boolean }>;
}) {
  const { owner, name = `ext-${randomUUID()}`, publisher = 'Acme', version = '1.0.0', hash = 'a'.repeat(64) } = entry;
  const registryId = randomUUID();
  await db('extension_registry').insert({ id: registryId, publisher, name, owner_tenant_id: owner });
  const versionId = await seedVersion(db, registryId, version, hash);
  for (const installer of entry.installers ?? []) {
    const { tenant, enabled } = typeof installer === 'string' ? { tenant: installer, enabled: true } : installer;
    await db('tenant_extension_install').insert({
      id: randomUUID(), tenant_id: tenant, registry_id: registryId, version_id: versionId, is_enabled: enabled,
      status: enabled ? 'enabled' : 'disabled',
    });
  }
  return { registryId, versionId, name, publisher, version, hash };
}

export async function seedVersion(db: Knex, registryId: string, version: string, hash: string) {
  const versionId = randomUUID();
  await db('extension_version').insert({
    id: versionId, registry_id: registryId, version, runtime: 'wasm-js@1', main_entry: 'main',
  });
  await db('extension_bundle').insert({ id: randomUUID(), version_id: versionId, content_hash: `sha256:${hash}` });
  return versionId;
}

/** Where the runtime loads a tenant's copy of a package from. */
export const packageKey = (tenant: string, registryId: string, hash: string) =>
  `tenants/${tenant}/extensions/${registryId}/sha256/${hash}/bundle.tar.zst`;

export const stagingKey = (tenant: string) => `tenants/${tenant}/_staging/${randomUUID()}/bundle.tar.zst`;

/** Keys that name nothing `tenant` may finalize or abort: another tenant's, near misses and traversal. */
export const foreignKeys = (tenant: string, otherTenant: string) => [
  stagingKey(otherTenant),
  `sha256/_staging/${randomUUID()}/bundle.tar.zst`,
  `tenants/${tenant}/_staging/not-a-uuid/bundle.tar.zst`,
  `tenants/${tenant}/_staging/${randomUUID()}/other.tar.zst`,
  `tenants/${tenant}/_staging/../../${otherTenant}/_staging/${randomUUID()}/bundle.tar.zst`,
  `x/${stagingKey(tenant)}`,
  `tenants/${otherTenant}/extensions/${randomUUID()}/sha256/${'a'.repeat(64)}/bundle.tar.zst`,
];

/** `overrides` with an undefined value leaves that field out of the manifest. */
export const manifest = (name = `ext-${randomUUID()}`, overrides: { version?: string; publisher?: string } = {}) => JSON.stringify({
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
  ...overrides,
});

const compress = (zlib as typeof zlib & { zstdCompressSync: (data: Buffer) => Buffer }).zstdCompressSync;

/** A real `.tar.zst` holding the manifest and, optionally, a second file that sets the bytes apart. */
export function bundleArchive(manifestJson = manifest(), extra?: string): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, content] of [['manifest.json', manifestJson], ...(extra ? [['notes.txt', extra]] : [])]) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    new Header({ path, type: 'File', mode: 0o644, size: data.length }).encode(header);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return compress(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
