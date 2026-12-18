/**
 * Documents on catalog products, against real Postgres and the real local storage provider:
 * who may attach and choose the picture, that clients never reach a product file, that no logo or
 * avatar lookup picks up a product row, and that every product delete removes the link only.
 * The role lookup is stubbed per user; everything else (bundles, SQL scopes, previews) is real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import type { Knex } from 'knex';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import type { IUser } from '@alga-psa/types';
import { runWithTenant, tenantDb } from '@alga-psa/db';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createContact, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { createMockUser, setMockUser, setupCommonMocks } from '../../../test-utils/testMocks';

const env = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/alga-product-documents-it-${process.pid}`;
  process.env.STORAGE_LOCAL_BASE_PATH = dir;
  process.env.STORAGE_DEFAULT_PROVIDER = 'local';
  process.env.STORAGE_LOCAL_MAX_FILE_SIZE = String(10 * 1024 * 1024);
  process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = 'image/*,text/plain,application/pdf';
  return { dir };
});
const ref = vi.hoisted(() => ({ knex: null as any, tenant: '', user: null as any }));

vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: vi.fn(async (...args: Parameters<typeof import('@alga-psa/authorization/rbac').hasPermission>) => {
    const { hasPermission } = await import('@alga-psa/auth');
    return hasPermission(args[0] as IUser, args[1], args[2], args[3]);
  }),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
  requireTenantId: vi.fn(async () => ref.tenant),
}));
vi.mock('server/src/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('server/src/lib/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@/lib/db/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/db')>()),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/user-composition/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/user-composition/actions')>()),
  getCurrentUser: vi.fn(async () => ref.user),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/core/jobRunnerAccessor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/jobRunnerAccessor')>()),
  getJobRunner: vi.fn(async () => ({ scheduleJob: vi.fn(async () => ({ jobId: 'job' })) })),
}));
vi.mock('../../lib/api/controllers/ApiBaseController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/controllers/ApiBaseController')>();
  class Stubbed extends (actual as any).ApiBaseController {
    protected async authenticate(req: any) {
      req.context = { userId: ref.user.user_id, tenant: ref.tenant, user: ref.user, apiKeyId: 'key' };
      return req;
    }
  }
  return { ...actual, ApiBaseController: Stubbed };
});

const HOOK_TIMEOUT = 180_000;
const MANAGER = [
  'document:read', 'document:create', 'document:update', 'document:delete',
  'service:read', 'service:update', 'service:delete', 'client:read', 'client:update', 'billing:read',
];

let db: Knex;
let staffId: string;
let limitedId: string;
let portalId: string;
let clientId: string;
let contactId: string;
let serviceTypeId: string;
let png: Buffer;
let docs: typeof import('@alga-psa/documents/actions');
let generatePreviewsForDocument: typeof import('@alga-psa/documents/lib/documentPreviewGenerator').generatePreviewsForDocument;
let serviceActions: typeof import('@alga-psa/billing/actions/serviceActions');

const t = (name: string) => tenantDb(db, ref.tenant).table(name);
const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(ref.tenant, fn);

function actAs(kind: 'staff' | 'limited' | 'portal', permissions: string[] = MANAGER) {
  const user = kind === 'portal'
    ? createMockUser('client', { user_id: portalId, tenant: ref.tenant, clientId, contact_id: contactId })
    : createMockUser('internal', { user_id: kind === 'staff' ? staffId : limitedId, tenant: ref.tenant });
  const granted = new Set(permissions);
  setMockUser(user, permissions);
  setupCommonMocks({
    tenantId: ref.tenant, userId: user.user_id, user,
    permissionCheck: (_user, resource, action) => granted.has(`${resource}:${action}`),
  });
  ref.user = user;
}

async function makeProduct(name = 'Desk phone', itemKind = 'product'): Promise<string> {
  const id = uuidv4();
  await t('service_catalog').insert({
    tenant: ref.tenant, service_id: id, service_name: `${name} ${id.slice(0, 6)}`, item_kind: itemKind,
    billing_method: 'usage', custom_service_type_id: serviceTypeId, default_rate: 100, unit_of_measure: 'each', is_active: true,
  });
  return id;
}

async function upload(productId: string, name: string, type = 'image/png', body: Buffer = png, options = {}) {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(body)], name, { type }));
  return inTenant(() => docs.uploadDocument(form, { userId: ref.user.user_id, productId, ...options }));
}

/** An attached file with its previews, as it looks once the background job is done. */
async function attach(productId: string, name: string, type?: string, body?: Buffer): Promise<string> {
  const result = await upload(productId, name, type, body);
  if (!('success' in result) || !result.success) throw new Error(JSON.stringify(result));
  await inTenant(() => generatePreviewsForDocument(result.document.document_id)).catch(() => undefined);
  return result.document.document_id;
}

