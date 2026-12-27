import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import knexFactory, { type Knex } from 'knex';
import { TEMPLATE_AST_VERSION, type IUser, type TemplateAst } from '@alga-psa/types';
import { evaluateTemplateAst } from '../src/lib/invoice-template-ast/evaluator';
import { renderTemplateAstHtmlDocument } from '../src/lib/invoice-template-ast/server-render';
import type { FileStore } from '@alga-psa/storage/types/storage';
import { createPDFGenerationService } from '../src/services/pdfGenerationService';

const TENANT = randomUUID();
const USER = randomUUID();
const QUOTE = randomUUID();
const DECISION = randomUUID();
const storage = new Map<string, Buffer>();
const files = new Map<string, FileStore>();
const pdf = Buffer.from('%PDF-provenance fixture');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let db: Knex;
let admin: Knex;
const database = `render_provenance_${randomUUID().replaceAll('-', '')}`;
const url = process.env.RENDER_PROVENANCE_TEST_DB_URL ?? (() => {
  if (!process.env.DB_HOST || !process.env.DB_USER_ADMIN) return undefined;
  const connection = new URL('postgresql://localhost/postgres');
  connection.hostname = process.env.DB_HOST;
  connection.port = process.env.DB_PORT || '5432';
  connection.username = process.env.DB_USER_ADMIN;
  connection.password = process.env.DB_PASSWORD_ADMIN ?? '';
  return connection.toString();
})();

vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: db, tenant: TENANT }),
  runWithTenant: async (_tenant: string, run: () => Promise<unknown>) => run(),
  withTransaction: async (knex: Knex, run: (trx: Knex.Transaction) => Promise<unknown>) => knex.transaction(run),
}));

vi.mock('@alga-psa/storage', () => ({
  generateStoragePath: () => randomUUID(),
  StorageProviderFactory: { createProvider: async () => ({
    upload: async (bytes: Buffer, path: string) => {
      storage.set(path, bytes);
      return { path };
    },
    getReadStream: async (path: string) => {
      const bytes = storage.get(path);
      if (!bytes) throw new Error('File is missing');
      return Readable.from([bytes]);
    },
  }) },
  FileStoreModel: {
    create: async (_knex: Knex, { fileId, ...data }: Omit<FileStore, 'file_id'> & { fileId: string }) => {
      const record = { ...data, file_id: fileId, tenant: TENANT };
      files.set(fileId, record);
      return record;
    },
    findById: async (_knex: Knex, id: string) => files.get(id),
    softDelete: async (_knex: Knex, id: string) => { files.delete(id); },
  },
}));

vi.mock('@alga-psa/documents/models', () => ({
  DocumentAssociation: {
    create: (knex: Knex, association: Record<string, string>) => knex('document_associations').insert(association),
  },
}));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getAuthorizedDocumentByFileId: async (trx: Knex.Transaction, tenant: string, user: IUser, file_id: string) => {
    const access = await trx('render_document_viewers').where({ tenant, user_id: user.user_id, file_id }).first();
    return access ? trx('documents').where({ tenant, file_id }).first() : null;
  },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: async () => undefined }));

