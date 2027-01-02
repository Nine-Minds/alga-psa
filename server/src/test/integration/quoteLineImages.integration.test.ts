/**
 * The picture on a quote line, against real Postgres and the real local storage provider: which
 * picture a line gets, that it survives everything that later happens to the document and the
 * product, that every copy path carries it, that its file is deleted only when nothing uses it, and
 * what a client can and cannot see of it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Knex } from 'knex';
import sharp from 'sharp';
import { runWithTenant, tenantDb, withTransaction } from '@alga-psa/db';
import { registerJobEnqueuer } from '@alga-psa/core';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createClient, createContact, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { createMockUser, setMockUser, setupCommonMocks } from '../../../test-utils/testMocks';

const env = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/alga-quote-line-images-it-${process.pid}`;
  process.env.STORAGE_LOCAL_BASE_PATH = dir;
  process.env.STORAGE_DEFAULT_PROVIDER = 'local';
  process.env.STORAGE_LOCAL_MAX_FILE_SIZE = String(10 * 1024 * 1024);
  process.env.STORAGE_LOCAL_ALLOWED_MIME_TYPES = 'image/*,text/plain,application/pdf';
  return { dir };
});
const ref = vi.hoisted(() => ({ knex: null as any, tenant: '', user: null as any }));

vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(), publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: vi.fn(async (...args: any[]) => {
    const { hasPermission } = await import('@alga-psa/auth');
    return (hasPermission as any)(...args);
  }),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
  requireTenantId: vi.fn(async () => ref.tenant),
}));
// These import the same functions by subpath; send them through the per-user stubs of testMocks.
vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/withAuth')>()),
  withAuth: (fn: any) => (...args: any[]) => fn(ref.user, { tenant: ref.tenant }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/rbac')>()),
  hasPermission: vi.fn(async (...args: any[]) => {
    const { hasPermission } = await import('@alga-psa/auth');
    return (hasPermission as any)(...args);
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@alga-psa/core/jobRunnerAccessor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/jobRunnerAccessor')>()),
  getJobRunner: vi.fn(async () => ({ scheduleJob: vi.fn(async () => ({ jobId: 'job' })) })),
}));

import { Quote, QuoteItem } from '@alga-psa/billing/models';
import {
  computePublicQuoteFingerprint,
  decideQuote,
  fingerprintPublicQuoteView,
  generatePendingQuoteImagePreviews,
  importOrderedQuote,
  loadPublicQuoteContent,
  loadPublicQuoteImages,
  loadPublicQuoteView,
} from '@alga-psa/billing/services';
import { quoteLineImageOf } from '@shared/lib/quotes/quoteLineImages';
import { QuoteItem as WorkerQuoteItem, Quote as WorkerQuote } from '../../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal';

const HOOK_TIMEOUT = 300_000;
const PERMISSIONS = [
  'document:read', 'document:create', 'document:update', 'document:delete', 'service:read', 'service:update', 'service:delete',
  'billing:read', 'billing:create', 'billing:update', 'billing:delete', 'client:read',
];

let db: Knex;
let staffId: string;
let portalId: string;
let otherPortalId: string;
let clientId: string;
let contactId: string;
let otherClientId: string;
let otherContactId: string;
let serviceTypeId: string;
let docs: typeof import('@alga-psa/documents/actions');
let quotes: typeof import('@alga-psa/billing/actions/quoteActions');
let portal: typeof import('@alga-psa/client-portal/actions/client-portal-actions/client-billing');
let generatePreviews: typeof import('@alga-psa/documents/lib/documentPreviewGenerator').generatePreviewsForDocument;

const t = (name: string) => tenantDb(db, ref.tenant).table(name);
const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(ref.tenant, fn);
const picture = (background: string) =>
  sharp({ create: { width: 600, height: 400, channels: 3, background } }).png().toBuffer();

function actAs(kind: 'staff' | 'portal' | 'otherPortal', permissions: string[] = PERMISSIONS) {
  const user = kind === 'staff'
    ? createMockUser('internal', { user_id: staffId, tenant: ref.tenant })
    : createMockUser('client', {
      user_id: kind === 'portal' ? portalId : otherPortalId, tenant: ref.tenant,
      clientId: kind === 'portal' ? clientId : otherClientId, contact_id: kind === 'portal' ? contactId : otherContactId,
    });
  const granted = new Set(permissions);
  setMockUser(user, permissions);
  setupCommonMocks({
    tenantId: ref.tenant, userId: user.user_id, user,
    permissionCheck: (_user, resource, action) => granted.has(`${resource}:${action}`),
  });
  ref.user = user;
}

async function makeProduct(itemKind = 'product'): Promise<string> {
  const id = randomUUID();
  await t('service_catalog').insert({
    tenant: ref.tenant, service_id: id, service_name: `Switch ${id.slice(0, 6)}`, item_kind: itemKind, sku: id.slice(0, 8),
    description: 'Eight ports', billing_method: 'usage', custom_service_type_id: serviceTypeId, default_rate: 10000,
    cost: 4000, cost_currency: 'USD', unit_of_measure: 'each', is_active: true,
  });
  return id;
}

/** Attaches a file; with previews unless the background job is still to run. `damaged` breaks the stored bytes. */
async function attach(productId: string, background = '#3366cc', { previews = true, damaged = false } = {}): Promise<string> {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(await picture(background))], `secret-supplier-${background}.png`, { type: 'image/png' }));
  const result: any = await inTenant(() => docs.uploadDocument(form, { userId: staffId, productId }));
  if (!result.success) throw new Error(JSON.stringify(result));
  const id = result.document.document_id;
  if (damaged) {
    const { storage_path } = await t('external_files').where({ file_id: result.document.file_id }).first('storage_path');
    writeFileSync(path.join(env.dir, storage_path), 'not a picture');
  }
  if (previews) await inTenant(() => generatePreviews(id));
  return id;
}

