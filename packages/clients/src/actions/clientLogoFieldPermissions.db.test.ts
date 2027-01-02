/**
 * Client logo mutations follow client field permissions through the real
 * authorization kernel, published bundle storage, and entityImageService.
 * Run from the repository root:
 * node scripts/run-workspace-db-tests.mjs ../packages/clients/src/actions/clientLogoFieldPermissions.db.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import knexLib, { type Knex } from 'knex';

const testState = vi.hoisted(() => ({
  trx: null as any,
  tenant: '',
  user: { user_id: '', user_type: 'internal', roles: [] as unknown[] } as Record<string, unknown>,
  permissions: new Set<string>(),
  failAuthorizationLookup: false,
  storageFiles: new Map<string, {
    buffer: Buffer;
    metadata: { original_name: string; mime_type: string; size: number };
  }>(),
  storageCalls: {
    uploads: [] as Array<{ tenant: string; originalName: string; options: Record<string, unknown> }>,
    downloads: [] as Array<{ fileId: string }>,
    deletes: [] as Array<{ fileId: string; deletedById: string }>,
  },
}));

const revalidatePathMock = vi.hoisted(() => vi.fn());

vi.mock('@alga-psa/db', async () => ({
  ...(await vi.importActual<typeof import('@alga-psa/db')>('@alga-psa/db')),
  createTenantKnex: vi.fn(async () => ({ knex: testState.trx, tenant: testState.tenant })),
  // The logo actions write inside one transaction while storage uses its own connection. Here both share
  // the test transaction, which Knex holds while a savepoint is open, so expose the savepoint to both.
  withTransaction: vi.fn(async (_db: unknown, callback: (trx: Knex.Transaction) => Promise<unknown>) => {
    const outer = testState.trx;
    return outer.transaction(async (inner: Knex.Transaction) => {
      testState.trx = inner;
      try {
        return await callback(inner);
      } finally {
        testState.trx = outer;
      }
    });
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  withOptionalAuth: (fn: any) => (...args: unknown[]) => fn(testState.user, { tenant: testState.tenant }, ...args),
  localizeActionError: (value: unknown) => value,
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
  checkMultiplePermissions: vi.fn(async (_user: unknown, checks: Array<{ resource: string; action: string }>) =>
    checks.map((check) => ({ ...check, granted: testState.permissions.has(`${check.resource}:${check.action}`) }))),
  preCheckDeletion: vi.fn(),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) =>
    testState.permissions.has(`${resource}:${action}`)),
}));

vi.mock('@alga-psa/auth/lib/clientBillingProjection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/lib/clientBillingProjection')>()),
  canReadClientBilling: async () => true,
  canWriteClientBilling: async () => true,
  projectClientForSubject: async (_user: unknown, client: unknown) => client,
  projectClientsForSubject: async (_user: unknown, clients: unknown) => clients,
}));

vi.mock('@alga-psa/authorization/clientReadAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/clientReadAuthorization')>();
  return {
    ...actual,
    createClientAccessDecider: async (...args: Parameters<typeof actual.createClientAccessDecider>) => {
      if (testState.failAuthorizationLookup) {
        throw new Error('Authorization policy store unavailable');
      }
      return actual.createClientAccessDecider(...args);
    },
  };
});

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: {
    validateFileUpload: vi.fn(async () => undefined),
    uploadFile: vi.fn(async (
      tenant: string,
      fileInput: Buffer,
      originalName: string,
      options: { mime_type?: string; uploaded_by_id: string } & Record<string, unknown>,
    ) => {
      testState.storageCalls.uploads.push({ tenant, originalName, options });
      const fileId = randomUUID();
      const mimeType = options.mime_type || 'image/png';
      const storagePath = `test-logos/${tenant}/${fileId}/${originalName}`;
      await testState.trx('external_files').insert({
        tenant,
        file_id: fileId,
        file_name: originalName,
        original_name: originalName,
        mime_type: mimeType,
        file_size: fileInput.length,
        storage_path: storagePath,
        uploaded_by_id: options.uploaded_by_id,
      });
      testState.storageFiles.set(fileId, {
        buffer: Buffer.from(fileInput),
        metadata: {
          original_name: originalName,
          mime_type: mimeType,
          size: fileInput.length,
        },
      });
      return {
        file_id: fileId,
        storage_path: storagePath,
        file_name: originalName,
        original_name: originalName,
        mime_type: mimeType,
        file_size: fileInput.length,
      };
    }),
    downloadFile: vi.fn(async (fileId: string) => {
      testState.storageCalls.downloads.push({ fileId });
      const stored = testState.storageFiles.get(fileId);
      if (!stored) {
        throw new Error(`Stored file not found: ${fileId}`);
      }
      return {
        buffer: Buffer.from(stored.buffer),
        metadata: { ...stored.metadata },
      };
    }),
    deleteFile: vi.fn(async (fileId: string, deletedById: string) => {
      testState.storageCalls.deletes.push({ fileId, deletedById });
      await testState.trx('external_files')
        .where({ tenant: testState.tenant, file_id: fileId })
        .update({ is_deleted: true, deleted_by_id: deletedById });
      testState.storageFiles.delete(fileId);
    }),
  },
}));

vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
}));

import {
  deleteClientLogo,
  recropClientLogo,
  uploadClientLogo,
} from './clientActions';
import { getClientById } from './queryActions';
import {
  createInventoryTestTenant,
  getInventoryTestDatabaseConnection,
} from '../../../inventory/src/test-utils/inventoryTestDatabase';

const databaseConnection = getInventoryTestDatabaseConnection();
const SAMPLE_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const VALID_CROP = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };
const UPDATED_CROP = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };

let knex: Knex;
let tenant: string;

beforeAll(async () => {
  knex = knexLib({ client: 'pg', connection: databaseConnection, pool: { min: 1, max: 4 } });
  tenant = await createInventoryTestTenant(knex);
  testState.tenant = tenant;
});

afterAll(async () => {
  await knex?.destroy();
});

beforeEach(async () => {
  testState.trx = await knex.transaction();
  testState.permissions = new Set(['client:read', 'client:update']);
  testState.failAuthorizationLookup = false;
  testState.storageFiles.clear();
  resetCallTrackers();
});

afterEach(async () => {
  await testState.trx?.rollback();
  testState.trx = null;
});

const trx = (): Knex.Transaction => testState.trx;

function resetCallTrackers(): void {
  testState.storageCalls.uploads = [];
  testState.storageCalls.downloads = [];
  testState.storageCalls.deletes = [];
  revalidatePathMock.mockClear();
}

function makeLogoFormData(fileName: string, crop?: typeof VALID_CROP): FormData {
  const formData = new FormData();
  const file = new File([SAMPLE_PNG_BYTES], fileName, { type: 'image/png' });
  formData.append('logo', file);
  if (crop) {
    formData.append('crop', JSON.stringify(crop));
  }
  return formData;
}

async function createInternalUser(): Promise<string> {
  const userId = randomUUID();
  await trx()('users').insert({
    tenant,
    user_id: userId,
    username: `logo-user-${userId}`,
    email: `logo-user-${userId}@example.invalid`,
    hashed_password: 'not-a-login-credential',
    user_type: 'internal',
    first_name: 'Logo',
    last_name: 'Operator',
  });
  testState.user = { user_id: userId, user_type: 'internal', roles: [] };
  return userId;
}

async function createClient(name: string): Promise<string> {
  const clientId = randomUUID();
  await trx()('clients').insert({
    tenant,
    client_id: clientId,
    client_name: name,
    billing_cycle: 'monthly',
    billing_email: `client-${clientId}@example.invalid`,
  });
  return clientId;
}

async function createPortalUserWithContactOnly(clientId: string): Promise<{ userId: string; contactId: string }> {
  const contactId = randomUUID();
  const userId = randomUUID();
  await trx()('contacts').insert({
    tenant,
    contact_name_id: contactId,
    client_id: clientId,
    full_name: 'Portal Contact',
    email: `portal-${contactId}@example.invalid`,
  });
  await trx()('users').insert({
    tenant,
    user_id: userId,
    username: `portal-user-${userId}`,
    email: `portal-user-${userId}@example.invalid`,
    hashed_password: 'not-a-login-credential',
    user_type: 'client',
    contact_id: contactId,
    first_name: 'Portal',
    last_name: 'User',
  });
  return { userId, contactId };
}

async function assignClientFieldRule(
  userId: string,
  action: 'read' | 'update',
  redactedFields: string[],
  selectedClientIds: string[],
): Promise<void> {
  const bundleId = randomUUID();
  const revisionId = randomUUID();
  await trx()('authorization_bundles').insert({
    tenant,
    bundle_id: bundleId,
    bundle_key: `client-logo-perm-${bundleId.slice(0, 8)}`,
    name: 'Client logo field permission rule',
    is_system: false,
    status: 'active',
  });
  await trx()('authorization_bundle_revisions').insert({
    tenant,
    revision_id: revisionId,
    bundle_id: bundleId,
    revision_number: 1,
    lifecycle_state: 'published',
  });
  await trx()('authorization_bundles')
    .where({ tenant, bundle_id: bundleId })
    .update({ published_revision_id: revisionId });
  await trx()('authorization_bundle_rules').insert({
    tenant,
    bundle_id: bundleId,
    revision_id: revisionId,
    resource_type: 'client',
    action,
    template_key: 'selected_clients',
    constraint_key: 'hide_sensitive_fields',
    effect: 'narrow',
    config: JSON.stringify({ redactedFields, selectedClientIds }),
    position: 0,
  });
  await trx()('authorization_bundle_assignments').insert({
    tenant,
    bundle_id: bundleId,
    target_type: 'user',
    target_id: userId,
    status: 'active',
  });
}

async function snapshotLogoRows(clientId: string) {
  const associations = await trx()('document_associations')
    .where({ tenant, entity_id: clientId, entity_type: 'client' })
    .orderBy('association_id');
  const documentIds = associations.map((row: any) => row.document_id);
  const documents = documentIds.length > 0
    ? await trx()('documents')
        .where({ tenant })
        .whereIn('document_id', documentIds)
        .orderBy('document_id')
    : [];
  return { associations, documents };
}

async function seedClientLogos(clientId: string): Promise<{ imageUrl: string; wideImageUrl: string }> {
  const seeded = await uploadClientLogo(clientId, makeLogoFormData('initial-wordmark.png', VALID_CROP));
  expect(seeded.success).toBe(true);
  expect(seeded.imageUrl).toContain('/api/documents/view/');
  expect(seeded.wideImageUrl).toContain('/api/documents/view/');
  resetCallTrackers();
  return {
    imageUrl: seeded.imageUrl!,
    wideImageUrl: seeded.wideImageUrl!,
  };
}

type LogoOperation = 'upload' | 'recrop' | 'delete';

async function runLogoOperation(clientId: string, operation: LogoOperation) {
  switch (operation) {
    case 'upload':
      return uploadClientLogo(clientId, makeLogoFormData('replacement-wordmark.png', UPDATED_CROP));
    case 'recrop':
      return recropClientLogo(clientId, UPDATED_CROP);
    case 'delete':
      return deleteClientLogo(clientId);
  }
}

describe('client logo mutations enforce client field permissions', () => {
  const restrictionMatrix: Array<{
    label: string;
    action: 'read' | 'update';
    restrictedField: string;
  }> = [
    { label: 'read-hidden square logo', action: 'read', restrictedField: 'logoUrl' },
    { label: 'read-hidden wide logo', action: 'read', restrictedField: 'logoWideUrl' },
    { label: 'update-restricted square logo', action: 'update', restrictedField: 'logoUrl' },
    { label: 'update-restricted wide logo', action: 'update', restrictedField: 'logoWideUrl' },
  ];

  const operations: LogoOperation[] = ['upload', 'recrop', 'delete'];

  for (const restriction of restrictionMatrix) {
    for (const operation of operations) {
      it(`keeps the stored logo on ${operation} when the user has ${restriction.label}`, async () => {
        const userId = await createInternalUser();
        const clientId = await createClient(`Restricted ${restriction.label} ${operation}`);
        const seeded = await seedClientLogos(clientId);
        const before = await snapshotLogoRows(clientId);
        await assignClientFieldRule(userId, restriction.action, [restriction.restrictedField], [clientId]);

        const result = await runLogoOperation(clientId, operation);

        expect(result.success).toBe(false);
        expect(result).not.toHaveProperty('imageUrl');
        expect(result).not.toHaveProperty('wideImageUrl');
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain('/api/documents/view/');
        expect(serialized).not.toContain(seeded.imageUrl);
        expect(serialized).not.toContain(seeded.wideImageUrl);
        expect(serialized).not.toContain(restriction.restrictedField);

        const after = await snapshotLogoRows(clientId);
        expect(after).toEqual(before);
        expect(testState.storageCalls.uploads).toHaveLength(0);
        expect(testState.storageCalls.deletes).toHaveLength(0);
        expect(testState.storageCalls.downloads).toHaveLength(0);
        expect(revalidatePathMock).not.toHaveBeenCalled();
      });
    }
  }

  it('persists upload with crop, recrop, upload without crop, and delete when permitted', async () => {
    await createInternalUser();
    const clientId = await createClient('Allowed Logo Client');

    const uploadedWithCrop = await uploadClientLogo(clientId, makeLogoFormData('wordmark.png', VALID_CROP));
    expect(uploadedWithCrop.success).toBe(true);
    expect(uploadedWithCrop.imageUrl).toContain('/api/documents/view/');
    expect(uploadedWithCrop.wideImageUrl).toContain('/api/documents/view/');
    const afterCropUpload = await getClientById(clientId);
    expect(afterCropUpload?.logoUrl).toBe(uploadedWithCrop.imageUrl);
    expect(afterCropUpload?.logoWideUrl).toBe(uploadedWithCrop.wideImageUrl);

    const recropped = await recropClientLogo(clientId, UPDATED_CROP);
    expect(recropped.success).toBe(true);
    expect(recropped.imageUrl).toContain('/api/documents/view/');
    expect(recropped.imageUrl).not.toBe(uploadedWithCrop.imageUrl);
    const afterRecrop = await getClientById(clientId);
    expect(afterRecrop?.logoUrl).toBe(recropped.imageUrl);
    expect(afterRecrop?.logoWideUrl).toBe(uploadedWithCrop.wideImageUrl);

    const uploadedSquareOnly = await uploadClientLogo(clientId, makeLogoFormData('square-only.png'));
    expect(uploadedSquareOnly.success).toBe(true);
    expect(uploadedSquareOnly.imageUrl).toContain('/api/documents/view/');
    expect(uploadedSquareOnly.wideImageUrl).toBeNull();
    const afterSquareUpload = await getClientById(clientId);
    expect(afterSquareUpload?.logoUrl).toBe(uploadedSquareOnly.imageUrl);
    expect(afterSquareUpload?.logoWideUrl).toBeNull();

    const deleted = await deleteClientLogo(clientId);
    expect(deleted.success).toBe(true);
    const afterDelete = await getClientById(clientId);
    expect(afterDelete?.logoUrl).toBeNull();
    expect(afterDelete?.logoWideUrl).toBeNull();
  });

  it('allows logo changes when only client_name is write-restricted', async () => {
    const userId = await createInternalUser();
    const clientId = await createClient('Name Restricted Client');
    await assignClientFieldRule(userId, 'update', ['client_name'], [clientId]);

    const uploaded = await uploadClientLogo(clientId, makeLogoFormData('name-restricted.png', VALID_CROP));
    expect(uploaded.success).toBe(true);
    expect(uploaded.imageUrl).toContain('/api/documents/view/');
    expect(uploaded.wideImageUrl).toContain('/api/documents/view/');

    const recropped = await recropClientLogo(clientId, UPDATED_CROP);
    expect(recropped.success).toBe(true);
    expect(recropped.imageUrl).toContain('/api/documents/view/');

    const deleted = await deleteClientLogo(clientId);
    expect(deleted.success).toBe(true);
    const afterDelete = await getClientById(clientId);
    expect(afterDelete?.logoUrl).toBeNull();
    expect(afterDelete?.logoWideUrl).toBeNull();
  });

  it('allows a portal user carrying only contact_id to edit their own client logo and refuses another client', async () => {
    await createInternalUser();
    const ownClientId = await createClient('Portal Own Client');
    const otherClientId = await createClient('Portal Other Client');
    const otherSeeded = await seedClientLogos(otherClientId);
    const otherBefore = await snapshotLogoRows(otherClientId);

    const portal = await createPortalUserWithContactOnly(ownClientId);
    testState.user = {
      user_id: portal.userId,
      user_type: 'client',
      contact_id: portal.contactId,
      roles: [],
    };

    const uploaded = await uploadClientLogo(ownClientId, makeLogoFormData('portal-logo.png', VALID_CROP));
    expect(uploaded.success).toBe(true);
    expect(uploaded.imageUrl).toContain('/api/documents/view/');
    expect(uploaded.wideImageUrl).toContain('/api/documents/view/');

    const recropped = await recropClientLogo(ownClientId, UPDATED_CROP);
    expect(recropped.success).toBe(true);
    expect(recropped.imageUrl).toContain('/api/documents/view/');

    const reloadedOwn = await getClientById(ownClientId);
    expect(reloadedOwn?.logoUrl).toBe(recropped.imageUrl);
    expect(reloadedOwn?.logoWideUrl).toBe(uploaded.wideImageUrl);

    const deleted = await deleteClientLogo(ownClientId);
    expect(deleted.success).toBe(true);
    const afterOwnDelete = await getClientById(ownClientId);
    expect(afterOwnDelete?.logoUrl).toBeNull();
    expect(afterOwnDelete?.logoWideUrl).toBeNull();

    resetCallTrackers();
    for (const operation of operations) {
      const refused = await runLogoOperation(otherClientId, operation);
      expect(refused.success).toBe(false);
      expect(refused).not.toHaveProperty('imageUrl');
      expect(refused).not.toHaveProperty('wideImageUrl');
      const serialized = JSON.stringify(refused);
      expect(serialized).not.toContain('/api/documents/view/');
      expect(serialized).not.toContain(otherSeeded.imageUrl);
      expect(serialized).not.toContain(otherSeeded.wideImageUrl);
    }

    const otherAfter = await snapshotLogoRows(otherClientId);
    expect(otherAfter).toEqual(otherBefore);
    expect(testState.storageCalls.uploads).toHaveLength(0);
    expect(testState.storageCalls.deletes).toHaveLength(0);
    expect(testState.storageCalls.downloads).toHaveLength(0);
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('refuses logo mutations and writes nothing when authorization lookup fails', async () => {
    await createInternalUser();
    const clientId = await createClient('Lookup Failure Client');
    const seeded = await seedClientLogos(clientId);
    const before = await snapshotLogoRows(clientId);
    testState.failAuthorizationLookup = true;

    for (const operation of operations) {
      const result = await runLogoOperation(clientId, operation);
      expect(result.success).toBe(false);
      expect(result).not.toHaveProperty('imageUrl');
      expect(result).not.toHaveProperty('wideImageUrl');
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('/api/documents/view/');
      expect(serialized).not.toContain(seeded.imageUrl);
      expect(serialized).not.toContain(seeded.wideImageUrl);
    }

    const after = await snapshotLogoRows(clientId);
    expect(after).toEqual(before);
    expect(testState.storageCalls.uploads).toHaveLength(0);
    expect(testState.storageCalls.deletes).toHaveLength(0);
    expect(testState.storageCalls.downloads).toHaveLength(0);
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });
});