const links = (productId: string) => t('document_associations').where({ entity_type: 'product', entity_id: productId });
const pick = (search: string, includeImages = true) => inTenant(() => serviceActions.searchServiceCatalogForPicker({
  search, item_kinds: ['product'], limit: 10, ...(includeImages ? { include_images: true } : {}),
})) as Promise<{ items: Array<{ service_id: string; image_document_id?: string | null }> }>;

async function rest(method: string, handler: 'listDocuments' | 'removeDocument' | 'setPrimaryImage', path: string, productId: string, body?: unknown) {
  const { ApiProductController } = await import('../../lib/api/controllers/ApiProductController');
  const req = new NextRequest(`http://localhost/api/v1/products/${path}`, {
    method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  (req as any).params = Promise.resolve({ id: productId });
  const res = await new ApiProductController()[handler]()(req);
  return { status: res.status, json: res.status === 204 ? null : await res.json() };
}

async function postDocument(body: object) {
  const { ApiDocumentController } = await import('../../lib/api/controllers/ApiDocumentController');
  const json = JSON.stringify(body);
  const res = await new ApiDocumentController().attach()(new NextRequest('http://localhost/api/v1/documents', {
    method: 'POST', body: json,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(json)), 'x-api-key': 'k' },
  }));
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  ref.knex = db;
  ref.tenant = await createTenant(db, 'Product documents');
  clientId = await createClient(db, ref.tenant, 'Client A');
  contactId = await createContact(db, ref.tenant, clientId);
  staffId = await createUser(db, ref.tenant);
  limitedId = await createUser(db, ref.tenant);
  portalId = await createUser(db, ref.tenant, { user_type: 'client', contact_id: contactId });
  serviceTypeId = uuidv4();
  await t('service_types').insert({
    id: serviceTypeId, tenant: ref.tenant, name: `Hardware ${serviceTypeId.slice(0, 6)}`, order_number: 4242, is_active: true,
  });
  // A folder default that would make uploads client-visible: product files must stay internal regardless.
  await t('document_default_folders').insert({
    tenant: ref.tenant, default_folder_id: uuidv4(), entity_type: 'product', folder_path: '/Products',
    folder_name: 'Products', sort_order: 0, is_client_visible: true,
  });

  const bundleId = uuidv4();
  const revisionId = uuidv4();
  await t('authorization_bundles').insert({
    tenant: ref.tenant, bundle_id: bundleId, bundle_key: 'limited-documents', name: 'Limited documents', is_system: false, status: 'active',
  });
  await t('authorization_bundle_revisions').insert({
    tenant: ref.tenant, revision_id: revisionId, bundle_id: bundleId, revision_number: 1, lifecycle_state: 'published',
  });
  await t('authorization_bundles').where({ bundle_id: bundleId }).update({ published_revision_id: revisionId });
  await t('authorization_bundle_rules').insert({
    tenant: ref.tenant, bundle_id: bundleId, revision_id: revisionId, resource_type: 'document', action: 'read',
    template_key: 'selected_clients', effect: 'narrow', config: JSON.stringify({ selectedClientIds: [clientId] }), position: 0,
  });
  await t('authorization_bundle_assignments').insert({
    tenant: ref.tenant, bundle_id: bundleId, target_type: 'user', target_id: limitedId, status: 'active',
  });

  png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#3366cc' } }).png().toBuffer();
  docs = await import('@alga-psa/documents/actions');
  serviceActions = await import('@alga-psa/billing/actions/serviceActions');
  ({ generatePreviewsForDocument } = await import('@alga-psa/documents/lib/documentPreviewGenerator'));
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy();
  rmSync(env.dir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

beforeEach(() => actAs('staff'));

describe('attaching and choosing the picture', () => {
  it('files an upload under /Products as an internal document, whatever visibility is asked for', async () => {
    const productId = await makeProduct();
    const result = await upload(productId, 'front.png', 'image/png', png, { isClientVisible: true });

    expect(result).toMatchObject({ success: true });
    const [link] = await links(productId);
    const document = await t('documents').where({ document_id: link.document_id }).first();
    expect(document).toMatchObject({ is_client_visible: false, folder_path: '/Products' });
    expect(link.is_entity_logo).toBe(false);
  });

  it('uses the oldest image until one is chosen, and falls back when the choice is detached', async () => {
    const productId = await makeProduct();
    const datasheet = await attach(productId, 'datasheet.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF'));
    const first = await attach(productId, 'first.png');
    const second = await attach(productId, 'second.png');

    expect(await docs.getProductImage(productId)).toEqual({ documentId: first, isMarked: false, canUpdate: true });
    expect(await docs.setProductImage(productId, second)).toEqual({ success: true });
    expect(await docs.getProductImage(productId)).toMatchObject({ documentId: second, isMarked: true });
    expect(await docs.setProductImage(productId, first)).toEqual({ success: true });
    expect(await links(productId).where({ is_entity_logo: true }).pluck('document_id')).toEqual([first]);

    expect(await docs.setProductImage(productId, datasheet)).toHaveProperty('actionError');
    expect(await docs.setProductImage(productId, uuidv4())).toHaveProperty('permissionError');

    expect(await docs.removeDocumentAssociations(productId, 'product', [first])).toEqual({ success: true });
    expect(await docs.getProductImage(productId)).toMatchObject({ documentId: second, isMarked: false });
  });

  it('keeps one choice when two images are chosen at the same moment', async () => {
    const productId = await makeProduct();
    const images = [await attach(productId, 'a.png'), await attach(productId, 'b.png')];
    const results = await Promise.all(images.map((id) => docs.setProductImage(productId, id)));
    expect(results).toEqual([{ success: true }, { success: true }]);
    expect(await links(productId).where({ is_entity_logo: true })).toHaveLength(1);
  });

  it('never offers HEIC or a file without a thumbnail', async () => {
    const productId = await makeProduct();
    const id = await attach(productId, 'photo.png');
    await t('documents').where({ document_id: id }).update({ mime_type: 'image/heic', thumbnail_file_id: null });
    expect(await docs.getProductImage(productId)).toMatchObject({ documentId: null });
    expect(await docs.setProductImage(productId, id)).toHaveProperty('actionError');
  });

  it('refuses a service, a missing product and a product of another tenant', async () => {
    const otherTenant = await createTenant(db, 'Other');
    const foreign = uuidv4();
    const foreignType = uuidv4();
    const other = (name: string) => tenantDb(db, otherTenant).table(name);
    await other('service_types').insert({ id: foreignType, tenant: otherTenant, name: 'Hardware', order_number: 1, is_active: true });
    await other('service_catalog').insert({
      tenant: otherTenant, service_id: foreign, service_name: 'Foreign', item_kind: 'product', billing_method: 'usage',
      custom_service_type_id: foreignType, default_rate: 1, unit_of_measure: 'each',
    });
    for (const id of [await makeProduct('Labour', 'service'), uuidv4(), foreign]) {
      expect(await upload(id, 'x.png')).toHaveProperty('permissionError');
    }
  });

  it('finds products in the association picker', async () => {
    const productId = await makeProduct('Searchable switch');
    await makeProduct('Searchable labour', 'service');
    const found = await docs.searchDocumentAssociationEntities('product', 'Searchable', 1, 10);
    expect(found.options.map((option) => option.value)).toEqual([productId]);
    expect(found.total).toBe(1);
    expect(await docs.getDocumentAssociationEntityTypes('create')).toContain('product');
  });
});

describe('permissions', () => {
  it('without service update a user sees the files but cannot attach, detach or choose', async () => {
    const productId = await makeProduct();
    const imageId = await attach(productId, 'front.png');
    const loose = uuidv4();
    await t('documents').insert({ tenant: ref.tenant, document_id: loose, document_name: 'loose', created_by: staffId, user_id: staffId });
    actAs('staff', MANAGER.filter((permission) => permission !== 'service:update'));

    expect(await docs.getProductImage(productId)).toEqual({ documentId: imageId, isMarked: false, canUpdate: false });
    expect(await upload(productId, 'x.png')).toHaveProperty('permissionError');
    expect(await docs.createDocumentAssociations(productId, 'product', [loose])).toHaveProperty('permissionError');
    expect(await docs.setProductImage(productId, imageId)).toHaveProperty('permissionError');
    expect(await docs.removeDocumentAssociations(productId, 'product', [imageId])).toHaveProperty('permissionError');
    expect(await docs.getDocumentAssociationEntityTypes('create')).not.toContain('product');
    expect((await rest('PUT', 'setPrimaryImage', `${productId}/primary-image`, productId, { document_id: imageId })).status).toBe(403);
    expect((await rest('DELETE', 'removeDocument', `${productId}/documents/${imageId}`, productId)).status).toBe(403);
    expect((await postDocument({
      entity_type: 'product', entity_id: productId, file_name: 'x.png', source: { type: 'base64', content: png.toString('base64') },
    })).status).toBe(403);
    expect(await links(productId)).toHaveLength(1);
  });

  it('without document read the picker works and has no thumbnail', async () => {
    const productId = await makeProduct('No read');
    const imageId = await attach(productId, 'front.png');
    actAs('staff', ['service:read']);

    const { items } = await pick('No read');
    expect(items.map((item) => item.service_id)).toEqual([productId]);
    expect(items[0].image_document_id ?? null).toBeNull();
    expect(await docs.getProductImage(productId)).toHaveProperty('permissionError');
    expect((await byteRoute('thumbnail', imageId)).status).toBe(403);
    expect((await rest('GET', 'listDocuments', `${productId}/documents`, productId)).status).toBe(403);
  });

  it('a user limited to certain clients reads their documents, but no product file', async () => {
    const productId = await makeProduct('Limited');
    const imageId = await attach(productId, 'front.png');
    const clientDocument = uuidv4();
    await t('documents').insert({ tenant: ref.tenant, document_id: clientDocument, document_name: 'theirs', created_by: staffId, user_id: staffId });
    await t('document_associations').insert({
      tenant: ref.tenant, association_id: uuidv4(), document_id: clientDocument, entity_type: 'client', entity_id: clientId,
    });
    actAs('limited');

    const own = await docs.getDocumentsByEntity(clientId, 'client') as { documents: Array<{ document_id: string }> };
    expect(own.documents.map((document) => document.document_id)).toContain(clientDocument);
    const { items } = await pick('Limited');
    expect(items).toHaveLength(1);
    expect(items[0].image_document_id).toBeNull();
    expect(await docs.getDocumentsByEntity(productId, 'product')).toMatchObject({ documents: [], totalCount: 0 });
    expect(await docs.getProductImage(productId)).toMatchObject({ documentId: null });
    expect(await docs.setProductImage(productId, imageId)).toHaveProperty('permissionError');
    expect((await byteRoute('thumbnail', imageId)).status).toBe(404);
    expect((await rest('GET', 'listDocuments', `${productId}/documents`, productId)).json.data).toEqual([]);
  });
});

async function byteRoute(route: 'thumbnail' | 'preview' | 'download' | 'view' | 'portal-file', id: string): Promise<Response> {
  const req = new NextRequest(`http://localhost/x/${id}`);
  const params = Promise.resolve({ documentId: id, fileId: id });
  const { GET } = route === 'thumbnail' ? await import('../../app/api/documents/[documentId]/thumbnail/route')
    : route === 'preview' ? await import('../../app/api/documents/[documentId]/preview/route')
      : route === 'download' ? await import('../../app/api/documents/[documentId]/download/route')
        : route === 'view' ? await import('../../app/api/documents/view/[fileId]/route')
          : await import('../../app/api/client-portal/documents/[documentId]/file/route');
  return inTenant(() => (GET as any)(req, { params })) as Promise<Response>;
}

describe('clients never reach a product file', () => {
  it('refuses the portal user on every route, even when the file is flagged client-visible', async () => {
    const productId = await makeProduct();
    const imageId = await attach(productId, 'front.png');
    await docs.setProductImage(productId, imageId);
    // The worst case: someone switched visibility on from the documents page.
    await t('documents').where({ document_id: imageId }).update({ is_client_visible: true });
    const { file_id: fileId, thumbnail_file_id: thumbnailId, preview_file_id: previewId } =
      await t('documents').where({ document_id: imageId }).first();

    // Staff can open it, so the refusals below are about the portal user and not about a broken fixture.
    expect((await byteRoute('thumbnail', imageId)).status).toBe(200);
    expect((await byteRoute('view', fileId)).status).toBe(200);

    // A portal role with every permission a product route could ask for.
    actAs('portal', MANAGER);
    for (const route of ['thumbnail', 'preview', 'download', 'portal-file'] as const) {
      expect([route, (await byteRoute(route, imageId)).status]).toEqual([route, 404]);
    }
    for (const id of [fileId, thumbnailId, previewId, imageId]) {
      expect([403, 404]).toContain((await byteRoute('view', id)).status);
    }
    expect(await docs.getDocumentsByEntity(productId, 'product')).toMatchObject({ documents: [] });
    expect(await docs.getProductImage(productId)).toHaveProperty('permissionError');
    expect(await docs.searchDocumentAssociationEntities('product', '', 1, 10)).toEqual({ options: [], total: 0 });
    expect(await upload(productId, 'x.png')).toHaveProperty('permissionError');
    expect(await docs.createDocumentAssociations(productId, 'product', [imageId])).toHaveProperty('permissionError');
    expect(await pick('')).toHaveProperty('permissionError');
    const { getClientDocuments } = await import('@alga-psa/client-portal/actions');
    const listed = await inTenant(() => getClientDocuments()) as { documents: Array<{ document_id: string }> };
    expect(listed.documents.map((document) => document.document_id)).not.toContain(imageId);

    ref.user = null;
    expect((await byteRoute('view', fileId)).status).toBe(401);
  });

  it('REST refuses client visibility for a product and stores nothing', async () => {
    const productId = await makeProduct();
    const body = { entity_type: 'product', entity_id: productId, file_name: 'x.png', mime_type: 'image/png', source: { type: 'base64', content: png.toString('base64') } };
    const refused = await postDocument({ ...body, is_client_visible: true });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.json)).toContain('is_client_visible');
    expect(await links(productId)).toHaveLength(0);

    const created = await postDocument(body);
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(created.json.data.is_client_visible).toBe(false);
  });
});