const previewOf = async (documentId: string): Promise<string | null> =>
  (await t('documents').where({ document_id: documentId }).first('preview_file_id'))?.preview_file_id ?? null;
const lineOf = (id: string) => t('quote_items').where({ quote_item_id: id }).first();
async function isStored(fileId: string): Promise<boolean> {
  const file = await t('external_files').where({ file_id: fileId }).first('is_deleted', 'storage_path');
  const onDisk = existsSync(path.join(env.dir, file.storage_path));
  expect(onDisk).toBe(!file.is_deleted);
  return onDisk;
}

async function makeQuote(overrides: Record<string, unknown> = {}): Promise<string> {
  const quote = await Quote.create(db, ref.tenant, {
    client_id: clientId, title: 'Network', quote_date: '2026-12-01', valid_until: '2099-01-01', currency_code: 'USD',
    is_template: false, subtotal: 0, discount_total: 0, tax: 0, total_amount: 0, tax_source: 'internal', created_by: staffId, ...overrides,
  } as any);
  return quote.quote_id;
}
const addLine = (quoteId: string, productId: string | null, extra: Record<string, unknown> = {}) =>
  QuoteItem.create(db, ref.tenant, {
    quote_id: quoteId, service_id: productId, description: 'Core switch', quantity: 1, unit_price: 10000,
    is_optional: false, is_selected: true, is_recurring: false, ...extra,
  } as any);

/** How the preview of a document is stored: as it is made today, or in one of the two older ways. */
const PREVIEW_KINDS = ['a preview', 'an older preview without metadata', 'the uploaded file itself'] as const;
type PreviewKind = typeof PREVIEW_KINDS[number];

async function makeOlder(documentId: string, kind: PreviewKind) {
  const document = t('documents').where({ document_id: documentId });
  if (kind === 'the uploaded file itself') await document.clone().update({ preview_file_id: db.ref('file_id') });
  if (kind !== 'a preview') await t('external_files').where({ file_id: await previewOf(documentId) }).update({ metadata: null });
}

/** A product with a picture, on a quote. */
async function quoteWithPicture(kind: PreviewKind = 'a preview') {
  const productId = await makeProduct();
  const documentId = await attach(productId);
  await makeOlder(documentId, kind);
  const quoteId = await makeQuote();
  const line = await addLine(quoteId, productId);
  return { productId, documentId, quoteId, lineId: line.quote_item_id, fileId: line.image_file_id as string };
}
const send = (quoteId: string) => Quote.update(db, ref.tenant, quoteId, { status: 'sent', sent_at: new Date().toISOString() });
const picturesOf = async (quoteId: string) =>
  (await t('quote_items').where({ quote_id: quoteId }).orderBy('display_order')).map((row: any) => row.image_file_id);

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  ref.knex = db;
  registerJobEnqueuer((async () => ({ jobId: randomUUID() })) as any);
  ref.tenant = await createTenant(db, 'Quote line images');
  clientId = await createClient(db, ref.tenant, 'Client A');
  contactId = await createContact(db, ref.tenant, clientId);
  otherClientId = await createClient(db, ref.tenant, 'Client B');
  otherContactId = await createContact(db, ref.tenant, otherClientId);
  staffId = await createUser(db, ref.tenant);
  portalId = await createUser(db, ref.tenant, { user_type: 'client', contact_id: contactId });
  otherPortalId = await createUser(db, ref.tenant, { user_type: 'client', contact_id: otherContactId });
  // The portal's billing check reads the role tables themselves.
  const [roleId, permissionId] = [randomUUID(), randomUUID()];
  await t('roles').insert({ tenant: ref.tenant, role_id: roleId, role_name: 'Portal billing', client: true, msp: false });
  await t('permissions').insert({ tenant: ref.tenant, permission_id: permissionId, resource: 'billing', action: 'read', client: true, msp: false });
  await t('role_permissions').insert({ tenant: ref.tenant, role_id: roleId, permission_id: permissionId });
  await t('user_roles').insert([portalId, otherPortalId].map((user_id) => ({ tenant: ref.tenant, user_id, role_id: roleId })));
  serviceTypeId = randomUUID();
  await t('service_types').insert({ id: serviceTypeId, tenant: ref.tenant, name: `Hardware ${serviceTypeId.slice(0, 6)}`, order_number: 4243, is_active: true });
  await t('next_number').insert({
    tenant: ref.tenant, entity_type: 'QUOTE', last_number: 0, initial_value: 1, prefix: 'Q-', padding_length: 4,
  }).onConflict(['tenant', 'entity_type']).ignore();
  docs = await import('@alga-psa/documents/actions');
  quotes = await import('@alga-psa/billing/actions/quoteActions');
  portal = await import('@alga-psa/client-portal/actions/client-portal-actions/client-billing');
  ({ generatePreviewsForDocument: generatePreviews } = await import('@alga-psa/documents/lib/documentPreviewGenerator'));
}, HOOK_TIMEOUT);