describe.skipIf(!url)('generated document DB provenance', () => {
  beforeAll(async () => {
    admin = knexFactory({ client: 'pg', connection: url });
    await admin.raw('CREATE DATABASE ??', [database]);
    const testUrl = new URL(url!);
    testUrl.pathname = `/${database}`;
    db = knexFactory({ client: 'pg', connection: testUrl.toString() });
    await db.raw(`
      CREATE TABLE documents (
        tenant uuid NOT NULL, document_id uuid NOT NULL, document_name text,
        type_id uuid, user_id uuid, created_by uuid, order_number integer,
        file_id uuid, storage_path text, mime_type text, file_size integer,
        folder_path text, is_client_visible boolean, source_template_id text,
        source_template_version integer, rendered_locale text,
        PRIMARY KEY (tenant, document_id)
      );
      CREATE TABLE document_associations (tenant uuid, document_id uuid, entity_id uuid, entity_type text, is_entity_logo boolean);
      CREATE TABLE quotes (tenant uuid, quote_id uuid, quote_number text, title text);
      CREATE TABLE invoices (tenant uuid, invoice_id uuid, invoice_number text, client_id uuid);
      CREATE TABLE sales_orders (tenant uuid, so_id uuid, so_number text, client_id uuid);
      CREATE TABLE external_files (tenant uuid, file_id uuid, storage_path text, is_deleted boolean, mime_type text, file_size integer);
      CREATE TABLE ticket_comment_attachments (tenant uuid, document_id uuid);
      CREATE TABLE comment_attachment_drafts (tenant uuid, document_id uuid);
      CREATE TABLE render_document_viewers (tenant uuid, user_id uuid, file_id uuid);
      CREATE TABLE document_types (tenant uuid, type_name text, type_id uuid);
      CREATE TABLE shared_document_types (type_name text, type_id uuid);
    `);
    await db('quotes').insert({ tenant: TENANT, quote_id: QUOTE, quote_number: 'Q-001', title: 'Proposal' });
    const require = createRequire(import.meta.url);
    const migration = require('../../../server/migrations/20261227214212_add_document_generation_provenance.cjs');
    await db.transaction(migration.up);
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.raw('DROP DATABASE IF EXISTS ??', [database]);
    await admin?.destroy();
  });

  it('reserves one identity across concurrent finalizations and replaces invalid keyed artifacts', async () => {
    const service = createPDFGenerationService(TENANT);
    vi.spyOn(service as unknown as { renderPdf: () => Promise<unknown> }, 'renderPdf').mockResolvedValue({
      buffer: pdf, templateId: null, templateVersion: null, renderedLocale: 'en',
    });
    const legacyId = randomUUID();
    await db('documents').insert({
      tenant: TENANT, document_id: legacyId, document_name: 'Proposal-signed.pdf',
      mime_type: 'application/pdf', is_client_visible: true,
    });
    await db('document_associations').insert({
      tenant: TENANT, document_id: legacyId, entity_id: QUOTE, entity_type: 'quote',
    });
    const options = {
      quoteId: QUOTE, userId: USER, quoteDecisionId: DECISION, quoteVariant: 'signed' as const,
      acceptance: { acceptedAt: '2026-12-27T00:00:00Z', method: 'email_link' },
    };
    const [first, concurrent] = await Promise.all([service.generateAndStore(options), service.generateAndStore(options)]);
    expect(first.document_id).toBe(concurrent.document_id);
    expect(first.document_id).not.toBe(legacyId);
    expect(first.generation_sha256).toBe(sha256(pdf));
    expect(await db('documents').where({ tenant: TENANT }).whereRaw('generation_key LIKE ?', [`%${DECISION}%`])).toHaveLength(1);
    expect((await db('documents').where({ tenant: TENANT, document_id: legacyId }).first()).generation_key).toBeNull();

    storage.set(first.storage_path, Buffer.from('%PDF-unrelated bytes'));
    const afterContentChange = await service.generateAndStore(options);
    expect(afterContentChange.document_id).not.toBe(first.document_id);
    await db('documents').where({ tenant: TENANT, document_id: afterContentChange.document_id })
      .update({ mime_type: 'text/plain' });
    const afterMimeChange = await service.generateAndStore(options);
    expect(afterMimeChange.document_id).not.toBe(afterContentChange.document_id);
    expect(await db('documents').where({ tenant: TENANT }).whereRaw('generation_key LIKE ?', [`%${DECISION}%`])).toHaveLength(1);
  });
  it.each(['invoice', 'sales_order'] as const)('ignores legacy names when refreshing a %s document', async (kind) => {
    const service = createPDFGenerationService(TENANT);
    vi.spyOn(service as unknown as { renderPdf: () => Promise<unknown> }, 'renderPdf').mockResolvedValue({
      buffer: pdf, templateId: null, templateVersion: null, renderedLocale: 'en',
    });
    const entityId = randomUUID();
    const legacyId = randomUUID();
    const invoice = kind === 'invoice';
    await db(invoice ? 'invoices' : 'sales_orders').insert(invoice
      ? { tenant: TENANT, invoice_id: entityId, invoice_number: '100' }
      : { tenant: TENANT, so_id: entityId, so_number: '100' });
    await db('documents').insert({
      tenant: TENANT, document_id: legacyId, document_name: invoice ? 'Invoice_100.pdf' : 'SalesOrder_100.pdf',
      mime_type: 'application/pdf', is_client_visible: true,
    });
    await db('document_associations').insert({
      tenant: TENANT, document_id: legacyId, entity_id: entityId, entity_type: kind,
    });

    const rendered = await service.generateAndStore({ userId: USER, ...(invoice ? { invoiceId: entityId } : { salesOrderId: entityId }) });
    expect(rendered.document_id).not.toBe(legacyId);
    expect((await db('documents').where({ tenant: TENANT, document_id: rendered.document_id }).first()).generation_key).toContain(kind);
    expect((await db('documents').where({ tenant: TENANT, document_id: legacyId }).first()).generation_key).toBeNull();
  });

  it('resolves a document image only for the authorized tenant viewer and only in the image node', async () => {
    const fileId = randomUUID();
    const documentId = randomUUID();
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    storage.set(fileId, bytes);
    await db('documents').insert({ tenant: TENANT, document_id: documentId, file_id: fileId });
    await db('external_files').insert({
      tenant: TENANT, file_id: fileId, storage_path: fileId, mime_type: 'image/png',
      file_size: bytes.length, is_deleted: false,
    });
    await db('render_document_viewers').insert({ tenant: TENANT, user_id: USER, file_id: fileId });
    const source = `/api/documents/view/${fileId}`;
    const ast: TemplateAst = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      layout: { id: 'root', type: 'document', children: [
        { id: 'image', type: 'image', src: { type: 'literal', value: source } },
        { id: 'text', type: 'text', content: { type: 'literal', value: source } },
      ] },
    };
    const render = (tenant: string, user_id: string) => renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}), {
      assets: { knex: db, tenant, principal: { user_id, tenant } as IUser },
    });
    const image = `data:image/png;base64,${bytes.toString('base64')}`;
    const visible = await render(TENANT, USER);
    expect(visible.includes(image)).toBe(true);
    expect(visible.includes(source)).toBe(true);
    const denied = await render(TENANT, randomUUID());
    expect(denied.includes(image)).toBe(false);
    expect(denied.includes(source)).toBe(true);
    expect((await render(randomUUID(), USER)).includes(image)).toBe(false);
  });

});