describe('readers of is_entity_logo', () => {
  it('no avatar, logo or branding lookup returns a product picture, even for the same id', async () => {
    const productId = await makeProduct();
    const imageId = await attach(productId, 'front.png');
    await docs.setProductImage(productId, imageId);
    const formatting = await import('@alga-psa/formatting/avatarUtils');
    const composition = await import('@alga-psa/user-composition/lib/avatarUtils');
    for (const type of ['user', 'contact', 'client', 'tenant', 'team'] as const) {
      expect(await formatting.getEntityImageUrl(type, productId, ref.tenant)).toBeNull();
      expect(await composition.getEntityImageUrl(type as never, productId, ref.tenant)).toBeNull();
      expect((await formatting.getEntityImageUrlsBatch(type, [productId], ref.tenant)).get(productId)).toBeNull();
    }
  });
});

describe('quote picker thumbnails', () => {
  it('loads the pictures of a whole page in one query, and none unless asked', async () => {
    const withImage = await makeProduct('Paged phone');
    const imageId = await attach(withImage, 'front.png');
    for (let index = 0; index < 6; index += 1) await attach(await makeProduct('Paged phone'), 'front.png');
    const plain = await makeProduct('Paged phone');

    const imageQueries = async (includeImages: boolean) => {
      const seen: string[] = [];
      const listener = (query: { sql: string }) => { if (query.sql.includes('document_associations')) seen.push(query.sql); };
      db.on('query', listener);
      try { return { ...(await pick('Paged phone', includeImages)), queries: seen }; } finally { db.removeListener('query', listener); }
    };
    const asked = await imageQueries(true);
    expect(asked.items).toHaveLength(8);
    expect(asked.queries).toHaveLength(1);
    expect(asked.items.find((item) => item.service_id === withImage)!.image_document_id).toBe(imageId);
    expect(asked.items.find((item) => item.service_id === plain)!.image_document_id).toBeNull();

    const notAsked = await imageQueries(false);
    expect(notAsked.queries).toHaveLength(0);
    expect(notAsked.items[0]).not.toHaveProperty('image_document_id');
  });
});