afterAll(async () => {
  await db?.destroy();
  rmSync(env.dir, { recursive: true, force: true });
}, HOOK_TIMEOUT);

beforeEach(() => actAs('staff'));

it('reorders saved quote lines for both editors and only returns cost snapshots with service update', async () => {
  const quoteId = await makeQuote();
  const first = await addLine(quoteId, await makeProduct(), { display_order: 0 });
  const secondProduct = await makeProduct();
  await t('service_catalog').where({ service_id: secondProduct }).update({ cost: 2700, cost_currency: 'EUR' });
  const second = await addLine(quoteId, secondProduct, { display_order: 1 });
  const snapshots = [
    { quote_item_id: first.quote_item_id, cost: 4000, cost_currency: 'USD' },
    { quote_item_id: second.quote_item_id, cost: 2700, cost_currency: 'EUR' },
  ];

  for (const [canUpdateService, lines] of [
    [false, [snapshots[1], snapshots[0]]],
    [true, snapshots],
  ] as const) {
    actAs('staff', PERMISSIONS.filter((permission) => canUpdateService || permission !== 'service:update'));
    const order = lines.map((line) => line.quote_item_id);
    const result = await inTenant(() => quotes.reorderQuoteItems(quoteId, order));
    expect(result).toHaveLength(2);
    if (!Array.isArray(result)) throw new Error('Expected reordered quote items');
    for (const [index, item] of result.entries()) {
      expect(item).toMatchObject({ quote_item_id: order[index], display_order: index });
      if (canUpdateService) {
        expect(item).toMatchObject(lines[index]);
      } else {
        expect(item).not.toHaveProperty('cost');
        expect(item).not.toHaveProperty('cost_currency');
      }
    }

    const persisted = await t('quote_items').where({ quote_id: quoteId }).orderBy('display_order')
      .select('quote_item_id', 'display_order', 'cost', 'cost_currency');
    expect(persisted.map((line) => ({ ...line, cost: Number(line.cost) })))
      .toEqual(lines.map((line, index) => ({ ...line, display_order: index })));
  }
});

describe('which picture a line gets', () => {
  it("takes the product's chosen image, else the oldest, and nothing for a service or a custom line", async () => {
    const productId = await makeProduct();
    const first = await attach(productId, '#111111');
    const second = await attach(productId, '#222222');
    const quoteId = await makeQuote();
    expect(await addLine(quoteId, productId)).toMatchObject({ image_document_id: first, image_file_id: await previewOf(first) });

    expect(await docs.setProductImage(productId, second)).toEqual({ success: true });
    expect(await addLine(quoteId, productId)).toMatchObject({ image_document_id: second, image_file_id: await previewOf(second) });

    for (const id of [await makeProduct('service'), await makeProduct(), null]) {
      expect(await addLine(quoteId, id)).toMatchObject({ image_document_id: null, image_file_id: null });
    }
  });

  it('never accepts an image id from a caller', async () => {
    const { fileId, documentId } = await quoteWithPicture();
    const quoteId = await makeQuote();
    const smuggled = { image_file_id: fileId, image_document_id: documentId };
    const created: any = await quotes.addQuoteItem({
      quote_id: quoteId, description: 'Custom', quantity: 1, unit_price: 1, is_optional: false, is_selected: true, is_recurring: false, ...smuggled,
    } as any);
    expect(created).toMatchObject({ image_document_id: null, image_file_id: null });
    expect(await quotes.updateQuoteItem(created.quote_item_id, smuggled)).toMatchObject({ image_document_id: null, image_file_id: null });
    expect(await QuoteItem.update(db, ref.tenant, created.quote_item_id, smuggled as any)).toMatchObject({ image_document_id: null, image_file_id: null });
    expect(await WorkerQuoteItem.create(db, ref.tenant, {
      quote_id: quoteId, description: 'Custom', quantity: 1, unit_price: 1, is_optional: false, is_selected: true, is_recurring: false, ...smuggled,
    } as any)).toMatchObject({ image_document_id: null, image_file_id: null });
  });

  it('keeps the picture on ordinary edits, and changes it with the product or on request', async () => {
    const { lineId, fileId, productId } = await quoteWithPicture();
    const other = await makeProduct();
    const otherImage = await attach(other, '#00ff00');

    expect(await quotes.updateQuoteItem(lineId, { quantity: 3, description: 'Renamed' })).toMatchObject({ image_file_id: fileId });
    expect(await quotes.updateQuoteItem(lineId, { image_choice: 'none' })).toMatchObject({ image_document_id: null, image_file_id: null });
    expect(await quotes.updateQuoteItem(lineId, { quantity: 4 })).toMatchObject({ image_file_id: null });
    expect(await quotes.updateQuoteItem(lineId, { image_choice: 'product' })).toMatchObject({ image_file_id: fileId });
    expect(await quotes.updateQuoteItem(lineId, { service_id: other })).toMatchObject({
      image_document_id: otherImage, image_file_id: await previewOf(otherImage),
    });
    expect(await addLine(await makeQuote(), productId, { image_choice: 'none' })).toMatchObject({ image_file_id: null });
  });
});

describe.each(PREVIEW_KINDS)('a sent quote keeps its picture (%s)', (kind) => {
  const events: Array<[string, (q: Awaited<ReturnType<typeof quoteWithPicture>>) => Promise<unknown>]> = [
    ['the document is replaced', async ({ documentId }) => {
      const other = await attach(await makeProduct(), '#ff0000');
      const { file_id } = await t('documents').where({ document_id: other }).first('file_id');
      await docs.replaceDocumentFile(documentId, file_id);
      await inTenant(() => generatePreviews(documentId));
      expect(await previewOf(documentId)).not.toBeNull();
    }],
    ['its previews are made again', ({ documentId }) => inTenant(() => generatePreviews(documentId))],
    ['the document is detached', ({ productId, documentId }) => docs.removeDocumentAssociations(productId, 'product', [documentId])],
    ['the document is deleted', async ({ documentId }) => {
      expect(await docs.deleteDocument(documentId, staffId)).toMatchObject({ success: true });
      expect(await t('documents').where({ document_id: documentId })).toHaveLength(0);
    }],
    ['the product is deleted', async ({ productId }) => {
      const { deleteService } = await import('@shared/billingClients/services');
      const deletion = db.transaction((trx) => deleteService(trx, ref.tenant, productId));
      // On a distributed database the foreign key refuses to delete a product that is on a quote.
      const refused = process.env.TEST_DB_BACKEND === 'citus';
      if (refused) await expect(deletion).rejects.toThrow(/quote_items_tenant_service_id/);
      else await deletion;
      expect(await t('service_catalog').where({ service_id: productId })).toHaveLength(refused ? 1 : 0);
    }],
  ];

  it.each(events)('when %s', async (_name, happen) => {
    const quote = await quoteWithPicture(kind);
    await send(quote.quoteId);
    const before = await computePublicQuoteFingerprint(db, ref.tenant, quote.quoteId);

    await happen(quote);

    expect(await lineOf(quote.lineId)).toMatchObject({ image_file_id: quote.fileId });
    expect(await isStored(quote.fileId)).toBe(true);
    const content = await loadPublicQuoteContent(db, ref.tenant, quote.quoteId);
    expect(await loadPublicQuoteImages(db, ref.tenant, content!)).toEqual({ 'item-0': expect.stringMatching(/^data:image\/jpeg;base64,/) });
    expect(await computePublicQuoteFingerprint(db, ref.tenant, quote.quoteId)).toBe(before);
  });
});