describe('REST', () => {
  it('lists, chooses and detaches', async () => {
    const productId = await makeProduct();
    const first = await attach(productId, 'first.png');
    const second = await attach(productId, 'second.png');
    const list = async () => Object.fromEntries((await rest('GET', 'listDocuments', `${productId}/documents`, productId))
      .json.data.map((row: any) => [row.document_id, row.is_product_image]));

    expect(await list()).toEqual({ [first]: true, [second]: false });
    expect((await rest('PUT', 'setPrimaryImage', `${productId}/primary-image`, productId, { document_id: second })).status).toBe(200);
    expect(await list()).toEqual({ [first]: false, [second]: true });
    expect((await rest('PUT', 'setPrimaryImage', `${productId}/primary-image`, productId, { document_id: uuidv4() })).status).toBe(404);
    expect((await rest('PUT', 'setPrimaryImage', `${productId}/primary-image`, productId, {})).status).toBe(400);
    expect((await rest('DELETE', 'removeDocument', `${productId}/documents/${second}`, productId)).status).toBe(204);
    expect((await rest('DELETE', 'removeDocument', `${productId}/documents/${second}`, productId)).status).toBe(404);
    expect(await list()).toEqual({ [first]: true });
    expect(await t('documents').where({ document_id: second })).toHaveLength(1);
    expect((await rest('GET', 'listDocuments', `${uuidv4()}/documents`, uuidv4())).status).toBe(404);

    const textId = await attach(productId, 'notes.txt', 'text/plain', Buffer.from('notes'));
    expect((await rest('PUT', 'setPrimaryImage', `${productId}/primary-image`, productId, { document_id: textId })).status).toBe(400);
  });
});