describe('the stored file', () => {
  it('is deleted with the last line that uses it, once its document is gone', async () => {
    const { documentId, quoteId, lineId, fileId } = await quoteWithPicture();
    const copy: any = await quotes.duplicateQuote(quoteId);
    await docs.deleteDocument(documentId, staffId);

    await quotes.removeQuoteItem(lineId);
    expect(await isStored(fileId)).toBe(true);
    await t('quote_activities').where({ quote_id: copy.quote_id }).del(); // its history would block the delete
    expect(await quotes.deleteQuote(copy.quote_id)).toMatchObject({ deleted: true });
    expect(await isStored(fileId)).toBe(false);
  });

  it.each(PREVIEW_KINDS)('stays while its document still shows it, and goes when the picture is taken off after that (%s)', async (kind) => {
    const { documentId, lineId, fileId } = await quoteWithPicture(kind);
    await quotes.updateQuoteItem(lineId, { image_choice: 'none' });
    expect(await isStored(fileId)).toBe(true);

    await quotes.updateQuoteItem(lineId, { image_choice: 'product' });
    await docs.deleteDocument(documentId, staffId);
    expect(await isStored(fileId)).toBe(true);
    await quotes.updateQuoteItem(lineId, { image_choice: 'none' });
    expect(await isStored(fileId)).toBe(false);
  });

  it('stays when it is the upload of a document that has since got a preview of its own', async () => {
    const { documentId, lineId, fileId } = await quoteWithPicture('the uploaded file itself');
    await inTenant(() => generatePreviews(documentId));
    expect(await previewOf(documentId)).not.toBe(fileId);
    await quotes.removeQuoteItem(lineId);
    expect(await isStored(fileId)).toBe(true);
  });

  it('is not deleted when the removal of the line is rolled back', async () => {
    const { documentId, lineId, fileId } = await quoteWithPicture();
    await docs.deleteDocument(documentId, staffId);
    await expect(withTransaction(db, async (trx) => {
      await QuoteItem.delete(trx, ref.tenant, lineId);
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    expect(await isStored(fileId)).toBe(true);
  });

  it('survives a document deleted at the moment a line takes its picture, or the line goes without', async () => {
    const productId = await makeProduct();
    const documentId = await attach(productId);
    const fileId = (await previewOf(documentId))!;
    const quoteId = await makeQuote();
    let deletion: Promise<unknown> = Promise.resolve();
    const line = await withTransaction(db, async (trx) => {
      const created = await QuoteItem.create(trx, ref.tenant, {
        quote_id: quoteId, service_id: productId, description: 'Core switch', quantity: 1, unit_price: 1,
        is_optional: false, is_selected: true, is_recurring: false,
      } as any);
      deletion = docs.deleteDocument(documentId, staffId);
      await new Promise((resolve) => setTimeout(resolve, 400));
      return created;
    });
    await deletion;
    expect(line.image_file_id).toBe(fileId);
    expect(await isStored(fileId)).toBe(true);

    // The other order: the file is gone first.
    const gone = await quoteWithPicture();
    await t('external_files').where({ file_id: gone.fileId }).update({ is_deleted: true });
    const copy: any = await quotes.duplicateQuote(gone.quoteId);
    expect(copy.quote_items).toMatchObject([{ image_document_id: null, image_file_id: null }]);
  });
});

describe('every copy carries the picture', () => {
  it('duplicate, template, quote from template and revision, after the document is gone', async () => {
    const { documentId, quoteId, fileId } = await quoteWithPicture();
    await addLine(quoteId, null, { description: 'Custom' });
    await docs.deleteDocument(documentId, staffId);

    const duplicate: any = await quotes.duplicateQuote(quoteId);
    const template: any = await quotes.saveQuoteAsTemplate(quoteId);
    const fromTemplate: any = await quotes.createQuoteFromTemplate(template.quote_id, {
      client_id: clientId, quote_date: '2026-12-01', valid_until: '2099-01-01',
    } as any);
    await send(quoteId);
    const revision: any = await quotes.createQuoteRevision(quoteId);

    for (const copy of [duplicate, template, fromTemplate, revision]) {
      expect(await picturesOf(copy.quote_id)).toEqual([fileId, null]);
    }
  });

  it('an edited template draft takes the current product picture', async () => {
    const { productId, quoteId } = await quoteWithPicture();
    const template: any = await quotes.saveQuoteAsTemplate(quoteId);
    const newer = await attach(productId, '#abcdef');
    await docs.setProductImage(productId, newer);
    const created: any = await quotes.createQuoteFromTemplate(template.quote_id, {
      client_id: clientId, quote_date: '2026-12-01', valid_until: '2099-01-01',
      items: [
        { local_id: 'a', service_id: productId, description: 'Core switch', quantity: 1, unit_price: 1 },
        { local_id: 'b', service_id: productId, description: 'Plain', quantity: 1, unit_price: 1, image_choice: 'none' },
      ],
    } as any);
    expect(await picturesOf(created.quote_id)).toEqual([await previewOf(newer), null]);
  });

  it('"No image" on a template line stays, and a line that never had a picture takes the current one', async () => {
    const hidden = await makeProduct();
    await attach(hidden, '#aa0000');
    const later = await makeProduct();
    const quoteId = await makeQuote();
    const line = await addLine(quoteId, hidden);
    await addLine(quoteId, later, { description: 'Later' });
    await quotes.updateQuoteItem(line.quote_item_id, { image_choice: 'none' });
    const { quote_id: templateId }: any = await quotes.saveQuoteAsTemplate(quoteId);
    const current = await previewOf(await attach(later, '#00aa00'));

    const template: any = await quotes.getQuote(templateId);
    expect(template.quote_items.map((item: any) => Boolean(item.image_hidden))).toEqual([true, false]);
    const input = { client_id: clientId, quote_date: '2026-12-01', valid_until: '2099-01-01' };
    const direct: any = await quotes.createQuoteFromTemplate(templateId, input as any);
    // What the form sends; QuoteForm.test.tsx covers the form itself.
    const onScreen: any = await quotes.createQuoteFromTemplate(templateId, {
      ...input,
      items: template.quote_items.map((item: any) => ({
        local_id: item.quote_item_id, service_id: item.service_id, description: item.description, quantity: 1, unit_price: 1,
        image_choice: item.image_hidden ? 'none' : undefined,
      })),
    } as any);
    for (const copy of [direct, onScreen]) {
      expect(await picturesOf(copy.quote_id)).toEqual([null, current]);
      const [plain] = copy.quote_items;
      expect(plain.image_hidden).toBe(true);
      expect(await quotes.updateQuoteItem(plain.quote_item_id, { image_choice: 'product' }))
        .toMatchObject({ image_hidden: false, image_file_id: expect.any(String) });
    }
    // A duplicate is an exact copy: a line without a picture stays without one.
    const duplicate: any = await quotes.duplicateQuote(quoteId);
    expect(await picturesOf(duplicate.quote_id)).toEqual([null, null]);
    expect(duplicate.quote_items[0].image_hidden).toBe(true);
  });

  it('the workflow copy of the quote model does the same', async () => {
    const { productId, fileId, quoteId } = await quoteWithPicture();
    const target = await makeQuote();
    const base = { quote_id: target, description: 'Core switch', quantity: 1, unit_price: 1, is_optional: false, is_selected: true, is_recurring: false };
    expect(await WorkerQuoteItem.create(db, ref.tenant, { ...base, service_id: productId } as any)).toMatchObject({ image_file_id: fileId });
    const [source] = await WorkerQuoteItem.listByQuoteId(db, ref.tenant, quoteId);
    expect(await WorkerQuoteItem.create(db, ref.tenant, { ...base, service_id: null } as any, { imageSnapshot: quoteLineImageOf(source) }))
      .toMatchObject({ image_file_id: fileId });
  });

  it('an imported order gets the product picture, also when its preview was not made yet', async () => {
    const ready = await quoteWithPicture();
    const late = await makeProduct();
    const lateImage = await attach(late, '#123456', { previews: false });
    const result = await importOrderedQuote({
      tenant: ref.tenant, actingUserId: staffId, knex: db,
      authorizer: {
        hasPermission: async () => true, canUpdateTicket: async () => true, canUpdateProject: async () => true,
        authorizeQuote: async () => ({
          allowed: true, subject: { tenant: ref.tenant, userId: staffId, userType: 'internal', roleIds: [] },
        }),
        canReadQuote: async () => true,
      },
    }, {
      source: { system: 'salesbuildr', external_quote_id: randomUUID(), external_number: 'X-1' },
      client_id: clientId, currency_code: 'USD', title: 'Ordered', accepted_at: '2026-12-10T15:00:00+00:00',
      accepted_by: { name: 'Buyer', email: 'buyer@example.test' },
      lines: [
        { service_id: ready.productId, description: 'Core switch', quantity: 1, unit_price: 1 },
        { service_id: late, description: 'Late', quantity: 1, unit_price: 1 },
      ],
    } as any);
    expect(await picturesOf(result.quote.quote_id)).toEqual([ready.fileId, await previewOf(lateImage)]);
    expect(await previewOf(lateImage)).not.toBeNull();
  });
});

describe('a preview that is not ready', () => {
  it('follows the document while the quote is a draft, and is made and stored when the quote is sent', async () => {
    const productId = await makeProduct();
    const documentId = await attach(productId, '#654321', { previews: false });
    const quoteId = await makeQuote();
    const line = await addLine(quoteId, productId);
    expect(line).toMatchObject({ image_document_id: documentId, image_file_id: null });
    expect(await quotes.getQuoteLineImages(quoteId)).toEqual({});

    await generatePendingQuoteImagePreviews(db, ref.tenant, quoteId);
    expect(Object.keys(await quotes.getQuoteLineImages(quoteId))).toEqual([line.quote_item_id]);
    await send(quoteId);
    expect(await lineOf(line.quote_item_id)).toMatchObject({ image_file_id: await previewOf(documentId) });
  });

  it.each([
    ['screen', (id: string) => Quote.update(db, ref.tenant, id, { status: 'sent' })],
    ['workflow', (id: string) => WorkerQuote.update(db, ref.tenant, id, { status: 'sent' })],
  ])('sent through the %s model without one: no picture, and the quote says so', async (_name, sendQuote) => {
    const productId = await makeProduct();
    await attach(productId, '#777777', { damaged: true, previews: false });
    const quoteId = await makeQuote();
    const line = await addLine(quoteId, productId);
    await generatePendingQuoteImagePreviews(db, ref.tenant, quoteId);
    await sendQuote(quoteId);
    expect(await lineOf(line.quote_item_id)).toMatchObject({ image_document_id: null, image_file_id: null });
    const [note] = await t('quote_activities').where({ quote_id: quoteId, activity_type: 'images_left_out' });
    expect(note.metadata).toEqual({ lines: ['Core switch'] });
  });
});

describe('what a client sees', () => {
  it('the portal user gets small embedded pictures of their own quote only', async () => {
    const { quoteId, lineId, fileId, documentId } = await quoteWithPicture();
    actAs('portal');
    expect(await portal.getClientQuoteImages(quoteId)).toHaveProperty('actionError'); // still a draft

    actAs('staff');
    await send(quoteId);
    actAs('portal');
    const images = await portal.getClientQuoteImages(quoteId) as Record<string, string>;
    expect(Object.keys(images)).toEqual([lineId]);
    const small = await sharp(Buffer.from(images[lineId].split(',')[1], 'base64')).metadata();
    expect(small).toMatchObject({ format: 'jpeg', width: 320 });
    expect(small.exif).toBeUndefined();

    const detail = JSON.stringify(await portal.getClientQuoteById(quoteId));
    for (const secret of [fileId, documentId, 'image_file_id', 'image_document_id', 'secret-supplier']) {
      expect(detail).not.toContain(secret);
      expect(JSON.stringify(images)).not.toContain(secret);
    }

    actAs('otherPortal');
    expect(await portal.getClientQuoteImages(quoteId)).toHaveProperty('actionError');
    expect(await portal.getClientQuoteImages(randomUUID())).toHaveProperty('actionError');
    const portalRoles = await t('user_roles').where({ user_id: portalId }).del().returning('*');
    try {
      actAs('portal');
      expect(await portal.getClientQuoteImages(quoteId)).toHaveProperty('permissionError');
    } finally {
      await t('user_roles').insert(portalRoles);
    }
  });

  it.each(['accept', 'reject'] as const)('keeps portal content and pictures after a portal %s decision', async (action) => {
    const { quoteId, lineId, fileId } = await quoteWithPicture();
    const [location] = await t('client_locations').insert({
      tenant: ref.tenant, location_id: randomUUID(), client_id: clientId, location_name: 'Original site',
      address_line1: 'Original address', city: 'Albany', country_code: 'US', country_name: 'United States',
    }).returning('location_id');
    await t('quote_items').where({ quote_item_id: lineId }).update({ location_id: location.location_id });
    await send(quoteId);
    actAs('portal');
    const liveImages = await portal.getClientQuoteImages(quoteId) as Record<string, string>;
    expect(liveImages[lineId]).toMatch(/^data:image\/jpeg;base64,/);
    const shown = await portal.getClientQuoteById(quoteId) as { total_amount: number; contentFingerprint?: string };
    const result = action === 'accept'
      ? await portal.acceptClientQuote(quoteId, [], Number(shown.total_amount), shown.contentFingerprint)
      : await portal.rejectClientQuote(quoteId, 'Decision-time comment', shown.contentFingerprint);
    const status = action === 'accept' ? 'accepted' : 'rejected';
    expect(result).toMatchObject({ status });
    const before = await portal.getClientQuoteById(quoteId);
    const images = await portal.getClientQuoteImages(quoteId);
    expect(images).toEqual({ 'item-0': liveImages[lineId] });
    expect(before).toMatchObject({
      title: 'Network', quote_items: [{ description: 'Core switch' }],
      snapshotLocations: [{ address_line1: 'Original address' }],
      rejection_reason: action === 'reject' ? 'Decision-time comment' : null,
    });

    await t('client_locations').where({ location_id: location.location_id }).update({ address_line1: 'Updated address' });
    await t('quotes').where({ quote_id: quoteId }).update({ title: 'Updated title', tax: 999, rejection_reason: 'Updated comment' });
    await t('quote_items').where({ quote_item_id: lineId }).update({
      description: 'Updated line', image_file_id: null, image_document_id: null,
    });
    expect(await portal.getClientQuoteById(quoteId)).toEqual(before);
    expect(await portal.getClientQuoteImages(quoteId)).toEqual(images);
    expect(JSON.stringify({ before, images })).not.toContain(fileId);
    if (action === 'accept') {
      await t('quotes').where({ quote_id: quoteId }).update({ status: 'converted' });
      expect(await portal.getClientQuoteById(quoteId)).toEqual({ ...before, status: 'converted' });
      expect(await portal.getClientQuoteImages(quoteId)).toEqual(images);
    }
    actAs('otherPortal');
    expect(await portal.getClientQuoteById(quoteId)).toHaveProperty('actionError');
    expect(await portal.getClientQuoteImages(quoteId)).toHaveProperty('actionError');
  });

  it('the layout preview of a quote carries the same pictures as its PDF', async () => {
    const { quoteId } = await quoteWithPicture();
    await addLine(quoteId, null, { description: 'Custom' });
    const preview: any = await quotes.getQuoteForRendering(quoteId);

    const { mapLoadedQuoteToViewModel } = await import('@alga-psa/billing/lib/adapters/quoteAdapters');
    const { attachQuoteLineImages } = await import('@alga-psa/billing/services/quoteLineImageService');
    const printed = await mapLoadedQuoteToViewModel(db, ref.tenant, (await Quote.getById(db, ref.tenant, quoteId))!);
    await attachQuoteLineImages(db, ref.tenant, printed!, { image_url: true } as any);
    const pictures = (model: any) => model.line_items.map((item: any) => item.image_url);
    expect(pictures(preview)).toEqual([expect.stringMatching(/^data:image\/jpeg;base64,/), null]);
    expect(pictures(preview)).toEqual(pictures(printed));
  });

  it('the PDF never gets the uploaded file, only a JPEG copy without its metadata', async () => {
    const productId = await makeProduct();
    const documentId = await attach(productId);
    await makeOlder(documentId, 'the uploaded file itself');
    const { storage_path } = await t('external_files').where({ file_id: await previewOf(documentId) }).first('storage_path');
    const upload = await sharp(await picture('#3366cc')).withExif({ IFD0: { Copyright: 'secret' } }).png().toBuffer();
    writeFileSync(path.join(env.dir, storage_path), upload);
    const quoteId = await makeQuote();
    await addLine(quoteId, productId);

    const { mapLoadedQuoteToViewModel } = await import('@alga-psa/billing/lib/adapters/quoteAdapters');
    const { attachQuoteLineImages } = await import('@alga-psa/billing/services/quoteLineImageService');
    const viewModel = await mapLoadedQuoteToViewModel(db, ref.tenant, (await Quote.getById(db, ref.tenant, quoteId))!);
    await attachQuoteLineImages(db, ref.tenant, viewModel, { image_url: true } as any);
    const embedded = await sharp(Buffer.from(viewModel.line_items[0].image_url!.split(',')[1], 'base64')).metadata();
    expect(embedded).toMatchObject({ format: 'jpeg', width: 600, height: 400 });
    expect(embedded.exif).toBeUndefined();
  });

  it('the public view carries no ids, and a lost file costs only the picture', async () => {
    const { quoteId, fileId, documentId } = await quoteWithPicture();
    await send(quoteId);
    const content = (await loadPublicQuoteContent(db, ref.tenant, quoteId))!;
    const images = await loadPublicQuoteImages(db, ref.tenant, content);
    expect(Object.keys(images)).toEqual(['item-0']);
    for (const secret of [fileId, documentId, 'secret-supplier', 'cost']) {
      expect(JSON.stringify([content.view, images])).not.toContain(secret);
    }
    const { storage_path } = await t('external_files').where({ file_id: fileId }).first('storage_path');
    rmSync(path.join(env.dir, storage_path));
    expect(await loadPublicQuoteImages(db, ref.tenant, content)).toEqual({});
  });

  it('a changed picture voids the signature; a quote without pictures keeps its old fingerprint', async () => {
    const { quoteId, lineId } = await quoteWithPicture();
    await send(quoteId);
    const shown = await computePublicQuoteFingerprint(db, ref.tenant, quoteId);
    await expect(quotes.updateQuoteItem(lineId, { image_choice: 'none' })).resolves.toMatchObject({
      actionError: 'Quote content can only be edited in draft status',
    });
    await t('quote_items').where({ quote_item_id: lineId }).update({
      image_document_id: null, image_file_id: null, image_hidden: true,
    });
    const plain = await computePublicQuoteFingerprint(db, ref.tenant, quoteId);
    expect(plain).not.toBe(shown);
    // The hash of the view alone is what every quote had before pictures existed.
    expect(plain).toBe(fingerprintPublicQuoteView((await loadPublicQuoteView(db, ref.tenant, quoteId))!));
  });

  it('accepting stores a late preview for a line on a historically sent quote', async () => {
    const { quoteId } = await quoteWithPicture();
    const productId = await makeProduct();
    const late = await attach(productId, '#0f0f0f', { previews: false });
    const line = await addLine(quoteId, productId);
    await t('quotes').where({ quote_id: quoteId }).update({ status: 'sent', sent_at: new Date().toISOString() });
    await inTenant(() => generatePreviews(late));
    const result = await decideQuote({ tenantId: ref.tenant, quoteId, action: 'accept', actor: { kind: 'msp_user', userId: staffId } });
    expect(result.status).toBe('decided');
    expect(await lineOf(line.quote_item_id)).toMatchObject({ image_file_id: await previewOf(late) });
  });
});

it('the tenant export leaves out product files, including a picture kept after its document was deleted', async () => {
  const listed = await quoteWithPicture();
  const orphan = await quoteWithPicture();
  await docs.deleteDocument(orphan.documentId, staffId);
  const { exportWorkspaceRecords } = await import('@alga-psa/jobs/lib/migrations/workspaceExport');
  const rows: any = {};
  await db.transaction((trx) => exportWorkspaceRecords(trx, ref.tenant, rows));
  const exported = JSON.stringify([rows.documents, rows.files, rows.document_links]);
  const { file_id: original } = await t('documents').where({ document_id: listed.documentId }).first('file_id');
  for (const id of [listed.documentId, listed.fileId, original, orphan.fileId]) expect(exported).not.toContain(id);
});