describe('deleting a product', () => {
  const paths: Array<[string, (id: string) => Promise<unknown>]> = [
    ['Service.delete (catalog screen)', (id) => serviceActions.deleteService(id)],
    ['deleteProductPermanently (products screen)', (id) => serviceActions.deleteProductPermanently(id)],
    ['REST DELETE /products/{id}', async (id) => {
      const { ProductCatalogService } = await import('../../lib/api/services/ProductCatalogService');
      const service = new ProductCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: ref.tenant });
      await service.delete(id, { tenant: ref.tenant, userId: staffId } as never);
    }],
    ['REST DELETE /services/{id}', async (id) => {
      const { ServiceCatalogService } = await import('../../lib/api/services/ServiceCatalogService');
      const service = new ServiceCatalogService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant: ref.tenant });
      await service.delete(id, { tenant: ref.tenant, userId: staffId } as never);
    }],
    ['billingClients deleteService', async (id) => {
      const { deleteService } = await import('@shared/billingClients/services');
      await db.transaction((trx) => deleteService(trx, ref.tenant, id));
    }],
  ];

  it.each(paths)('%s removes the link and leaves the document', async (_name, remove) => {
    const productId = await makeProduct();
    const imageId = await attach(productId, 'front.png');
    await docs.setProductImage(productId, imageId);
    // The same file is also used elsewhere, and another product has its own.
    await t('document_associations').insert({
      tenant: ref.tenant, association_id: uuidv4(), document_id: imageId, entity_type: 'client', entity_id: clientId,
    });
    const neighbour = await makeProduct();
    await attach(neighbour, 'other.png');

    await inTenant(() => remove(productId));

    expect(await t('service_catalog').where({ service_id: productId })).toHaveLength(0);
    expect(await links(productId)).toHaveLength(0);
    const document = await t('documents').where({ document_id: imageId }).first();
    expect(document).toBeDefined();
    expect(await t('external_files').where({ file_id: document.file_id, is_deleted: false })).toHaveLength(1);
    expect(await t('document_associations').where({ document_id: imageId })).toHaveLength(1);
    expect(await links(neighbour)).toHaveLength(1);
  });

  it('a file attached while the product is being deleted leaves no link behind', async () => {
    const productId = await makeProduct();
    const { lockProductForDocuments } = await import('@shared/lib/productDocuments');
    const { deleteService } = await import('@shared/billingClients/services');
    const documentId = await attach(await makeProduct(), 'front.png');
    let deletion: Promise<unknown> = Promise.resolve();
    await db.transaction(async (trx) => {
      expect(await lockProductForDocuments(trx, ref.tenant, productId)).toBe(true);
      deletion = db.transaction((other) => deleteService(other, ref.tenant, productId));
      await tenantDb(trx, ref.tenant).table('document_associations').insert({
        tenant: ref.tenant, association_id: uuidv4(), document_id: documentId, entity_type: 'product', entity_id: productId,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await deletion;
    expect(await links(productId)).toHaveLength(0);
    expect(await upload(productId, 'late.png')).toHaveProperty('permissionError');
  });
});
