import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import knexFactory, { type Knex } from 'knex';
import { TEMPLATE_AST_VERSION, type IUser, type TemplateAst, type TemplateDynamicTableNode } from '@alga-psa/types';
import { evaluateTemplateAst } from '../src/lib/invoice-template-ast/evaluator';
import * as templateRenderer from '../src/lib/invoice-template-ast/server-render';
import { FileStoreModel, generateStoragePath, StorageProviderFactory, StorageService } from '@alga-psa/storage';
import * as isolatedRendering from '@alga-psa/core/rendering/isolatedRendering';
import type { RenderAssetLimits } from '@alga-psa/core/rendering/isolatedRendering';
import { LocalStorageProvider } from '../../storage/src/providers/LocalStorageProvider';
import { STANDARD_LABEL_TICKET_CUSTOMER_WORKSHEET_CODE } from '../src/lib/label-template-ast/standardTemplates';
import { browserPoolService } from '../src/services/browserPoolService';
import { renderHtmlToPdf, renderLabelBatchPdf } from '../src/services/labelPdfService';
import { finalizeLinkAcceptedQuote } from '../src/services/quoteAcceptanceFinalizationService';
import { getStoredInvoicePdf } from '../src/services/invoicePdfDeliveryService';
import { buildQuoteViewModelAcceptance } from '../src/lib/quoteAcceptance';
import { downloadClientInvoicePdf, downloadClientQuotePdf, getClientInvoicePreview } from '../../client-portal/src/actions/client-portal-actions/client-billing';
import { renderTemplateOnServer } from '../src/actions/invoiceTemplates';
import { mapDbInvoiceToWasmViewModel } from '../src/lib/adapters/invoiceAdapters';
import { DocumentAssociation } from '@alga-psa/documents/models';
import { sendInvoiceEmailAction } from '../src/actions/invoiceJobActions';
import * as deliveryProgress from '@alga-psa/jobs/lib/invoiceEmailDeliveryProgress';
import { getJobProgressAction } from '../../jobs/src/actions/job-actions/getJobProgressAction';
import { InvoiceEmailHandler } from '../../../server/src/lib/jobs/handlers/invoiceEmailHandler';
import { DelayedEmailQueue, type BaseEmailParams } from '@alga-psa/email';
import { BaseEmailService } from '../../email/src/BaseEmailService';
import { TenantEmailService as RealTenantEmailService } from '../../email/src/TenantEmailService';
import * as databaseAccess from '@alga-psa/db';
import { sendDelayedEmail } from '../src/services/sendDelayedInvoiceEmail';
import { beginPdfAttempt } from '../src/services/pdfDeliveryJournal';
import { pdfDeliveryRecovery, reconcilePdfDelivery } from '../src/services/pdfDeliverySettlement';
import { downloadSalesOrderPDF, emailSalesOrderConfirmation } from '../src/actions/salesOrderDocumentActions';
import * as pdfGeneration from '../src/services/pdfGenerationService';
import { createPDFGenerationService, PDFGenerationService, prepareInvoicePdfAttachment, prepareSalesOrderConfirmationAttachment, publishGeneratedDocumentsToClient, publishInvoicePdfAttachment, readGeneratedPdfForDelivery } from '../src/services/pdfGenerationService';

const { renderTemplateAstHtmlDocument } = templateRenderer;
const TENANT = randomUUID();
const USER = randomUUID();
const QUOTE = randomUUID();
const DECISION = randomUUID();
const CLIENT = randomUUID();
const sendEmail = vi.fn();
const updateJobStatus = vi.fn();

const fixtureBrand = 'Fixture Tenant';
const fixtureHeading = 'Server rendered artifact';
let storage: LocalStorageProvider;
let root: string;
let logoUrl: string | null = null;
let clientViewer = false;
let legacyBytes: Buffer;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let db: Knex;
let admin: Knex;
const database = `render_provenance_${randomUUID().replaceAll('-', '')}`;
const distributed = process.env.TEST_DB_BACKEND === 'citus';
const require = createRequire(import.meta.url);
const { PDFDocument } = require('pdf-lib') as typeof import('pdf-lib');
const migration = require('../../../server/migrations/20261227214212_add_document_generation_provenance.cjs');
const deliveryMigration = require('../../../server/migrations/20261230190000_reserve_invoice_delivery_pdf.cjs');
const deliveryAttemptsMigration = require('../../../server/migrations/20261230234000_track_invoice_pdf_delivery_attempts.cjs');
const issuedMigration = require('../../../server/migrations/20261231035500_track_issued_invoice_pdf_and_delivery_audit.cjs');
const attemptJournalMigration = require('../../../server/migrations/20261231100000_create_pdf_delivery_attempts.cjs');
const preparedAttemptMigration = require('../../../server/migrations/20261231102000_allow_prepared_pdf_delivery_attempts.cjs');
const indexName = 'documents_tenant_generation_key_unique';
const legacy = {
  tenant: TENANT,
  document_id: randomUUID(),
  document_name: 'Proposal.pdf',
  file_id: randomUUID(),
  mime_type: 'application/pdf',
  is_client_visible: true,
  folder_path: '/Quotes/Generated',
  storage_path: generateStoragePath(TENANT, 'pdfs', 'Proposal.pdf'),
};
const legacyAssociation = { tenant: TENANT, document_id: legacy.document_id, entity_id: QUOTE, entity_type: 'quote' };
const provenanceColumns = {
  generation_key: 'text',
  generation_sha256: 'varchar(64)',
};
const redisUrl = process.env.RENDER_PROVENANCE_REDIS_URL;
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
  getConnection: async () => db,
  getAdminConnection: async () => db,
  withAdminTransaction: (run: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(run),
  requireTenantId: async () => TENANT,
  resolveEffectiveTimeZone: async () => 'UTC',
  createTenantKnex: async () => ({ knex: db, tenant: TENANT }),
  runWithTenant: async (_tenant: string, run: () => Promise<unknown>) => run(),
  withTransaction: async (knex: Knex, run: (trx: Knex.Transaction) => Promise<unknown>) => knex.transaction(run),
}));

vi.mock('../src/lib/adapters/tenantPartyAdapter', () => ({
  fetchTenantParty: async () => ({ name: fixtureBrand, logo_url: logoUrl }),
}));
vi.mock('../src/lib/adapters/quoteAdapters', () => ({
  mapDbQuoteToViewModel: async (_conn: Knex, tenant: string, quoteId: string, options?: {
    acceptance?: Parameters<typeof buildQuoteViewModelAcceptance>[0];
  }) => {
    const quote = await db('quotes').where({ tenant, quote_id: quoteId }).first();
    const items = await db('quote_items').where({ tenant, quote_id: quoteId }).orderBy('display_order');
    return {
      ...quote,
      line_items: items,
      acceptance: options?.acceptance ? buildQuoteViewModelAcceptance(options.acceptance, options.acceptance.signerName ?? null) : null,
    };
  },
}));
vi.mock('../src/lib/quote-template-ast/templateSelection', () => ({
  resolveQuoteTemplateAst: async () => ({ templateAst: template(), templateId: 'fixture' }),
}));
vi.mock('../src/services/quoteDecisionNotificationJob', () => ({
  enqueueQuoteDecisionMspNotification: async () => undefined,
}));
vi.mock('../src/lib/quoteEmailRendering', () => ({
  renderQuoteEmail: async () => ({ subject: 'Accepted', html: '<p>Accepted</p>', text: 'Accepted' }),
}));
vi.mock('@alga-psa/email', async (original) => ({
  ...await original<typeof import('@alga-psa/email')>(),
  TenantEmailService: { getInstance: () => ({ sendEmail }) },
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
vi.mock('@alga-psa/auth', async (original) => ({
  ...await original<typeof import('@alga-psa/auth')>(),
  withAuth: (run: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => run({
      user_id: USER, tenant: TENANT, ...(clientViewer ? { user_type: 'client', clientId: CLIENT } : {}),
    }, { tenant: TENANT }, ...args),
}));
vi.mock('../../client-portal/src/actions/client-portal-actions/clientBillingPermissions', () => ({
  getClientIdFromPortalUser: async () => CLIENT,
  hasClientBillingReadPermission: async () => true,
}));
vi.mock('@alga-psa/auth/rbac', async (original) => ({
  ...await original<typeof import('@alga-psa/auth/rbac')>(),
  hasPermission: async () => true,
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_key: string, fallback: string) => fallback }),
}));
vi.mock('../src/services/invoiceBillingRecipientService', () => ({
  resolveInvoiceBillingRecipient: async () => ({ recipientEmail: 'billing@example.test', clientName: fixtureBrand }),
}));

vi.mock('server/src/lib/jobs/handlers/jobActingUser', () => ({ runAsJobActingUser: (_identity: unknown, run: () => unknown) => run() }));
vi.mock('server/src/lib/db/db', () => ({ getConnection: async () => db }));
vi.mock('server/src/services/job.service', () => ({
  JobService: { create: async () => ({
    createJobDetail: async () => randomUUID(),
    updateJobDetailRecord: async () => undefined,
    updateJobStatus,
  }) },
}));
vi.mock('../src/actions/invoiceEmailLinkContext', () => ({
  getInvoiceEmailLinkContext: async () => ({}),
}));
vi.mock('@alga-psa/billing/actions/invoiceEmailLinkContext', () => ({
  getInvoiceEmailLinkContext: async () => ({}),
}));
vi.mock('@alga-psa/shared/billingClients/invoiceCopyRecipients', async (original) => ({
  ...await original<typeof import('@alga-psa/shared/billingClients/invoiceCopyRecipients')>(),
  resolveInvoiceCopyRecipients: async () => ({ copies: [] }),
}));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  resolveEmailLocale: async () => 'en',
  getTenantDefaultLocale: async () => 'en',
}));

vi.mock('@alga-psa/billing/services', async (original) => ({
  ...await original<typeof import('@alga-psa/billing/services')>(),
  authorizePortalUserForQuote: async (trx: Knex.Transaction, _user: IUser, tenant: string, quote_id: string) => ({
    ok: true,
    quote: await trx('quotes').where({ tenant, quote_id }).first(),
  }),
}));

async function indexState() {
  const { rows } = await db.raw(`
    SELECT indisvalid, indisready, indisunique, pg_get_indexdef(indexrelid) AS definition
    FROM pg_index
    WHERE indrelid = 'documents'::regclass AND indexrelid = to_regclass(?)
  `, [indexName]);
  return rows[0];
}

async function expectProvenanceSchema() {
  const columns = await db('information_schema.columns')
    .where({ table_schema: 'public', table_name: 'documents' })
    .whereIn('column_name', Object.keys(provenanceColumns))
    .select('column_name', 'data_type', 'character_maximum_length', 'is_nullable')
    .orderBy('column_name');
  expect(columns).toEqual([
    { column_name: 'generation_key', data_type: 'text', character_maximum_length: null, is_nullable: 'YES' },
    { column_name: 'generation_sha256', data_type: 'character varying', character_maximum_length: 64, is_nullable: 'YES' },
  ]);
  expect(await indexState()).toMatchObject({
    indisvalid: true,
    indisready: true,
    indisunique: true,
    definition: expect.stringContaining('(tenant, generation_key) WHERE (generation_key IS NOT NULL)'),
  });
  if (distributed) {
    const { rows } = await db.raw(`
      SELECT success, result FROM run_command_on_shards('documents', $command$
        SELECT EXISTS (
          SELECT 1 FROM pg_index JOIN pg_class ON oid = indexrelid
          WHERE indrelid = '%s'::regclass
            AND indisvalid AND indisready AND indisunique
            AND relname LIKE 'documents_tenant_generation_key_unique_%%'
        )
      $command$)
    `);
    expect(rows).toHaveLength(4);
    expect(rows.every(({ success, result }: { success: boolean; result: string }) => success && result === 't')).toBe(true);
  }
}

async function expectLegacyIntact() {
  expect(await db('documents').where({ tenant: TENANT, document_id: legacy.document_id })
    .first(Object.keys(legacy))).toEqual(legacy);
  expect(await db('document_associations').where(legacyAssociation)
    .first(Object.keys(legacyAssociation))).toEqual(legacyAssociation);

  const file = await FileStoreModel.findById(db, legacy.file_id);
  expect(await storage.download(file!.storage_path)).toEqual(legacyBytes);

  if (await db.schema.hasColumn('documents', 'generation_sha256')) {
    // The application reads provenance after its migration has run.
    await expect(downloadClientQuotePdf(QUOTE)).resolves.toEqual({
      success: true, documentId: legacy.document_id, pdfData: Array.from(legacyBytes), fileName: legacy.document_name,
    });
  }
}

function template(...children: TemplateAst['layout']['children']): TemplateAst {
  return {
    kind: 'invoice-template-ast', version: TEMPLATE_AST_VERSION,
    layout: { id: 'root', type: 'document', children: [
      { id: 'text', type: 'text', content: { type: 'literal', value: fixtureHeading } },
      ...children,
    ] },
  };
}

async function markedPdf(marker: string): Promise<Buffer> {
  const document = await PDFDocument.create();
  document.addPage().drawText(marker);
  return Buffer.from(await document.save());
}

async function inspectPdf<T>(bytes: Buffer, inspect: (path: string) => Promise<T> | T): Promise<T> {
  const dir = await mkdtemp(join(root, 'inspect-'));
  const path = join(dir, 'document.pdf');
  try {
    await writeFile(path, bytes);
    return await inspect(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function pdfText(bytes: Buffer) {
  return inspectPdf(bytes, (path) => execFileSync('pdftotext', [path, '-'], { encoding: 'utf8' }));
}

async function countPinkPixels(pdf: Buffer): Promise<number> {
  return inspectPdf(pdf, async (path) => {
    const base = join(path, '..', 'raster');
    execFileSync('pdftoppm', ['-singlefile', '-png', '-r', '144', path, base]);
    const pixels = await sharp(await readFile(`${base}.png`)).removeAlpha().raw().toBuffer();
    let count = 0;
    for (let i = 0; i < pixels.length; i += 3) {
      if (pixels[i] > 200 && pixels[i + 1] < 75 && pixels[i + 2] > 160) count++;
    }
    return count;
  });
}


async function competingUpload(entityId: string, entityType: string, name: string) {
  const bytes = await markedPdf(`User uploaded PDF for ${entityType}`);
  const file = await StorageService.uploadFile(TENANT, bytes, name, {
    uploaded_by_id: USER, mime_type: 'application/pdf',
  });
  const documentId = randomUUID();
  await db('documents').insert({
    tenant: TENANT, document_id: documentId, document_name: name, file_id: file.file_id,
    storage_path: file.storage_path, mime_type: file.mime_type, file_size: file.file_size,
    user_id: USER, created_by: USER, is_client_visible: true,
  });
  await db('document_associations').insert([
    { tenant: TENANT, document_id: documentId, entity_id: entityId, entity_type: entityType },
    { tenant: TENANT, document_id: documentId, entity_id: CLIENT, entity_type: 'client' },
  ]);
  // Pin the pre-provenance selectors before any generated artifact exists.
  // Include the file store join to prove the upload was eligible for reuse.
  const candidate = await db('document_associations as da')
    .join('documents as d', function () { this.on('d.document_id', 'da.document_id').andOn('d.tenant', 'da.tenant'); })
    .join('external_files as f', function () { this.on('f.file_id', 'd.file_id').andOn('f.tenant', 'd.tenant'); })
    .where({
      'da.tenant': TENANT, 'da.entity_id': entityId, 'da.entity_type': entityType,
      'd.document_name': name, 'd.is_client_visible': true, 'f.is_deleted': false,
    })
    .whereNotNull('d.file_id')
    .orderBy('da.created_at', 'desc')
    .first('d.document_id', 'd.generation_key', 'd.source_template_id', 'f.storage_path');
  expect(candidate).toEqual({
    document_id: documentId, generation_key: null, source_template_id: null, storage_path: file.storage_path,
  });
  return { bytes, file, documentId, name };
}

async function expectUploadIntact(upload: Awaited<ReturnType<typeof competingUpload>>) {
  expect(await storage.download(upload.file.storage_path)).toEqual(upload.bytes);
  expect(await db('documents').where({ tenant: TENANT, document_id: upload.documentId }).first()).toMatchObject({
    document_name: upload.name, file_id: upload.file.file_id, generation_key: null, generation_sha256: null,
  });
  expect(await FileStoreModel.findById(db, upload.file.file_id)).toEqual(upload.file);
}

async function fileHistoricalPdf(
  entityType: 'invoice' | 'quote',
  entityId: string,
  displayName: string,
  originalName: string,
) {
  const documentId = randomUUID();
  const fileId = randomUUID();
  const bytes = await markedPdf(`Previously issued ${entityType}`);
  const storagePath = generateStoragePath(TENANT, 'pdfs', originalName);
  await storage.upload(bytes, storagePath, { mime_type: 'application/pdf' });
  await FileStoreModel.create(db, {
    fileId, file_name: storagePath.split('/').pop()!, original_name: originalName,
    mime_type: 'application/pdf', file_size: bytes.length, storage_path: storagePath, uploaded_by_id: USER,
  });
  await db('documents').insert({
    tenant: TENANT, document_id: documentId, file_id: fileId, storage_path: storagePath,
    document_name: displayName, folder_path: entityType === 'invoice' ? '/Clients/Invoices' : '/Quotes/Generated',
    is_client_visible: true, mime_type: 'application/pdf',
  });
  await db('document_associations').insert([
    { tenant: TENANT, document_id: documentId, entity_type: entityType, entity_id: entityId },
    ...(entityType === 'invoice' ? [{ tenant: TENANT, document_id: documentId, entity_type: 'client', entity_id: CLIENT }] : []),
  ]);
  return { documentId, bytes, fileId };
}

function refuseNextFiling(documentName: string) {
  let uploaded: Buffer | undefined;
  const association = vi.spyOn(DocumentAssociation, 'create').mockImplementationOnce(async (trx) => {
    const row = await trx('documents').where({ tenant: TENANT, document_name: documentName }).first();
    uploaded = await storage.download(row.storage_path);
    throw new Error('fixture: document association refused');
  });
  onTestFinished(() => { association.mockRestore(); });
  return () => uploaded;
}

function keyedDocuments(decision: string) {
  return db('documents').where({ tenant: TENANT }).whereRaw('generation_key LIKE ?', [`%${decision}%`]);
}

describe.skipIf(!url)('generated document DB provenance', () => {
  let redis: ReturnType<typeof import('redis').createClient>;
  let queue: DelayedEmailQueue;
  beforeAll(async () => {
    if (redisUrl) {
      redis = (require('redis') as typeof import('redis')).createClient({ url: redisUrl });
      await redis.connect();
    }
  });
  async function freshDeliveryWorker(maxRetries?: number, productionDelay = false, sendTimeoutMs?: number) {
    await queue?.shutdown();
    queue = DelayedEmailQueue.getInstance({ ...(productionDelay ? {} : { baseDelayMs: 0 }), checkIntervalMs: 60_000, ...(sendTimeoutMs ? { sendTimeoutMs } : {}), maxRetries: maxRetries ?? 5 });
    await queue.initialize(async () => redis, sendDelayedEmail, pdfDeliveryRecovery);
    return queue;
  }
  beforeEach(async () => {
    if (redisUrl) await freshDeliveryWorker();
  });
  afterEach(async () => {
    await db?.('pdf_delivery_job_operations').where({ tenant: TENANT }).delete();
    await db?.('pdf_delivery_attempts').where({ tenant: TENANT }).delete();
    if (!redis) return;
    const queueKey = 'alga-psa:email-ratelimit:queue';
    const dataPrefix = 'alga-psa:email-ratelimit:data:';
    const ids = (await redis.zRange(queueKey, 0, -1)).filter((id) => id.startsWith(`${TENANT}:`));
    if (ids.length) await redis.multi().zRem(queueKey, ids).del(ids.map((id) => dataPrefix + id)).exec();
  });
  afterAll(async () => {
    await queue?.shutdown();
    await redis?.quit();
  });
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'alga-render-provenance-'));
    storage = new LocalStorageProvider({
      type: 'local', basePath: root, maxFileSize: 5 * 1024 * 1024, retentionDays: 1,
      allowedMimeTypes: ['application/pdf', 'image/png', 'image/jpeg', 'image/svg+xml'],
    });
    vi.spyOn(StorageProviderFactory, 'createProvider').mockResolvedValue(storage);
    admin = knexFactory({ client: 'pg', connection: url });
    await admin.raw('CREATE DATABASE ??', [database]);
    const testUrl = new URL(url!);
    testUrl.pathname = `/${database}`;
    db = knexFactory({ client: 'pg', connection: testUrl.toString() });
    await db.raw(`
      CREATE TABLE documents (
        tenant uuid NOT NULL, document_id uuid NOT NULL, document_name text,
        type_id uuid, user_id uuid, created_by uuid, order_number integer,
        file_id uuid, storage_path text, mime_type text, file_size integer, edited_by uuid, updated_at timestamptz,
        folder_path text, is_client_visible boolean, source_template_id text,
        source_template_version integer, rendered_locale text,
        PRIMARY KEY (tenant, document_id)
      );
      CREATE TABLE document_associations (
        tenant uuid NOT NULL, document_id uuid, entity_id uuid, entity_type text, is_entity_logo boolean,
        entity_logo_variant text, created_at timestamptz DEFAULT now(),
        FOREIGN KEY (tenant, document_id) REFERENCES documents (tenant, document_id)
      );
      CREATE TABLE quotes (tenant uuid, quote_id uuid, quote_number text, title text, status text, created_by uuid, client_id uuid);
      CREATE TABLE quote_items (tenant uuid, quote_id uuid, quote_item_id uuid, image_file_id uuid, image_document_id uuid,
        display_order integer, created_at timestamptz DEFAULT now());
      CREATE TABLE quote_decisions (tenant uuid, quote_id uuid, decision_id uuid, decision text,
        method text, contact_id uuid, signer_name text, signer_email text, signer_title text, ip text, decided_at timestamptz);
      CREATE TABLE quote_activities (tenant uuid, quote_id uuid, activity_id uuid DEFAULT gen_random_uuid(),
        activity_type text, description text, performed_by uuid, metadata jsonb, created_at timestamptz DEFAULT now());
      CREATE TABLE clients (tenant uuid, client_id uuid, client_name text, properties jsonb, locale text, invoice_template_id uuid);
      CREATE TABLE tenant_companies (tenant uuid, client_id uuid, is_default boolean, deleted_at timestamptz);
      CREATE TABLE algapay_invoice_delegations (tenant uuid, invoice_id uuid, delegation_id uuid, connection_id uuid, state text, coordination_state jsonb);
      CREATE TABLE algapay_delivery_records (tenant uuid);
      CREATE TABLE email_sending_logs (
        tenant uuid NOT NULL, provider_id text, provider_type text, message_id text, provider_message_id text,
        rfc_message_id text, from_address text, to_addresses json, cc_addresses json, bcc_addresses json,
        subject text, sent_at timestamptz, status text, entity_type text, entity_id uuid
      );
      CREATE TABLE tenant_email_templates (tenant uuid, name text, language_code text);
      CREATE TABLE system_email_templates (tenant uuid, name text, language_code text);
      CREATE TABLE tenant_settings (tenant uuid, settings jsonb);
      CREATE TABLE invoices (tenant uuid, invoice_id uuid, invoice_number text, client_id uuid, status text,
        invoice_date date, due_date date, currency_code text, subtotal bigint, tax bigint, total_amount bigint,
        credit_applied bigint, project_id uuid, payment_method text);
      CREATE TABLE client_locations (tenant uuid, client_id uuid, location_id uuid, address_line1 text,
        address_line2 text, address_line3 text, city text, state_province text, postal_code text,
        country_name text, is_billing_address boolean, is_default boolean);
      CREATE TABLE contacts (tenant uuid, client_id uuid, full_name text);
      CREATE TABLE invoice_templates (tenant uuid, template_id uuid, name text, version int, is_default boolean,
        "templateAst" jsonb, created_at timestamptz, updated_at timestamptz);
      CREATE TABLE standard_invoice_templates (LIKE invoice_templates, standard_invoice_template_code text);
      CREATE TABLE invoice_template_assignments (tenant uuid, scope_type text, scope_id uuid,
        template_source text, standard_invoice_template_code text, invoice_template_id uuid);
      CREATE TABLE invoice_charges (tenant uuid, item_id uuid, invoice_id uuid, billing_charge_type text,
        service_id uuid, client_contract_id uuid, adjustment_source_kind text, adjustment_source_id uuid,
        adjustment_source_revision int, adjustment_reason text, adjustment_period_start date, adjustment_period_end date,
        description text, is_discount boolean, discount_type text, discount_percentage numeric, applies_to_item_id uuid,
        applies_to_service_id uuid, is_manual_credit boolean, unit_code text, unit_label text, quantity numeric,
        unit_price bigint, total_price bigint, tax_amount bigint, net_amount bigint, is_manual boolean, is_taxable boolean,
        tax_region text, billing_profile_id uuid, manual_line_metadata jsonb, location_id uuid, bundle_presentation jsonb);
      CREATE TABLE service_catalog (tenant uuid, service_id uuid, item_kind text, sku text, service_name text);
      CREATE TABLE invoice_charge_details (tenant uuid, item_id uuid, item_detail_id uuid, config_id uuid,
        rate bigint, service_period_start date, service_period_end date, billing_timing text);
      CREATE TABLE invoice_charge_fixed_details (tenant uuid, item_detail_id uuid, allocated_amount bigint);
      CREATE TABLE contract_line_service_configuration (tenant uuid, config_id uuid, contract_line_id uuid);
      CREATE TABLE recurring_service_periods (tenant uuid, invoice_id uuid, service_period_start date,
        service_period_end date, invoice_window_start date, invoice_window_end date, cadence_owner text);
      CREATE TABLE invoice_time_entries (tenant uuid, item_id uuid, entry_id uuid, invoice_id uuid, work_item_snapshot jsonb);
      CREATE TABLE time_entries (tenant uuid, entry_id uuid, work_item_id uuid);
      CREATE TABLE projects (tenant uuid, project_id uuid, project_name text, project_number text);
      CREATE TABLE project_billing_configs (tenant uuid, config_id uuid, project_id uuid, billing_model text);
      CREATE TABLE project_billing_schedule_entries (tenant uuid, config_id uuid, phase_id uuid, invoice_id uuid, invoice_charge_id uuid);
      CREATE TABLE project_phases (tenant uuid, phase_id uuid, project_id uuid, phase_name text);
      CREATE TABLE project_tasks (tenant uuid, task_id uuid, phase_id uuid);
      CREATE TABLE tenants (tenant uuid, client_name text);
      CREATE TABLE sales_orders (tenant uuid, so_id uuid, so_number text, client_id uuid, total_amount bigint);
      CREATE TABLE jobs (tenant uuid NOT NULL, job_id uuid NOT NULL, type text, status text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz, metadata jsonb, PRIMARY KEY (tenant, job_id));
      CREATE TABLE job_details (tenant uuid NOT NULL, job_id uuid NOT NULL, detail_id uuid NOT NULL DEFAULT gen_random_uuid(),
        step_name text, status text, processed_at timestamptz, retry_count int, result jsonb,
        metadata jsonb, created_at timestamptz DEFAULT now());
      CREATE TABLE external_files (tenant uuid, file_id uuid, storage_path text,
        is_deleted boolean DEFAULT false, mime_type text, file_size integer, file_name text, original_name text,
        content_sha256 text, uploaded_by_id uuid, metadata jsonb, deleted_at timestamptz, deleted_by_id uuid);
      CREATE TABLE ticket_comment_attachments (tenant uuid, document_id uuid);
      CREATE TABLE comment_attachment_drafts (tenant uuid, document_id uuid);
      CREATE TABLE render_document_viewers (tenant uuid, user_id uuid, file_id uuid);
      CREATE TABLE document_types (tenant uuid, type_name text, type_id uuid);
      CREATE TABLE shared_document_types (type_name text, type_id uuid);
    `);
    if (distributed) {
      await db.raw('CREATE EXTENSION IF NOT EXISTS citus');
      await db.raw("SELECT create_distributed_table('tenants', 'tenant')");
      await db.raw("SELECT create_distributed_table('documents', 'tenant', shard_count => 4)");
      await db.raw("SELECT create_distributed_table('document_associations', 'tenant', colocate_with => 'documents')");
      await db.raw("SELECT create_distributed_table('algapay_invoice_delegations', 'tenant', colocate_with => 'documents')");
      await db.raw("SELECT create_distributed_table('algapay_delivery_records', 'tenant', colocate_with => 'documents')");
      await db.raw("SELECT create_distributed_table('email_sending_logs', 'tenant', colocate_with => 'documents')");
      const { rows } = await db.raw(`
        SELECT citus_version() AS version, distribution_column, shard_count::integer
        FROM citus_tables WHERE table_name = 'documents'::regclass AND citus_table_type = 'distributed'
      `);
      expect(rows).toEqual([{ version: expect.stringContaining('Citus'), distribution_column: 'tenant', shard_count: 4 }]);
      console.info('Distributed documents fixture', rows[0]);
    }
    console.info('PostgreSQL version', (await db.raw('SHOW server_version')).rows[0].server_version);
    await db('quotes').insert({ tenant: TENANT, quote_id: QUOTE, quote_number: 'Q-001', title: 'Proposal' });
    legacyBytes = await markedPdf('Previously issued proposal');
    await storage.upload(legacyBytes, legacy.storage_path, { mime_type: 'application/pdf' });
    await FileStoreModel.create(db, {
      fileId: legacy.file_id, file_name: legacy.storage_path.split('/').pop()!, original_name: legacy.document_name,
      mime_type: legacy.mime_type, file_size: legacyBytes.length, storage_path: legacy.storage_path, uploaded_by_id: USER,
    });
    await db('documents').insert(legacy);
    await db('document_associations').insert(legacyAssociation);
    await migration.up(db);
    await deliveryMigration.up(db);
    await deliveryAttemptsMigration.up(db);
    await issuedMigration.up(db);
    await attemptJournalMigration.up(db);
    await db.transaction(preparedAttemptMigration.up);
  });

  it('replays and rolls back issued identity and audit deduplication on tenant-scoped tables', async () => {
    await issuedMigration.down(db);
    expect(await db.schema.hasColumn('documents', 'issued_invoice_key')).toBe(false);
    expect(await db.schema.hasColumn('email_sending_logs', 'pdf_delivery_attempt_id')).toBe(false);
    await issuedMigration.up(db);
    await issuedMigration.up(db);
    const otherTenant = randomUUID();
    const key = 'fixture-issued-key';
    const attemptId = randomUUID();
    try {
      await db('documents').insert([
        { tenant: TENANT, document_id: randomUUID(), issued_invoice_key: key },
        { tenant: otherTenant, document_id: randomUUID(), issued_invoice_key: key },
      ]);
      await db('email_sending_logs').insert([
        { tenant: TENANT, pdf_delivery_attempt_id: attemptId },
        { tenant: otherTenant, pdf_delivery_attempt_id: attemptId },
      ]);
      await expect(db('documents').insert({
        tenant: TENANT, document_id: randomUUID(), issued_invoice_key: key,
      })).rejects.toMatchObject({ code: '23505' });
      await expect(db('email_sending_logs').insert({
        tenant: TENANT, pdf_delivery_attempt_id: attemptId,
      })).rejects.toMatchObject({ code: '23505' });
    } finally {
      await db('email_sending_logs').where({ pdf_delivery_attempt_id: attemptId }).delete();
      await db('documents').where({ issued_invoice_key: key }).delete();
    }
    await expectLegacyIntact();
  });

  it('reapplies and rolls back the delivery journal migration with tenant-scoped keys', async () => {
    const attemptId = randomUUID();
    const operationId = 'migration-reapply';
    const row = {
      attempt_id: attemptId, operation_id: operationId, generation_key: 'fixture',
      reservation: '{}', state: 'dispatching',
    };
    try {
      await attemptJournalMigration.up(db);
      const firstTenant = randomUUID();
      const secondTenant = randomUUID();
      await db('pdf_delivery_attempts').insert([{ ...row, tenant: firstTenant }, { ...row, tenant: secondTenant }]);
      expect(await db('pdf_delivery_attempts').where({ tenant: firstTenant, attempt_id: attemptId })).toHaveLength(1);
      await expect(db('pdf_delivery_attempts').insert({ ...row, tenant: firstTenant, attempt_id: randomUUID() }))
        .rejects.toMatchObject({ code: '23505' });
      if (distributed) {
        const { rows } = await db.raw("SELECT table_name FROM citus_tables WHERE table_name = 'pdf_delivery_attempts'::regclass");
        expect(rows).toHaveLength(1);
      }
      await attemptJournalMigration.down(db);
      await attemptJournalMigration.down(db);
      expect(await db.schema.hasTable('pdf_delivery_attempts')).toBe(false);
      expect(await db.schema.hasTable('pdf_delivery_job_operations')).toBe(false);
    } finally {
      await attemptJournalMigration.up(db);
      await db.transaction(preparedAttemptMigration.up);
    }
  });

  it('rolls back prepared PDF attempts into recoverable refusals', async () => {
    const attemptId = randomUUID();
    const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: attemptId });
    const row = { tenant: TENANT, attempt_id: attemptId, generation_key: 'migration-fixture', reservation: '{}', state: 'prepared' };
    await db.transaction(preparedAttemptMigration.up);
    await attempt().insert(row);
    try {
      await db.transaction(preparedAttemptMigration.down);
      expect(await attempt().first()).toMatchObject({ state: 'refusing', cleanup_only: true, failure_reason: 'preflight' });
      await expect(attempt().insert({ ...row, attempt_id: randomUUID() })).rejects.toMatchObject({ code: '23514' });
    } finally {
      await db.transaction(preparedAttemptMigration.up);
    }
  });

  it('replays and rolls back the invoice delivery migration without changing historical documents', async () => {
    await deliveryMigration.up(db);
    expect(await db.schema.hasColumn('documents', 'invoice_delivery_reserved')).toBe(true);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'invoice_attachment')).toBe(true);
    await deliveryMigration.down(db);
    expect(await db.schema.hasColumn('documents', 'invoice_delivery_reserved')).toBe(false);
    expect(await db.schema.hasColumn('algapay_delivery_records', 'invoice_attachment')).toBe(false);
    await expectLegacyIntact();
    await deliveryMigration.up(db);
  });

  it('preserves pending delivery protection when rolling back attempt tracking', async () => {
    await deliveryAttemptsMigration.up(db);
    const documentId = randomUUID();
    await db('documents').insert({
      tenant: TENANT, document_id: documentId, invoice_delivery_attempts: [randomUUID()],
    });
    const document = db('documents').where({ tenant: TENANT, document_id: documentId });
    try {
      await deliveryAttemptsMigration.down(db);
      await deliveryAttemptsMigration.down(db);
      expect(await db.schema.hasColumn('documents', 'invoice_delivery_attempts')).toBe(false);
      expect(await document.clone().first()).toMatchObject({ invoice_delivery_reserved: true });
      await expectLegacyIntact();
    } finally {
      await deliveryAttemptsMigration.up(db);
      await document.delete();
    }
  });

  describe('rollout and rollback', () => {
    beforeEach(async () => migration.down(db));

    it('applies fresh and replays without replacing the index or the issued artifact', async () => {
      await migration.up(db);
      await expectProvenanceSchema();
      const indexOid = () => db.raw('SELECT to_regclass(?)::oid AS oid', [indexName]);
      const original = (await indexOid()).rows;
      await migration.up(db);
      expect((await indexOid()).rows).toEqual(original);
      await expectLegacyIntact();
    });

    it.each([
      ['only the key', ['generation_key']],
      ['only the hash', ['generation_sha256']],
      ['both columns without an index', ['generation_key', 'generation_sha256']],
    ] as const)('recovers with %s and rolls back that partial state safely', async (_state, columns) => {
      const restorePartialState = async () => {
        for (const column of columns) {
          await db.raw(`ALTER TABLE documents ADD COLUMN ?? ${provenanceColumns[column]}`, [column]);
        }
      };
      await restorePartialState();
      await migration.down(db);
      expect(await db.schema.hasColumn('documents', 'generation_key')).toBe(false);
      expect(await db.schema.hasColumn('documents', 'generation_sha256')).toBe(false);
      await expectLegacyIntact();

      await restorePartialState();
      await migration.up(db);
      await expectProvenanceSchema();
      await expectLegacyIntact();
    });

    it.each(['retry', 'rollback'] as const)('recovers after a failed concurrent build via %s', async (recovery) => {
      await db.raw('ALTER TABLE documents ADD COLUMN generation_key text');
      const keyedDoc = (tenant: string, generation_key: string | null) => ({
        tenant, document_id: randomUUID(), generation_key,
      });
      const duplicate = keyedDoc(TENANT, 'rollout-test');
      await db('documents').insert(keyedDoc(TENANT, duplicate.generation_key));
      await db('documents').insert(duplicate);
      await expect(migration.up(db)).rejects.toMatchObject({ code: '23505' });
      expect(await indexState()).toMatchObject({ indisvalid: false });

      // Remove only the synthetic duplicate that made the build fail.
      await db('documents').where({ tenant: TENANT, document_id: duplicate.document_id }).delete();
      if (recovery === 'rollback') {
        await migration.down(db);
        await migration.down(db);
        expect(await indexState()).toBeUndefined();
        expect(await db.schema.hasColumn('documents', 'generation_key')).toBe(false);
        expect(await db.schema.hasColumn('documents', 'generation_sha256')).toBe(false);
        await expectLegacyIntact();
      }

      await migration.up(db);
      await expectProvenanceSchema();
      await db('documents').insert(keyedDoc(TENANT, 'verified-key'));
      await expect(db('documents').insert(keyedDoc(TENANT, 'verified-key'))).rejects.toMatchObject({ code: '23505' });
      await db('documents').insert(keyedDoc(randomUUID(), 'verified-key'));
      await db('documents').insert(keyedDoc(TENANT, null));
      await db('documents').insert(keyedDoc(TENANT, null));
      await expectLegacyIntact();
    });
  });

  afterEach(() => {
    logoUrl = null;
    clientViewer = false;
    sendEmail.mockReset();
  });

  afterAll(async () => {
    await browserPoolService.cleanup();
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    await db?.destroy();
    await admin?.raw('DROP DATABASE IF EXISTS ??', [database]);
    await admin?.destroy();
  });

  it('reserves one identity across concurrent finalizations and replaces invalid keyed artifacts', async () => {
    const service = createPDFGenerationService(TENANT);
    const upload = await competingUpload(QUOTE, 'quote', 'Proposal-signed.pdf');
    const options = {
      quoteId: QUOTE, userId: USER, quoteDecisionId: DECISION, quoteVariant: 'signed' as const,
      acceptance: { acceptedAt: '2026-12-27T00:00:00Z', method: 'email_link' },
    };
    const [first, concurrent] = await Promise.all([service.generateAndStore(options), service.generateAndStore(options)]);
    expect(first.document_id).not.toBe(upload.documentId);
    expect(first.document_id).toBe(concurrent.document_id);
    const bytes = await storage.download(first.storage_path);
    expect(first.generation_sha256).toBe(sha256(bytes));
    expect(await pdfText(bytes)).toContain(fixtureHeading);
    expect(await service.generateAndStore(options)).toMatchObject({ document_id: first.document_id, file_id: first.file_id });
    expect(await keyedDocuments(DECISION)).toHaveLength(1);

    await writeFile(join(root, first.storage_path), upload.bytes);
    const afterContentChange = await service.generateAndStore(options);
    expect(afterContentChange.document_id).not.toBe(first.document_id);
    expect(await pdfText(await storage.download(afterContentChange.storage_path))).toContain(fixtureHeading);

    await db('documents').where({ tenant: TENANT, document_id: afterContentChange.document_id })
      .update({ mime_type: 'text/plain' });
    const afterMimeChange = await service.generateAndStore(options);
    expect(afterMimeChange.document_id).not.toBe(afterContentChange.document_id);

    await db('documents').where({ tenant: TENANT, document_id: afterMimeChange.document_id })
      .update({ generation_key: 'wrong-key' });
    const afterKeyChange = await service.generateAndStore(options);
    expect(afterKeyChange.document_id).not.toBe(afterMimeChange.document_id);
    expect(await keyedDocuments(DECISION)).toHaveLength(1);
    await expectUploadIntact(upload);
  }, 45_000);

  it.each([
    ['invoice', 'open'],
    ['quote', 'consume'],
    ['invoice', 'transaction'],
  ] as const)('preserves an issued %s during a storage failure at %s', async (kind, failure) => {
    const entityId = randomUUID();
    const invoice = kind === 'invoice';
    const invoiceNumber = 'OUTAGE-101';
    const decisionId = randomUUID();
    const table = invoice ? 'invoices' : 'quotes';
    const entity = db(table).where({ tenant: TENANT, [invoice ? 'invoice_id' : 'quote_id']: entityId });
    await db(table).insert(invoice
      ? { tenant: TENANT, invoice_id: entityId, invoice_number: invoiceNumber, client_id: CLIENT, status: 'sent' }
      : { tenant: TENANT, quote_id: entityId, title: 'Original quote', client_id: CLIENT, created_by: USER });
    const options = invoice ? { invoiceId: entityId, invoiceNumber, userId: USER } : {
      quoteId: entityId, userId: USER, quoteVariant: 'signed' as const, quoteDecisionId: decisionId,
      acceptance: { acceptedAt: '2026-12-27T00:00:00Z', method: 'email_link', signerName: 'Original signer' },
    };
    const service = createPDFGenerationService(TENANT);

    if (invoice) {
      const renderInvoice = vi.spyOn(PDFGenerationService.prototype as unknown as Record<'getInvoiceHtml', () => Promise<unknown>>, 'getInvoiceHtml')
        .mockImplementation(async () => {
          const { invoice_number } = await entity.clone().first();
          const ast = template({ id: 'number', type: 'text', content: { type: 'literal', value: invoice_number } });
          const htmlContent = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}));
          return { htmlContent, templateAst: ast, templateId: null, templateVersion: null };
        });
      onTestFinished(() => { renderInvoice.mockRestore(); });
    }

    const original = await service.generateAndStore(options);
    const originalBytes = await storage.download(original.storage_path);
    const documents = () => db('documents as d')
      .join('document_associations as a', function () {
        this.on('d.tenant', 'a.tenant').andOn('d.document_id', 'a.document_id');
      })
      .where({ 'a.tenant': TENANT, 'a.entity_id': entityId, 'a.entity_type': kind })
      .select('d.document_id', 'd.file_id', 'd.generation_key', 'd.generation_sha256', 'd.is_client_visible');
    const associations = () => db('document_associations').where({ tenant: TENANT, document_id: original.document_id })
      .orderBy(['entity_type', 'entity_id']);
    const originalAssociations = await associations();
    const [identity] = await documents();
    expect(identity).toMatchObject({
      document_id: original.document_id, file_id: original.file_id,
      generation_key: expect.any(String), generation_sha256: sha256(originalBytes),
    });

    if (invoice && failure !== 'transaction') await publishGeneratedDocumentsToClient(TENANT, 'invoice', entityId);

    await entity.clone().update(invoice ? { invoice_number: 'CHANGED-102' } : { title: 'Changed quote' });
    const currentOptions = invoice ? options : {
      ...options, acceptance: { acceptedAt: '2026-12-27T00:00:00Z', method: 'email_link', signerName: 'Changed signer' },
    };

    const outage = new Error('fixture: issued storage read unavailable');
    const getReadStream = storage.getReadStream.bind(storage);
    const read = vi.spyOn(storage, 'getReadStream').mockImplementation(async (path, range, signal) => {
      if (path !== original.storage_path) return getReadStream(path, range, signal);
      if (failure === 'open') throw outage;
      return Readable.from((async function* () {
        yield originalBytes.subarray(0, 32);
        throw outage;
      })());
    });
    const uploadBytes = storage.upload.bind(storage);
    const upload = vi.spyOn(storage, 'upload');
    if (failure === 'transaction') {
      // The first lookup sees a draft. Another request publishes it while the
      // new bytes are uploaded, so only the locked lookup sees an issued PDF.
      upload.mockImplementationOnce(async (...args) => {
        const uploaded = await uploadBytes(...args);
        await publishGeneratedDocumentsToClient(TENANT, 'invoice', entityId);
        return uploaded;
      });
    }
    onTestFinished(() => { read.mockRestore(); upload.mockRestore(); });

    const attempt = invoice
      ? getStoredInvoicePdf({ tenant: TENANT, invoiceId: entityId, invoiceNumber, userId: USER })
      : service.generateAndStore(currentOptions);
    await expect(attempt).rejects.toMatchObject({
      name: 'GeneratedPdfVerificationUnavailableError', retryable: true, cause: outage,
    });
    expect(read.mock.calls.map(([path]) => path)).toEqual([original.storage_path]);
    expect(upload).toHaveBeenCalledTimes(failure === 'transaction' ? 1 : 0);
    if (failure === 'transaction') {
      const { path } = await upload.mock.results[0].value;
      const staged = await db('external_files').where({ tenant: TENANT, storage_path: path }).first();
      expect(staged).toMatchObject({ is_deleted: true });
      expect(await db('documents').where({ tenant: TENANT, file_id: staged.file_id })).toHaveLength(0);
    }
    expect(await documents()).toEqual([{ ...identity, is_client_visible: true }]);
    expect(await associations()).toEqual(originalAssociations);
    read.mockRestore();

    const recovered = await service.generateAndStore(currentOptions);
    expect(recovered).toMatchObject({ document_id: original.document_id, file_id: original.file_id });
    await expect(readGeneratedPdfForDelivery(recovered)).resolves.toEqual(originalBytes);
    expect(await documents()).toEqual([{ ...identity, is_client_visible: true }]);
    expect(await associations()).toEqual(originalAssociations);
  }, 45_000);

  it.each(['invoice', 'sales_order'] as const)('ignores a file-backed same-name %s document', async (kind) => {
    const service = createPDFGenerationService(TENANT);
    const entityId = randomUUID();
    const invoice = kind === 'invoice';
    const title = invoice ? 'Invoice_100.pdf' : 'SalesOrder_100.pdf';
    await db(invoice ? 'invoices' : 'sales_orders').insert(invoice
      ? { tenant: TENANT, invoice_id: entityId, invoice_number: '100', client_id: CLIENT }
      : { tenant: TENANT, so_id: entityId, so_number: '100', client_id: CLIENT });
    const upload = await competingUpload(entityId, kind, title);

    // Adapt the fixture's minimal business fields into HTML. The production
    // Chromium render, lookup, artifact writes and refresh all run unchanged.
    const ast = template();
    const htmlContent = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}));
    const htmlMethod = invoice ? 'getInvoiceHtml' : 'getSalesOrderHtml';
    const loadHtml = vi.spyOn(service as unknown as Record<typeof htmlMethod, () => Promise<unknown>>, htmlMethod)
      .mockResolvedValue({ htmlContent, templateAst: ast, templateId: null, templateVersion: null });
    const options = { userId: USER, ...(invoice ? { invoiceId: entityId } : { salesOrderId: entityId }) };
    const rendered = await service.generateAndStore(options);
    expect(rendered.document_id).not.toBe(upload.documentId);
    expect(await pdfText(await storage.download(rendered.storage_path))).toContain(fixtureHeading);
    expect((await db('documents').where({ tenant: TENANT, document_id: rendered.document_id }).first()).generation_key).toContain(kind);

    await db('documents').where({ tenant: TENANT, document_id: rendered.document_id }).update({ is_client_visible: true });
    expect(await service.generateAndStore(options)).toMatchObject({ file_id: rendered.file_id });
    expect(loadHtml).toHaveBeenCalledOnce();
    await expectUploadIntact(upload);
  }, 30_000);

  async function invoiceDeliveryFixture(invoiceNumber: string) {
    const invoiceId = randomUUID();
    const options = { invoiceId, invoiceNumber, userId: USER };
    await db('clients').insert({ tenant: TENANT, client_id: CLIENT, client_name: 'Race fixture' });
    onTestFinished(async () => { await db('clients').where({ tenant: TENANT, client_id: CLIENT, client_name: 'Race fixture' }).delete(); });
    await db('invoices').insert({
      tenant: TENANT, invoice_id: invoiceId, invoice_number: invoiceNumber, client_id: CLIENT,
      status: 'sent', currency_code: 'USD', subtotal: 10000, tax: 0, total_amount: 10000,
    });
    const jobId = randomUUID();
    return {
      options,
      jobId,
      doc: () => db('documents').where({ tenant: TENANT, document_name: `Invoice_${invoiceNumber}.pdf` }).first(),
      deliver: (path: 'immediate' | 'background', executionId = randomUUID()) => path === 'immediate'
        ? sendInvoiceEmailAction([invoiceId])
        : InvoiceEmailHandler.handle(executionId, {
          jobServiceId: jobId, tenantId: TENANT, invoiceIds: [invoiceId], includeCopies: false,
          metadata: { tenantId: TENANT, user_id: USER },
          steps: ['pdf', 'email'].map((type) => ({ stepName: type, type, metadata: { invoiceId } })),
        }),
    };
  }

  function mockInvoiceDeliveryRender(text: (actorType?: string | null) => string | Promise<string>) {
    const render = vi.spyOn(PDFGenerationService.prototype as unknown as Record<
      'getInvoiceHtml',
      (invoiceId: string, templateId: unknown, locale: unknown, dateFormat: unknown,
        options?: { actor?: { user_type?: string | null } }) => Promise<unknown>
    >, 'getInvoiceHtml').mockImplementation(async (_id, _templateId, _locale, _dateFormat, options) => {
      const ast = template({ id: 'marker', type: 'text', content: { type: 'literal', value: await text(options?.actor?.user_type) } });
      return { htmlContent: await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {})),
        templateAst: ast, templateId: null, templateVersion: null };
    });
    onTestFinished(() => { render.mockRestore(); });
    return render;
  }

  it.runIf(Boolean(redisUrl))('releases an expired preparation after the database fails before dispatch', async () => {
    const fixture = await invoiceDeliveryFixture('EXPIRED-PREPARATION');
    let total = 10000;
    mockInvoiceDeliveryRender(() => `Total ${total}`);
    const connection = vi.spyOn(databaseAccess, 'createTenantKnex');
    const originalPrepare = pdfGeneration.prepareInvoicePdfAttachment;
    const prepare = vi.spyOn(pdfGeneration, 'prepareInvoicePdfAttachment');
    let prepared!: Awaited<ReturnType<typeof originalPrepare>>;
    prepare.mockImplementationOnce(async (...args) => {
      prepared = await originalPrepare(...args);
      connection.mockRejectedValue(new Error('Database unavailable after preparation commits'));
      return prepared;
    });
    try {
      await expect(fixture.deliver('immediate')).resolves.toMatchObject({ failureCount: 1 });
    } finally {
      prepare.mockRestore();
      connection.mockRestore();
    }

    const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: prepared.attemptId });
    expect(await attempt().first()).toMatchObject({
      state: 'prepared', reservation: { ...prepared.identity, attemptId: prepared.attemptId },
      next_recovery_at: expect.any(Date), lease_until: expect.any(Date),
    });
    expect(await fixture.doc()).toMatchObject({ invoice_delivery_attempts: [prepared.attemptId], is_client_visible: false });
    const worker = await freshDeliveryWorker();
    expect(await worker.processReady()).toBe(0);
    expect(await attempt().first()).toMatchObject({ state: 'prepared' });

    await attempt().update({ lease_until: new Date(0), next_recovery_at: new Date(0) });
    for (let sweep = 0; sweep < 3; sweep++) {
      expect(await (await freshDeliveryWorker()).processReady()).toBe(0);
    }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await attempt().first()).toMatchObject({
      state: 'refused', cleanup_only: true, failure_reason: 'preflight', next_recovery_at: null,
    });
    expect(await fixture.doc()).toMatchObject({ invoice_delivery_attempts: [], is_client_visible: false });
    total = 20000;
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.deliver('immediate')).resolves.toMatchObject({ successCount: 1 });
    expect(await pdfText(sendEmail.mock.calls[0][0].attachments[0].content)).toContain('Total 20000');
    expect(sendEmail).toHaveBeenCalledOnce();
  }, 45_000);

  it.runIf(Boolean(redisUrl))('rolls back the PDF pin if its prepared journal write fails', async () => {
    const fixture = await invoiceDeliveryFixture('ATOMIC-PREPARATION');
    mockInvoiceDeliveryRender(() => 'Atomic PDF preparation');
    const constraint = 'fixture_fail_prepared_journal';
    await db.raw("ALTER TABLE pdf_delivery_attempts ADD CONSTRAINT ?? CHECK (state <> 'prepared') NOT VALID", [constraint]);
    try {
      await expect(fixture.deliver('immediate')).resolves.toMatchObject({ failureCount: 1 });
    } finally {
      await db.raw('ALTER TABLE pdf_delivery_attempts DROP CONSTRAINT ??', [constraint]);
    }
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await fixture.doc()).toMatchObject({ invoice_delivery_attempts: null, is_client_visible: false });
    expect(await db('pdf_delivery_attempts').where({ tenant: TENANT })).toEqual([]);
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.deliver('immediate')).resolves.toMatchObject({ successCount: 1 });
    expect(sendEmail).toHaveBeenCalledOnce();
  }, 45_000);

  it.runIf(Boolean(redisUrl)).each([
    'dispatch write', 'enqueue acknowledgement', 'legacy adoption', 'legacy dispatch write',
  ] as const)(
    'recovers the same queued PDF after a failed %s without duplicating delivery',
    async (fault) => {
      const fixture = await invoiceDeliveryFixture(`RECOVER-QUEUED-${fault.toUpperCase().replaceAll(' ', '-')}`);
      mockInvoiceDeliveryRender(() => 'Reserved queued PDF');
      const worker = await freshDeliveryWorker(fault === 'legacy adoption' ? 1 : undefined);
      const provider = vi.fn();
      let reservedParams!: BaseEmailParams;
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        reservedParams = params;
        await worker.enqueue(TENANT, params);
        if (fault === 'enqueue acknowledgement') await redis.disconnect();
        return { success: true, queued: true };
      }).mockImplementation(async (params, begin, observe) => {
        if (!await begin()) return { success: false, metadata: { definitelyNotSent: true, errorCode: 'DISPATCH_CLAIM_LOST' } };
        provider(params);
        const receipt = { success: true, providerMessageId: 'queued-recovery-accepted' };
        await observe(receipt);
        return receipt;
      });
      try {
        await expect(fixture.deliver('immediate')).resolves.toMatchObject({ pendingCount: 1 });
      } finally {
        if (!redis.isOpen) await redis.connect();
      }

      const identity = reservedParams.invoicePdfReservation!;
      const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: identity.attemptId });
      const dispatchKey = `alga-psa:email-ratelimit:dispatch:${identity.generationKey}`;
      const { queued_entry: entry } = await attempt().first();
      expect(await attempt().first()).toMatchObject({ state: 'queued' });
      if (fault.startsWith('legacy')) await attempt().delete();
      if (fault !== 'enqueue acknowledgement') {
        const constraint = 'fixture_fail_queued_dispatch';
        const unavailableState = fault === 'legacy adoption' ? 'queued' : 'dispatching';
        await db.raw(`ALTER TABLE pdf_delivery_attempts ADD CONSTRAINT ?? CHECK (state <> '${unavailableState}') NOT VALID`, [constraint]);
        try {
          expect(await worker.processReady()).toBe(0);
          if (fault === 'legacy adoption') {
            expect(await attempt().first()).toBeUndefined();
            expect(await redis.get(dispatchKey)).toBeNull();
            expect(await redis.zScore('alga-psa:email-ratelimit:queue', entry.id)).not.toBeNull();
            expect(JSON.parse((await redis.get(`alga-psa:email-ratelimit:data:${entry.id}`))!))
              .toMatchObject({ retryCount: 0, params: { invoicePdfReservation: identity } });
          } else {
            expect(await attempt().first()).toMatchObject({
              state: 'queued', queued_entry: { id: entry.id, params: { invoicePdfReservation: identity } },
            });
          }
        } finally {
          await db.raw('ALTER TABLE pdf_delivery_attempts DROP CONSTRAINT ??', [constraint]);
        }
      }
      if (fault !== 'legacy adoption') {
        expect(await redis.get(dispatchKey)).toMatch(new RegExp(`\\|${identity.attemptId}$`));
      }
      expect(provider).not.toHaveBeenCalled();
      if (fault === 'enqueue acknowledgement') {
        // A ready retry can run before the journal's next recovery sweep.
        expect(await worker.processReady()).toBe(1);
      }

      for (let sweep = 0; sweep < 3; sweep++) {
        const restarted = await freshDeliveryWorker();
        await attempt().where('state', 'queued').update({ next_recovery_at: new Date(0) });
        await restarted.processReady();
      }
      expect(provider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        attachments: reservedParams.attachments,
      }));
      expect(await attempt().first()).toMatchObject({
        state: 'accepted', receipt: { providerMessageId: 'queued-recovery-accepted' },
        reservation: { documentId: identity.documentId, fileId: identity.fileId, sha256: identity.sha256 },
      });
      expect(await fixture.doc()).toMatchObject({
        document_id: identity.documentId, file_id: identity.fileId, generation_sha256: identity.sha256,
        is_client_visible: true, invoice_delivery_attempts: [],
      });
      expect(await redis.get(dispatchKey)).toBeNull();
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)(
    'keeps %s delivery pending when the journal write after durable enqueue fails',
    async (path) => {
      const { options, jobId, doc, deliver } = await invoiceDeliveryFixture(`QUEUE-WRITE-FAILURE-${path}`);
      if (path === 'background') {
        await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
        const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
        const service = await JobService.create();
        updateJobStatus.mockImplementation(service.updateJobStatus.bind(service));
        onTestFinished(() => { updateJobStatus.mockReset(); });
      }
      mockInvoiceDeliveryRender(() => 'Durably queued invoice');
      const worker = await freshDeliveryWorker();
      const lookup = vi.spyOn(databaseAccess, 'createTenantKnex');
      onTestFinished(() => lookup.mockRestore());
      const outage = vi.fn(async () => { throw new Error('PostgreSQL unavailable after durable enqueue'); });
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        await worker.enqueue(TENANT, params);
        lookup.mockImplementationOnce(outage);
        return { success: true, queued: true };
      });
      const result = await deliver(path);
      expect(outage).toHaveBeenCalledOnce();
      const original = sendEmail.mock.calls[0][0] as BaseEmailParams;
      const identity = original.invoicePdfReservation!;
      const pending = path === 'immediate'
        ? { pending: true, success: false }
        : { status: 'pending', deliveryAttemptId: identity.attemptId };
      expect(result).toMatchObject({
        successCount: 0, pendingCount: 1, failureCount: 0, uncertainCount: 0, results: [pending],
      });
      expect('results' in result && result.results[0]).not.toHaveProperty('error');
      expect('results' in result && result.results[0]).not.toHaveProperty('guidance');
      if (path === 'background') {
        await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
          deliverySummary: { pendingCount: 1, failureCount: 0, results: [pending] },
        });
      }
      const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: identity.attemptId });
      const { queued_entry: entry } = await attempt().first();
      expect(entry.params).toMatchObject({ invoicePdfReservation: identity, entityId: options.invoiceId });
      expect(JSON.parse((await redis.get(`alga-psa:email-ratelimit:data:${entry.id}`))!))
        .toMatchObject({ id: entry.id, params: { invoicePdfReservation: identity } });
      expect(await doc()).toMatchObject({ invoice_delivery_attempts: [identity.attemptId], is_client_visible: false });

      const provider = vi.fn();
      const publish = vi.spyOn(pdfGeneration, 'publishPdfAttachment');
      onTestFinished(() => publish.mockRestore());
      sendEmail.mockImplementation(async (params, begin, observe) => {
        if (!await begin()) return { success: false, metadata: { definitelyNotSent: true, errorCode: 'DISPATCH_CLAIM_LOST' } };
        provider(params);
        const receipt = { success: true, providerMessageId: 'accepted-after-db-outage' };
        await observe(receipt);
        return receipt;
      });
      expect(await (await freshDeliveryWorker()).processReady()).toBe(1);
      const settled = await attempt().first();
      expect(settled).toMatchObject({
        state: 'accepted', queued_entry: null, receipt: { providerMessageId: 'accepted-after-db-outage' },
      });
      await (await freshDeliveryWorker()).processReady();
      expect(await attempt().first()).toMatchObject({ state: 'accepted', receipt: settled.receipt });
      expect(provider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        invoicePdfReservation: identity, attachments: original.attachments,
      }));
      expect(publish).toHaveBeenCalledOnce();
      expect(await doc()).toMatchObject({ document_id: identity.documentId, is_client_visible: true, invoice_delivery_attempts: [] });
      if (path === 'background') {
        await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
          deliverySummary: { pendingCount: 0, successCount: 1, results: [{ status: 'sent', deliveryAttemptId: identity.attemptId }] },
        });
      }
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl))('keeps a claimed delayed dispatch when the enqueue caller returns', async () => {
    const fixture = await invoiceDeliveryFixture('QUEUE-DISPATCH-OVERLAP');
    mockInvoiceDeliveryRender(() => 'Reserved PDF during enqueue overlap');
    const worker = await freshDeliveryWorker();
    const provider = vi.fn();
    const started = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    let processing: Promise<number> | undefined;
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
      await worker.enqueue(TENANT, params);
      processing = worker.processReady();
      await Promise.race([started.promise, processing.then(() => { throw new Error('Queued provider did not start'); })]);
      return { success: true, queued: true };
    }).mockImplementation(async (params, begin, observe) => {
      if (!await begin()) return { success: false, metadata: { definitelyNotSent: true, errorCode: 'DISPATCH_CLAIM_LOST' } };
      provider(params);
      started.resolve();
      await complete.promise;
      const receipt = { success: true, providerMessageId: 'overlapping-queue-accepted' };
      await observe(receipt);
      return receipt;
    });
    const journal = () => db('pdf_delivery_attempts').where({
      tenant: TENANT, attempt_id: sendEmail.mock.calls[0][0].invoicePdfReservation.attemptId,
    });
    try {
      await expect(fixture.deliver('immediate')).resolves.toMatchObject({ pendingCount: 1 });
      expect(await journal().first()).toMatchObject({ state: 'dispatching', immediate: false, queued_entry: null });
    } finally {
      complete.resolve();
      await processing;
    }
    expect(await journal().first()).toMatchObject({ state: 'accepted' });
    expect(await worker.processReady()).toBe(0);
    expect(provider).toHaveBeenCalledOnce();
  }, 45_000);

  it.runIf(Boolean(redisUrl))('blocks an unrelated scheduled send while the same PDF is being published', async () => {
    const fixture = await invoiceDeliveryFixture('UNRELATED-SAME-PDF');
    mockInvoiceDeliveryRender(() => 'Same PDF, different send');
    const publish = vi.spyOn(pdfGeneration, 'publishPdfAttachment').mockRejectedValueOnce(new Error('temporary filing outage'));
    onTestFinished(() => { publish.mockRestore(); });
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.deliver('immediate')).resolves.toMatchObject({
      successCount: 1, results: [{ finalizationPending: true }],
    });
    const original = sendEmail.mock.calls[0][0].invoicePdfReservation!;
    const journal = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: original.attemptId });
    expect(await journal().first()).toMatchObject({ state: 'accepting', jobs: {} });

    const executionId = randomUUID();
    await expect(fixture.deliver('background', executionId)).rejects.toThrow('Resolve the previous delivery');
    expect(updateJobStatus).toHaveBeenCalledWith(fixture.jobId, 'failed', expect.objectContaining({
      deliverySummary: expect.objectContaining({
        successCount: 0, failureCount: 1, pendingCount: 0, uncertainCount: 0,
        results: [expect.objectContaining({ status: 'failed', guidance: 'previousDeliveryPending' })],
      }),
    }));
    expect(await journal().first()).toMatchObject({ state: 'accepting', jobs: {} });
    expect(await db('pdf_delivery_job_operations').where({ tenant: TENANT, attempt_id: original.attemptId })).toEqual([]);
    expect(await fixture.doc()).toMatchObject({ invoice_delivery_attempts: [original.attemptId] });
    expect(sendEmail).toHaveBeenCalledOnce();

    await journal().update({ next_recovery_at: new Date(0) });
    const restarted = await freshDeliveryWorker();
    await restarted.processReady();
    expect(await journal().first()).toMatchObject({ state: 'accepted' });
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.deliver('background', executionId)).resolves.toMatchObject({ successCount: 1 });
    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(sendEmail.mock.calls[1][0].invoicePdfReservation.attemptId).not.toBe(original.attemptId);
    await expect(fixture.deliver('background', executionId)).resolves.toMatchObject({ successCount: 1 });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  }, 45_000);

  async function expectFailedInvoiceDelivery(
    fixture: Awaited<ReturnType<typeof invoiceDeliveryFixture>>,
    path: 'immediate' | 'background',
    message: string,
  ) {
    const result = fixture.deliver(path);
    if (path === 'immediate') await expect(result).resolves.toMatchObject({ failureCount: 1 });
    else await expect(result).rejects.toThrow(message);
  }

  it.runIf(Boolean(redisUrl)).each([
    ['immediate', 'refusal'], ['background', 'refusal'],
    ['immediate', 'cancelled'], ['background', 'cancelled'],
  ] as const)('refreshes after an %s delivery %s and issues the retry attachment', async (path, outcome) => {
    const fixture = await invoiceDeliveryFixture(`FAIL-${path}-${outcome}`);
    const { options, doc, deliver } = fixture;
    const invoice = () => db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId });
    mockInvoiceDeliveryRender(async (actorType) => {
      const { total_amount } = await invoice().first('total_amount');
      return `${actorType === 'client' ? 'Client' : 'Staff'} render ${total_amount}`;
    });
    const metadata = { definitelyNotSent: true };
    const reason = outcome === 'cancelled' ? 'Sender cancelled before dispatch' : 'Sender refused the message';
    if (outcome === 'cancelled') {
      sendEmail.mockRejectedValueOnce(Object.assign(new Error(reason), { metadata }));
    } else {
      sendEmail.mockResolvedValueOnce({ success: false, queued: false, error: reason, metadata });
    }
    await expectFailedInvoiceDelivery(fixture, path, reason);
    expect(sendEmail).toHaveBeenCalledOnce();
    const original = await doc();
    expect(original).toMatchObject({ is_client_visible: false, invoice_delivery_attempts: [] });
    const rejectedBytes = sendEmail.mock.calls[0][0].attachments[0].content;
    expect(await pdfText(rejectedBytes)).toContain('Staff render 10000');

    await invoice().update({ total_amount: 20000 });
    const fresh = await createPDFGenerationService(TENANT).generateAndStore({
      ...options, regenerate: true,
    });
    expect(await pdfText(await readGeneratedPdfForDelivery(fresh))).toContain('Staff render 20000');
    expect(fresh.file_id).not.toBe(original.file_id);

    clientViewer = true;
    const download = await downloadClientInvoicePdf(options.invoiceId);
    expect(download).toMatchObject({ success: true });
    if (!('pdfData' in download) || !download.pdfData) throw new Error('Expected a client PDF');
    expect(await pdfText(Buffer.from(download.pdfData))).toContain('Client render 20000');
    expect(await doc()).toMatchObject({ file_id: fresh.file_id, is_client_visible: false });

    clientViewer = false;
    sendEmail.mockResolvedValueOnce({ success: true });
    await deliver(path);
    expect(sendEmail).toHaveBeenCalledTimes(2);
    const attachments = sendEmail.mock.calls[1][0].attachments;
    expect(attachments).toHaveLength(1);
    const retryBytes = attachments[0].content;
    expect(await pdfText(retryBytes)).toContain('Staff render 20000');
    const issued = await doc();
    expect(issued).toMatchObject({ is_client_visible: true, generation_sha256: sha256(retryBytes) });
    clientViewer = true;
    expect(await downloadClientInvoicePdf(options.invoiceId)).toMatchObject({
      success: true, documentId: issued.document_id, pdfData: Array.from(retryBytes),
    });
  }, 45_000);

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)(
    'recovers a refused %s invoice after database access returns',
    async (path) => {
      await freshDeliveryWorker(undefined, true);
      const fixture = await invoiceDeliveryFixture(`REFUSED-DB-${path}`);
      const { options, doc, deliver } = fixture;
      const service = createPDFGenerationService(TENANT);
      const invoice = () => db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId });
      mockInvoiceDeliveryRender(async () => `Invoice total ${(await invoice().first()).total_amount}`);
      const active = await prepareInvoicePdfAttachment(TENANT, options.invoiceId, await service.generateAndStore(options));
      const connection = vi.spyOn(databaseAccess, 'createTenantKnex');
      sendEmail.mockImplementationOnce(async () => {
        connection.mockRejectedValue(new Error('Reservation write unavailable'));
        return { success: false, error: 'Confirmed refusal', metadata: { definitelyNotSent: true } };
      });
      try {
        const attempts = (await doc()).invoice_delivery_attempts;
        expect(attempts).toHaveLength(1);
        const result = await deliver(path);
        const [attemptId] = (await doc()).invoice_delivery_attempts.filter((id: string) => !attempts.includes(id));
        expect(attemptId).toBeDefined();
        expect(result).toMatchObject({
          successCount: 0, failureCount: 0, uncertainCount: 1,
          results: [{
            ...(path === 'immediate' ? { success: false, uncertain: true } : { status: 'uncertain' }),
            manualReconciliationReference: attemptId,
          }],
        });
        expect(await queue.getStats()).toMatchObject({ pendingCount: 1 });
      } finally {
        connection.mockRestore();
      }
      await invoice().update({ total_amount: 20000 });
      await expectFailedInvoiceDelivery(fixture, path, 'reservation cleanup finishes');
      expect(sendEmail).toHaveBeenCalledOnce();
      expect((await doc()).invoice_delivery_attempts).toHaveLength(2);

      const recovery = await freshDeliveryWorker(undefined, true);
      expect(await recovery.processReady()).toBe(0);
      const due = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 70_000);
      try {
        expect(await recovery.processReady()).toBe(1);
      } finally {
        due.mockRestore();
      }
      expect(sendEmail).toHaveBeenCalledOnce();
      expect(await doc()).toMatchObject({ invoice_delivery_attempts: [active.attemptId], is_client_visible: false });
      await active.release();
      sendEmail.mockResolvedValueOnce({ success: true });
      await deliver(path);
      const bytes = sendEmail.mock.calls[1][0].attachments[0].content as Buffer;
      expect(await pdfText(bytes)).toContain('Invoice total 20000');
      const issued = await doc();
      expect(await storage.download(issued.storage_path)).toEqual(bytes);
      expect(issued).toMatchObject({ generation_sha256: sha256(bytes), invoice_delivery_attempts: [], is_client_visible: true });
      expect(await recovery.getStats()).toMatchObject({ pendingCount: 0 });
      expect(sendEmail).toHaveBeenCalledTimes(2);
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each([
    ['immediate', 'queued'], ['background', 'ambiguous'],
  ] as const)('keeps %s %s PDF protection while a separate failed send releases its own attempt', async (path, outcome) => {
    const fixture = await invoiceDeliveryFixture(`PIN-${path}`);
    const { options, doc } = fixture;
    let marker = 'Original staff render';
    mockInvoiceDeliveryRender((actorType) => actorType === 'client' ? 'Fresh client render' : marker);
    if (outcome === 'queued') sendEmail.mockResolvedValueOnce({ success: true, queued: true });
    else sendEmail.mockRejectedValueOnce(new Error('Connection lost during delivery'));
    if (outcome === 'queued') {
      await expect(fixture.deliver(path)).resolves.toMatchObject({ pendingCount: 1, failureCount: 0 });
    } else {
      await expect(fixture.deliver(path)).resolves.toMatchObject({
        results: [expect.objectContaining({ status: 'uncertain' })],
        uncertainCount: 1, failureCount: 0,
      });
    }
    const original = await doc();
    expect(original.invoice_delivery_attempts).toHaveLength(1);

    if (outcome === 'queued') {
      sendEmail.mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } });
      await expectFailedInvoiceDelivery(fixture, path, 'Failed to send invoice email');
      expect(sendEmail).toHaveBeenCalledTimes(2);
    } else {
      await expect(fixture.deliver(path)).rejects.toThrow('Resolve the previous delivery');
      expect(sendEmail).toHaveBeenCalledTimes(1);
    }
    expect(await doc()).toMatchObject({
      invoice_delivery_attempts: original.invoice_delivery_attempts,
      is_client_visible: false,
    });
    marker = 'Changed staff render';
    const service = createPDFGenerationService(TENANT);
    expect(await service.generateAndStore({ ...options, regenerate: true })).toMatchObject({ file_id: original.file_id });
    clientViewer = true;
    const download = await downloadClientInvoicePdf(options.invoiceId);
    expect(download).toMatchObject({ success: true });
    if (!('pdfData' in download) || !download.pdfData) throw new Error('Expected a client PDF');
    expect(await pdfText(Buffer.from(download.pdfData))).toContain('Fresh client render');
    expect(await doc()).toMatchObject({ file_id: original.file_id, is_client_visible: false });
  }, 45_000);

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)(
    'blocks an edited amount on a distinct %s send while the original attachment is unresolved',
    async (path) => {
      const { options, doc, deliver } = await invoiceDeliveryFixture(`EDITED-${path}`);
      const invoice = db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId });
      mockInvoiceDeliveryRender(async () => `Total ${(await invoice.clone().first()).total_amount}`);
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        await queue.enqueue(TENANT, params);
        return { success: true, queued: true };
      });
      const executionId = randomUUID();
      await expect(deliver(path, executionId)).resolves.toMatchObject({ pendingCount: 1 });
      const original = await doc();
      const bytes = await storage.download(original.storage_path);
      await invoice.clone().update({ total_amount: 20000 });
      if (path === 'background') {
        await expect(deliver(path, executionId)).resolves.toMatchObject({ pendingCount: 1, failureCount: 0 });
      }
      const blockedExecutionId = randomUUID();
      if (path === 'immediate') {
        await expect(deliver(path)).resolves.toMatchObject({
          results: [{ messageKey: 'msp/invoicing:sendEmail.outcomes.previousDeliveryPending' }],
        });
      } else {
        await expect(deliver(path, blockedExecutionId)).rejects.toThrow('Resolve the previous delivery');
      }
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await doc()).toMatchObject(original);
      expect(await storage.download(original.storage_path)).toEqual(bytes);

      sendEmail.mockImplementationOnce(async (_params, beforeDispatch) => {
        expect(await beforeDispatch()).toBe(true);
        return { success: true };
      });
      expect(await queue.processReady()).toBe(1);
      const issued = await doc();
      expect(issued).toMatchObject({
        document_id: original.document_id, is_client_visible: true, invoice_delivery_attempts: [],
      });
      if (path === 'background') {
        const upload = vi.spyOn(storage, 'upload');
        try {
          await expect(deliver(path, executionId)).resolves.toMatchObject({ successCount: 1 });
          expect(sendEmail).toHaveBeenCalledTimes(2);
          expect(upload).not.toHaveBeenCalled();
          expect(await doc()).toMatchObject(issued);
        } finally {
          upload.mockRestore();
        }
      }
      sendEmail.mockResolvedValueOnce({ success: true });
      await expect(deliver(path, blockedExecutionId)).resolves.toMatchObject({ successCount: 1 });
      expect(await pdfText(sendEmail.mock.calls.at(-1)?.[0].attachments[0].content)).toContain('Total 20000');
      expect(await storage.download(original.storage_path)).toEqual(bytes);
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each(['accepted', 'refused', 'release-outage', 'dual-outage'] as const)(
    'recovers an immediate dispatch claim after Redis interruption (%s)',
    async (outcome) => {
      const { options, doc, deliver } = await invoiceDeliveryFixture(`INTERRUPTED-${outcome}`);
      const invoice = () => db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId });
      mockInvoiceDeliveryRender(async () => `Total ${(await invoice().first()).total_amount}`);
      const dbAccess = vi.spyOn(databaseAccess, 'createTenantKnex');
      const release = vi.spyOn(pdfGeneration, 'releasePdfAttempt');
      sendEmail.mockImplementationOnce(async () => {
        await redis.disconnect();
        if (outcome === 'release-outage') release.mockRejectedValue(new Error('PostgreSQL reservation release unavailable'));
        if (outcome === 'dual-outage') dbAccess.mockRejectedValue(new Error('Database unavailable during refusal'));
        return outcome === 'accepted' ? { success: true }
          : { success: false, error: 'Provider refused', metadata: { definitelyNotSent: true } };
      });
      let result;
      try {
        result = await deliver('immediate');
      } finally {
        dbAccess.mockRestore();
        release.mockRestore();
        await redis.connect();
      }
      const before = await doc();
      const reservation = sendEmail.mock.calls[0][0].invoicePdfReservation!;
      const worker = await freshDeliveryWorker();
      if (outcome === 'release-outage') {
        const [attemptId] = before.invoice_delivery_attempts;
        expect(result).toMatchObject({ uncertainCount: 1, results: [{
          manualReconciliationReference: attemptId,
        }] });
        const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: attemptId });
        expect(await attempt().first()).toMatchObject({ state: 'refusing', next_recovery_at: expect.any(Date) });
        await attempt().update({ next_recovery_at: new Date(0) });
        await worker.processReady();
        expect(await attempt().first()).toMatchObject({ state: 'refused', failure_reason: 'refused' });
        expect(sendEmail).toHaveBeenCalledOnce();
      }
      await worker.processReady();
      if (outcome === 'dual-outage') {
        expect(result).toMatchObject({ uncertainCount: 1, results: [{
          manualReconciliationReference: before.invoice_delivery_attempts[0],
        }] });
        const [attemptId] = before.invoice_delivery_attempts;
        const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: attemptId });
        expect(await attempt().first()).toMatchObject({
          state: 'dispatching', lease_until: expect.any(Date), next_recovery_at: expect.any(Date),
          reservation: { documentId: before.document_id, fileId: before.file_id, sha256: before.generation_sha256 },
        });
        await attempt().update({ next_recovery_at: new Date(0), lease_until: new Date(0) });
        await worker.processReady();
        expect(await attempt().first()).toMatchObject({ state: 'uncertain', next_recovery_at: expect.any(Date) });
        await expect(reconcilePdfDelivery(randomUUID(), attemptId, 'failed')).rejects.toThrow();
        await reconcilePdfDelivery(TENANT, attemptId, 'failed');
        await worker.processReady();
        expect(await attempt().first()).toMatchObject({ state: 'refused', lease_until: null, next_recovery_at: null });
      }
      expect((await doc()).invoice_delivery_attempts).toEqual([]);
      expect(before.is_client_visible).toBe(outcome === 'accepted');
      const dispatchKey = `alga-psa:email-ratelimit:dispatch:${reservation.generationKey}`;
      expect(await redis.get(dispatchKey)).toBeNull();
      expect(await db('pdf_delivery_attempts').where({
        tenant: TENANT, attempt_id: reservation.attemptId,
      }).first()).toMatchObject({
        state: outcome === 'accepted' ? 'accepted' : 'refused',
        reservation: { documentId: before.document_id, fileId: before.file_id, sha256: before.generation_sha256 },
      });
      await invoice().update({ total_amount: 20000, subtotal: 20000 });
      sendEmail.mockResolvedValueOnce({ success: true });
      await expect(deliver('immediate')).resolves.toMatchObject({ successCount: 1 });
      expect(sendEmail).toHaveBeenCalledTimes(2);
      expect(await pdfText(sendEmail.mock.calls[1][0].attachments[0].content)).toContain('20000');
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl))('settles a provider acknowledgement after the callback timeout and restart', async () => {
    const { options, jobId, doc, deliver } = await invoiceDeliveryFixture('LATE-ACKNOWLEDGEMENT');
    await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
    mockInvoiceDeliveryRender(() => 'Late acknowledgement attachment');
    let worker = await freshDeliveryWorker(5, false, 100);
    let unblock!: () => void;
    const barrier = new Promise<void>((resolve) => { unblock = resolve; });
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => { started = resolve; });
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
      await worker.enqueue(TENANT, params);
      return { success: true, queued: true };
    }).mockImplementation(async (_params, claim, observe) => {
      expect(await claim()).toBe(true);
      started();
      await barrier;
      const result = { success: true, providerMessageId: 'late-ack' };
      await observe(result);
      return result;
    });
    await deliver('background');
    const processing = worker.processReady();
    await Promise.race([dispatched, delay(3000).then(() => { throw new Error('Provider did not dispatch'); })]);
    await processing;
    // Simulate Redis state surviving the timed out worker's lease transition
    // while another queue instance is initialized.
    worker = await freshDeliveryWorker();
    const original = await doc();
    const attempt = () => db('pdf_delivery_attempts').where({
      tenant: TENANT, attempt_id: original.invoice_delivery_attempts[0],
    });
    await attempt().update({ next_recovery_at: new Date(0), lease_until: new Date(0) });
    await worker.processReady();
    expect(await attempt().first()).toMatchObject({ state: 'uncertain' });
    unblock();
    // The original callback is still in process after its caller's timeout.
    await vi.waitFor(async () => {
      expect(await attempt().first()).toMatchObject({ state: 'accepted' });
    }, { timeout: 5000 });
    expect(await doc()).toMatchObject({ is_client_visible: true, invoice_delivery_attempts: [] });
    await worker.processReady();
    expect(sendEmail).toHaveBeenCalledTimes(2);
    const journal = await attempt().first();
    expect(journal).toMatchObject({
      state: 'accepted', lease_until: null, next_recovery_at: null, receipt: { providerMessageId: 'late-ack' },
      reservation: { documentId: original.document_id, fileId: original.file_id, sha256: original.generation_sha256 },
    });
    expect(await storage.download(original.storage_path)).toEqual(sendEmail.mock.calls[1][0].attachments[0].content);
    await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
      deliverySummary: { successCount: 1, pendingCount: 0, results: [{ status: 'sent', deliveryAttemptId: journal.attempt_id }] },
    });
    await db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId }).update({ total_amount: 20000 });
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(deliver('immediate')).resolves.toMatchObject({ successCount: 1 });
  }, 45_000);

  it.runIf(Boolean(redisUrl))('retains an uncertain scheduled replay when observer registration fails', async () => {
    const { options, jobId, doc, deliver } = await invoiceDeliveryFixture('UNCERTAIN-OBSERVER');
    await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = await JobService.create();
    updateJobStatus.mockImplementation(service.updateJobStatus.bind(service));
    onTestFinished(() => { updateJobStatus.mockReset(); });
    mockInvoiceDeliveryRender(() => 'Unconfirmed scheduled attachment');
    sendEmail.mockResolvedValueOnce({ success: false, metadata: { requiresReconciliation: true } });
    const executionId = randomUUID();
    await deliver('background', executionId);
    const [attemptId] = (await doc()).invoice_delivery_attempts;
    await db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: attemptId }).update({ state: 'uncertain' });
    const billing = await import('@alga-psa/billing/services');
    const observe = vi.spyOn(billing, 'observePreparedPdfDelivery')
      .mockRejectedValueOnce(new Error('Observer transaction unavailable'));
    onTestFinished(() => observe.mockRestore());

    const summary = {
      successCount: 0, failureCount: 0, pendingCount: 0, uncertainCount: 1,
      results: [{
        invoiceId: options.invoiceId, status: 'uncertain', deliveryAttemptId: attemptId,
        manualReconciliationReference: attemptId, progressRecordingFailed: true,
      }],
    };
    await expect(deliver('background', executionId)).resolves.toMatchObject(summary);
    await expect(getJobProgressAction(jobId)).resolves.toMatchObject({ deliverySummary: summary });
    expect(observe).toHaveBeenCalledOnce();
    expect(sendEmail).toHaveBeenCalledOnce();
  }, 45_000);

  it.runIf(Boolean(redisUrl)).each(['accepted', 'queued'] as const)(
    'replays a scheduled %s operation without abandoned steps',
    async (outcome) => {
      const { options, jobId, deliver } = await invoiceDeliveryFixture(`SCHEDULED-REPLAY-${outcome}`);
      await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
      const render = mockInvoiceDeliveryRender(() => 'Scheduled attachment');
      const worker = await freshDeliveryWorker();
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        if (outcome === 'queued') await worker.enqueue(TENANT, params);
        return { success: true, queued: outcome === 'queued' };
      });
      const executionId = randomUUID();
      await deliver('background', executionId);
      // Real job details for the replay expose work created before the short circuit.
      const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
      const service = await JobService.create();
      const jobModule = await import('server/src/services/job.service');
      const create = vi.spyOn(jobModule.JobService, 'create').mockResolvedValue(service);
      onTestFinished(() => create.mockRestore());
      await expect(deliver('background', executionId)).resolves.toMatchObject({
        results: [{ invoiceId: options.invoiceId, status: outcome === 'accepted' ? 'sent' : 'pending' }],
      });
      const billing = await import('@alga-psa/billing/services');
      const lookup = vi.spyOn(billing, 'readPreparedPdfDeliveryOutcome').mockResolvedValueOnce(undefined);
      try {
        await expect(deliver('background', executionId)).resolves.toMatchObject({
          results: [{ invoiceId: options.invoiceId, status: outcome === 'accepted' ? 'sent' : 'pending' }],
        });
      } finally {
        lookup.mockRestore();
      }
      const details = await db('job_details').where({ tenant: TENANT, job_id: jobId });
      expect(details.map(({ status }) => status)).toEqual(['completed', 'completed']);
      expect(render).toHaveBeenCalledOnce();
      expect(sendEmail).toHaveBeenCalledOnce();
      if (outcome === 'queued') {
        const reservation = sendEmail.mock.calls[0][0].invoicePdfReservation;
        const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: reservation.attemptId });
        const row = await attempt().first();
        expect(row).toMatchObject({ state: 'queued', next_recovery_at: expect.any(Date) });
        const id = row.queued_entry.id;
        await redis.multi().zRem('alga-psa:email-ratelimit:queue', id).del(`alga-psa:email-ratelimit:data:${id}`).exec();
        await attempt().update({ next_recovery_at: new Date(0) });
        sendEmail.mockImplementationOnce(async (_params, begin, observe) => {
          expect(await begin()).toBe(true);
          const result = { success: true, providerMessageId: 'restored-replay' };
          await observe(result);
          return result;
        });
        const restarted = await freshDeliveryWorker();
        expect(await restarted.processReady()).toBe(1);
        expect((await attempt().first()).state).toBe('accepted');
        expect(sendEmail).toHaveBeenCalledTimes(2);
        expect(sendEmail.mock.calls[1][0].attachments[0].content).toEqual(sendEmail.mock.calls[0][0].attachments[0].content);
        await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
          deliverySummary: { successCount: 1, pendingCount: 0, results: [{ status: 'sent', deliveryAttemptId: reservation.attemptId }] },
        });
      }
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each(['corrupt', 'missing', 'unavailable'] as const)(
    'recovers a lost Redis entry when the filed PDF is %s',
    async (fault) => {
      const { options, jobId, doc, deliver } = await invoiceDeliveryFixture(`LOST-QUEUE-${fault}`);
      await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
      let text = 'Original queued attachment';
      mockInvoiceDeliveryRender(() => text);
      const worker = await freshDeliveryWorker();
      const provider = vi.fn(async (_params, begin, observe) => {
        expect(await begin()).toBe(true);
        const result = { success: true, providerMessageId: 'verified-after-restart' };
        await observe(result);
        return result;
      });
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        await worker.enqueue(TENANT, params);
        return { success: true, queued: true };
      }).mockImplementation(provider);
      await expect(deliver('background')).resolves.toMatchObject({ pendingCount: 1 });
      const original = await doc();
      const originalBytes = await storage.download(original.storage_path);
      const reservation = sendEmail.mock.calls[0][0].invoicePdfReservation;
      const attempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: reservation.attemptId });
      const envelope = (await attempt().first()).queued_entry;
      const queueKey = 'alga-psa:email-ratelimit:queue';
      const dataKey = `alga-psa:email-ratelimit:data:${envelope.id}`;
      const dispatchKey = `alga-psa:email-ratelimit:dispatch:${reservation.generationKey}`;
      await redis.multi().zRem(queueKey, envelope.id).del(dataKey).exec();
      const overlap = fault === 'corrupt' ? await prepareInvoicePdfAttachment(TENANT, options.invoiceId,
        await createPDFGenerationService(TENANT).generateAndStore(options)) : undefined;
      const overlapAttempt = () => db('pdf_delivery_attempts').where({ tenant: TENANT, attempt_id: overlap?.attemptId });
      if (overlap) {
        const newer = { ...overlap.identity, attemptId: overlap.attemptId };
        expect(await beginPdfAttempt(newer)).toBeUndefined();
        expect(await worker.beginImmediatePdfDelivery(newer)).toHaveProperty('finish');
        await overlapAttempt().update({ state: 'uncertain', lease_until: null });
      }
      const overlapClaim = await redis.get(dispatchKey);
      if (overlap) expect(overlapClaim).toContain(overlap.attemptId);
      if (fault === 'corrupt') await writeFile(join(root, original.storage_path), 'corrupt PDF');
      if (fault === 'missing') await rm(join(root, original.storage_path));

      const outage = fault === 'unavailable'
        ? vi.spyOn(storage, 'download').mockRejectedValue(new Error('ECONNRESET: fixture storage outage'))
        : undefined;
      onTestFinished(async () => {
        outage?.mockRestore();
        if (overlap) {
          await redis.del(dispatchKey);
          await overlap.release();
        }
      });

      const recover = async () => {
        await attempt().update({ next_recovery_at: new Date(0) });
        const restarted = await freshDeliveryWorker();
        await Promise.all([restarted.processReady(), pdfDeliveryRecovery.reconcile(restarted)]);
        return restarted;
      };
      const rounds = DelayedEmailQueue.MAX_RETRIES;
      const failSettlement = fault === 'corrupt' ? vi.spyOn(deliveryProgress, 'recordInvoiceDeliverySettlement')
        .mockRejectedValueOnce(new Error('Fixture settlement update outage')) : undefined;
      onTestFinished(() => failSettlement?.mockRestore());
      for (let pass = 0; pass < rounds; pass++) {
        await recover();
        expect(provider).not.toHaveBeenCalled();
        expect(await redis.get(dataKey)).toBeNull();
        expect(await redis.zScore(queueKey, envelope.id)).toBeNull();
        if (outage || pass < rounds - 1) {
          expect(await attempt().first()).toMatchObject({
            state: 'queued', reservation, queued_entry: {
              id: envelope.id, params: envelope.params, retryCount: outage ? envelope.retryCount : envelope.retryCount + pass + 1,
            },
          });
          expect((await doc()).invoice_delivery_attempts).toContain(reservation.attemptId);
        }
      }

      if (outage) {
        expect(outage).toHaveBeenCalledTimes(rounds);
        outage.mockRestore();
        const restarted = await recover();
        await restarted.processReady();
        // Dispatch may finish in the same pass that restores Redis. The
        // terminal journal claim is cleared on the first pass after acceptance.
        await restarted.processReady();
        expect(provider).toHaveBeenCalledOnce();
        expect(provider.mock.calls[0][0]).toMatchObject({ invoicePdfReservation: reservation });
        expect(provider.mock.calls[0][0].attachments[0].content).toEqual(originalBytes);
        expect(await attempt().first()).toMatchObject({ state: 'accepted', reservation, next_recovery_at: null });
        expect(await doc()).toMatchObject({ invoice_delivery_attempts: [], is_client_visible: true });
        await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
          deliverySummary: { successCount: 1, pendingCount: 0, results: [{ status: 'sent', deliveryAttemptId: reservation.attemptId }] },
        });
        return;
      }

      if (failSettlement) {
        expect(failSettlement).toHaveBeenCalledOnce();
        expect(await attempt().first()).toMatchObject({ state: 'refusing', failure_reason: 'preflight', cleanup_only: true });
        expect(await doc()).toMatchObject({ invoice_delivery_attempts: [reservation.attemptId, overlap!.attemptId] });
        await recover();
      }
      expect(await attempt().first()).toMatchObject({
        state: 'refused', failure_reason: 'preflight', queued_entry: null, reservation, next_recovery_at: null,
      });
      expect(await doc()).toMatchObject({
        invoice_delivery_attempts: overlap ? [overlap.attemptId] : [], is_client_visible: false,
      });
      expect(await redis.get(dispatchKey)).toBe(overlapClaim ?? null);
      await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
        deliverySummary: { failureCount: 1, pendingCount: 0, results: [{
          status: 'failed', guidance: 'preflightExhausted', deliveryAttemptId: reservation.attemptId,
        }] },
      });

      if (overlap) {
        expect(await overlapAttempt().first()).toMatchObject({ state: 'uncertain', cleanup_only: false });
        await reconcilePdfDelivery(TENANT, overlap.attemptId, 'failed');
      }
      text = 'Corrected verified attachment';
      sendEmail.mockResolvedValueOnce({ success: true });
      await expect(deliver('immediate')).resolves.toMatchObject({ successCount: 1 });
      expect(sendEmail).toHaveBeenCalledTimes(2);
      const { attachments, invoicePdfReservation: correctedReservation } = sendEmail.mock.calls[1][0];
      const corrected = await db('documents').where({
        tenant: TENANT, document_id: correctedReservation.documentId, file_id: correctedReservation.fileId,
      }).first();
      expect(corrected).toMatchObject({ is_client_visible: true, generation_sha256: correctedReservation.sha256 });
      expect(correctedReservation.attemptId).not.toBe(reservation.attemptId);
      const sent = attachments[0].content;
      expect(sent).toEqual(await storage.download(corrected.storage_path));
      expect(sha256(sent)).toBe(corrected.generation_sha256);
      expect(await pdfText(sent)).toContain(text);
      expect(sent).not.toEqual(originalBytes);
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)(
    'reports %s acceptance requiring manual reconciliation when both writes fail',
    async (path) => {
      const { options, jobId, doc, deliver } = await invoiceDeliveryFixture(`MANUAL-ACCEPTED-${path}`);
      const executionId = randomUUID();
      if (path === 'background') {
        await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
        const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
        const service = await JobService.create();
        updateJobStatus.mockImplementation(service.updateJobStatus.bind(service));
        onTestFinished(() => { updateJobStatus.mockReset(); });
      }
      mockInvoiceDeliveryRender(() => 'Accepted attachment');
      const dbAccess = vi.spyOn(databaseAccess, 'createTenantKnex');
      const redisEval = vi.spyOn(redis, 'eval');
      onTestFinished(() => { dbAccess.mockRestore(); redisEval.mockRestore(); });
      sendEmail.mockImplementationOnce(async () => {
        redisEval.mockRejectedValue(new Error('Redis unavailable after dispatch'));
        dbAccess.mockRejectedValue(new Error('PostgreSQL unavailable after dispatch'));
        return { success: true };
      });
      const result = await deliver(path, executionId);
      const original = await doc();
      const attemptId = original.invoice_delivery_attempts[0];
      expect(result).toMatchObject({
        successCount: 1,
        results: [{ ...(path === 'immediate' ? { success: true } : { status: 'sent' }), manualReconciliationReference: attemptId }],
      });
      expect('results' in result && result.results[0]).not.toHaveProperty('finalizationPending');
      redisEval.mockRestore();
      dbAccess.mockRestore();
      const worker = await freshDeliveryWorker();
      expect(await worker.processReady()).toBe(0);
      expect(await doc()).toMatchObject(original);
      const claimId = path === 'immediate' ? `pdf-attempt:${attemptId}` : `pdf-delivery:job:${executionId}:${options.invoiceId}`;
      const journal = await redis.get(`alga-psa:email-ratelimit:data:${TENANT}:${claimId}`);
      expect(JSON.parse(journal!)).toMatchObject({ immediate: true, settlement: { attemptId } });
      expect(JSON.parse(journal!)).not.toHaveProperty('accepted');
      if (path === 'background') {
        await deliver(path, executionId);
        await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
          deliverySummary: { successCount: 1, results: [{ status: 'sent', manualReconciliationReference: attemptId }] },
        });
      }
      await expect(deliver('immediate')).resolves.toMatchObject({
        failureCount: 1, uncertainCount: 0,
        results: [{ success: false, guidance: 'previousDeliveryPending' }],
      });
      expect((await doc()).invoice_delivery_attempts).toEqual([attemptId]);
      expect(await storage.download(original.storage_path)).toEqual(sendEmail.mock.calls[0][0].attachments[0].content);
      expect(sendEmail).toHaveBeenCalledTimes(1);
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)(
    'sends the edited %s invoice when the first delivery settles during rendering',
    async (path) => {
      const { options, doc, deliver } = await invoiceDeliveryFixture(`ISSUED-DURING-RENDER-${path}`);
      const invoice = () => db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId });
      mockInvoiceDeliveryRender(async () => `Total ${(await invoice().first()).total_amount}`);
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        await queue.enqueue(TENANT, params);
        return { success: true, queued: true };
      });
      await expect(deliver(path)).resolves.toMatchObject({ pendingCount: 1 });
      const original = await doc();
      const originalBytes = await storage.download(original.storage_path);
      await invoice().update({ total_amount: 20000 });

      sendEmail.mockImplementationOnce(async (_params, beforeDispatch) => {
        expect(await beforeDispatch()).toBe(true);
        return { success: true };
      }).mockResolvedValueOnce({ success: true });

      // B has rendered the edited invoice, but hasn't acquired the filing lock.
      const upload = storage.upload.bind(storage);
      const settleDuringRender = vi.spyOn(storage, 'upload').mockImplementationOnce(async (bytes, ...args) => {
        if (!Buffer.isBuffer(bytes)) throw new Error('Expected rendered PDF bytes');
        expect(await pdfText(bytes)).toContain('Total 20000');
        expect(await doc()).toMatchObject({
          document_id: original.document_id, is_client_visible: false,
          invoice_delivery_attempts: original.invoice_delivery_attempts,
        });
        expect(await queue.processReady()).toBe(1);
        expect(await doc()).toMatchObject({
          document_id: original.document_id, is_client_visible: true, invoice_delivery_attempts: [],
        });
        expect(await getStoredInvoicePdf({ ...options, tenant: TENANT })).toEqual(originalBytes);
        return upload(bytes, ...args);
      });
      onTestFinished(() => { settleDuringRender.mockRestore(); });

      await expect(deliver(path)).resolves.toMatchObject({ successCount: 1 });
      expect(settleDuringRender).toHaveBeenCalledOnce();
      expect(sendEmail).toHaveBeenCalledTimes(3);
      expect(sendEmail.mock.calls[1][0].attachments[0].content).toEqual(originalBytes);
      const updatedBytes = sendEmail.mock.calls[2][0].attachments[0].content;
      expect(await pdfText(updatedBytes)).toContain('Total 20000');
      expect(await storage.download(original.storage_path)).toEqual(originalBytes);
      expect(await db('documents').where({ tenant: TENANT, document_id: original.document_id }).first())
        .toMatchObject({ file_id: original.file_id, generation_sha256: sha256(originalBytes), is_client_visible: true });
      clientViewer = true;
      await expect(downloadClientInvoicePdf(options.invoiceId)).resolves.toMatchObject({
        pdfData: Array.from(updatedBytes),
      });
    }, 45_000,
  );

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)(
    'sends the edited %s invoice when the original settles before the initial issued lookup',
    async (path) => {
      const { options, doc, deliver } = await invoiceDeliveryFixture(`ISSUED-BEFORE-RENDER-${path}`);
      const invoice = () => db('invoices').where({ tenant: TENANT, invoice_id: options.invoiceId });
      mockInvoiceDeliveryRender(async () => `Total ${(await invoice().first()).total_amount}`);
      sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
        await queue.enqueue(TENANT, params);
        return { success: true, queued: true };
      });
      await expect(deliver(path)).resolves.toMatchObject({ pendingCount: 1 });
      const original = await doc();
      const originalBytes = await storage.download(original.storage_path);
      await invoice().update({ total_amount: 20000 });
      sendEmail.mockImplementationOnce(async (_params, beforeDispatch) => {
        expect(await beforeDispatch()).toBe(true);
        return { success: true };
      }).mockResolvedValueOnce({ success: true });

      const check = queue.hasPendingPdfRefusal.bind(queue);
      const settleBeforeLookup = vi.spyOn(queue, 'hasPendingPdfRefusal').mockImplementationOnce(async (key) => {
        expect((await doc()).invoice_delivery_attempts).toHaveLength(1);
        expect(await queue.processReady()).toBe(1);
        expect(await doc()).toMatchObject({
          document_id: original.document_id, is_client_visible: true, invoice_delivery_attempts: [],
        });
        expect(await getStoredInvoicePdf({ ...options, tenant: TENANT })).toEqual(originalBytes);
        return check(key);
      });
      onTestFinished(() => { settleBeforeLookup.mockRestore(); });

      await expect(deliver(path)).resolves.toMatchObject({ successCount: 1 });
      expect(settleBeforeLookup).toHaveBeenCalledOnce();
      expect(sendEmail).toHaveBeenCalledTimes(3);
      expect(sendEmail.mock.calls[1][0].attachments[0].content).toEqual(originalBytes);
      expect(await pdfText(sendEmail.mock.calls[2][0].attachments[0].content)).toContain('Total 20000');
      expect(await storage.download(original.storage_path)).toEqual(originalBytes);
    }, 45_000,
  );

  it('releases only the cancelled attempt while another sender is still in flight', async () => {
    const fixture = await invoiceDeliveryFixture('PIN-OVERLAP');
    const { options, doc } = fixture;
    mockInvoiceDeliveryRender(() => 'Concurrent staff render');
    const service = createPDFGenerationService(TENANT);
    const filed = await service.generateAndStore(options);
    const active = await prepareInvoicePdfAttachment(TENANT, options.invoiceId, filed);
    const before = await doc();
    sendEmail.mockResolvedValueOnce({ success: false, queued: false, metadata: { definitelyNotSent: true } });
    await expectFailedInvoiceDelivery(fixture, 'background', 'Failed to send invoice email');
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(await doc()).toMatchObject({ invoice_delivery_attempts: before.invoice_delivery_attempts });
    await publishInvoicePdfAttachment(active.identity);
    expect(await doc()).toMatchObject({ is_client_visible: true, generation_sha256: sha256(active.buffer) });
  }, 45_000);

  it.runIf(Boolean(process.env.RENDER_PROVENANCE_REDIS_URL)).each(
    ['success', 'refusal', 'requeued', 'uncertain', 'transient', 'exhausted', 'preflightDB', 'refusalDB', 'acceptedDB'] as const,
  )(
    'settles only the correct invoice attachment after a delayed queue round trip (%s)',
    async (outcome) => {
      const { options, doc, deliver } = await invoiceDeliveryFixture(`QUEUE-${outcome}`);
      mockInvoiceDeliveryRender(() => 'Queued invoice attachment');
      let worker = await freshDeliveryWorker(outcome === 'exhausted' ? 1 : undefined);

      const providerSend = vi.fn(async (_message: unknown) => ({
        success: ['success', 'requeued', 'transient', 'preflightDB'].includes(outcome),
        metadata: { definitelyNotSent: outcome === 'refusal', requiresReconciliation: outcome === 'uncertain' },
        providerId: 'fixture', providerType: 'smtp', sentAt: new Date(),
      }));
      class QueueFixtureEmailService extends BaseEmailService {
        protected getServiceName() { return 'QueueFixtureEmailService'; }
        protected getFromAddress() { return 'sender@example.test'; }
        protected async getEmailProvider() {
          return { providerId: 'fixture', providerType: 'smtp', sendEmail: providerSend } as import('@alga-psa/types').IEmailProvider;
        }
        protected override async logEmailSendResult() {}
      }
      const checkTenantPreflight = outcome === 'preflightDB' || outcome === 'requeued';
      const email = checkTenantPreflight ? RealTenantEmailService.getInstance(TENANT) : new QueueFixtureEmailService();
      if (checkTenantPreflight) {
        const tenantEmail = email as unknown as {
          checkRateLimits(): Promise<{ allowed: boolean }>;
          prepareEmailProvider(): Promise<{ emailProvider: { sendEmail: typeof providerSend }; fromAddress: { email: string } }>;
        };
        const limit = vi.spyOn(tenantEmail, 'checkRateLimits').mockResolvedValue({ allowed: true });
        if (outcome === 'requeued') limit.mockResolvedValueOnce({ allowed: false });
        const provider = vi.spyOn(tenantEmail, 'prepareEmailProvider').mockResolvedValue({
          emailProvider: { sendEmail: providerSend }, fromAddress: { email: 'sender@example.test' },
        });
        const log = vi.spyOn(email as unknown as { logEmailSendResult(): Promise<void> }, 'logEmailSendResult')
          .mockResolvedValue(undefined);
        onTestFinished(() => { limit.mockRestore(); provider.mockRestore(); log.mockRestore(); });
      }
      let queuedParams: BaseEmailParams | undefined;
      sendEmail.mockImplementation((params: BaseEmailParams, beforeProviderDispatch?: () => Promise<boolean>, observe?: import('@alga-psa/email').PdfProviderResult) =>
        email.sendEmail(params, beforeProviderDispatch, observe),
      ).mockImplementationOnce(async (params: BaseEmailParams) => {
        queuedParams = params;
        if (outcome === 'success') {
          // The live action and worker may load processors from separate
          // module graphs. A foreign class exposes the same process contract.
          const templateProcessor = params.templateProcessor!;
          const foreignProcessor = runInNewContext(`
            (render) => new class {
              process(options) { return render(options); }
            }()
          `)(templateProcessor.process.bind(templateProcessor)) as typeof templateProcessor;
          await worker.enqueue(TENANT, { ...params, templateProcessor: foreignProcessor });
        } else {
          await worker.enqueue(TENANT, params);
        }
        return { success: true, queued: true };
      });
      if (outcome === 'success') {
        await expect(deliver('immediate')).resolves.toMatchObject({ pendingCount: 1, failureCount: 0 });
      } else {
        await expect(deliver('background')).resolves.toMatchObject({ pendingCount: 1, failureCount: 0 });
      }
      const before = await doc();
      const attemptId = queuedParams?.invoicePdfReservation?.attemptId;
      const bytes = queuedParams?.attachments?.[0].content as Buffer;
      expect(before.invoice_delivery_attempts).toEqual([attemptId]);
      const service = createPDFGenerationService(TENANT);
      const filed = await service.generateAndStore(options);
      const overlapping = await prepareInvoicePdfAttachment(TENANT, options.invoiceId, filed);
      if (outcome === 'preflightDB' || outcome === 'refusalDB' || outcome === 'acceptedDB') {
        const unavailable = new Error('database unavailable during delayed send');
        const dbConnection = vi.spyOn(databaseAccess, 'getConnection');
        const reservationDb = vi.spyOn(databaseAccess, 'createTenantKnex');
        try {
          if (outcome === 'preflightDB') {
            dbConnection.mockImplementationOnce(async () => {
              reservationDb.mockRejectedValue(unavailable);
              throw unavailable;
            });
          } else {
            providerSend.mockImplementationOnce(async () => {
              reservationDb.mockRejectedValue(unavailable);
              return {
                success: outcome === 'acceptedDB',
                metadata: { definitelyNotSent: outcome !== 'acceptedDB', requiresReconciliation: false },
                providerId: 'fixture', providerType: 'smtp', sentAt: new Date(),
              };
            });
          }
          await worker.processReady();
          expect(providerSend).toHaveBeenCalledTimes(outcome === 'preflightDB' ? 0 : 1);
          expect(await worker.getStats()).toMatchObject({ pendingCount: 1 });
          expect(await doc()).toMatchObject({
            invoice_delivery_attempts: [attemptId, overlapping.attemptId], is_client_visible: false,
          });
        } finally {
          dbConnection.mockRestore();
          reservationDb.mockRestore();
        }
        worker = await freshDeliveryWorker();
      }
      if (outcome === 'transient' || outcome === 'exhausted') {
        const lookup = vi.spyOn(pdfGeneration, 'isInvoicePdfAttemptPending')
          .mockRejectedValueOnce(new Error('Transient database lookup failure'));
        onTestFinished(() => { lookup.mockRestore(); });
        await worker.processReady();
        expect(providerSend).not.toHaveBeenCalled();
        expect(await worker.getStats()).toMatchObject({ pendingCount: 1 });
        expect(await doc()).toMatchObject({ invoice_delivery_attempts: [attemptId, overlapping.attemptId] });
      }
      if (outcome === 'requeued') {
        await worker.processReady();
        expect(providerSend).not.toHaveBeenCalled();
        expect(await worker.getStats()).toMatchObject({ pendingCount: 1 });
      }
      const results = await Promise.all([worker.processReady(), worker.processReady()]);
      expect(results.reduce((sum, count) => sum + count, 0)).toBe(1);
      if (outcome === 'exhausted') {
        expect(providerSend).not.toHaveBeenCalled();
        expect(await worker.getStats()).toMatchObject({ pendingCount: 0 });
      } else {
        expect(providerSend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          subject: expect.stringContaining(options.invoiceNumber),
          html: expect.stringContaining(options.invoiceNumber),
          text: expect.stringContaining(options.invoiceNumber),
          attachments: [expect.objectContaining({ content: bytes })],
        }), TENANT);
        expect(await worker.getStats()).toMatchObject({ pendingCount: 0 });
      }
      const acknowledged = ['success', 'transient', 'preflightDB', 'requeued', 'acceptedDB'].includes(outcome);
      expect(await doc()).toMatchObject({
        document_id: before.document_id,
        file_id: before.file_id,
        generation_sha256: sha256(bytes),
        is_client_visible: acknowledged,
        invoice_delivery_attempts: outcome !== 'uncertain'
          ? [overlapping.attemptId]
          : [attemptId, overlapping.attemptId],
      });
      if (acknowledged) {
        expect(sendEmail.mock.calls.at(-1)?.[0]).not.toHaveProperty('templateProcessor');
        expect(await storage.download(before.storage_path)).toEqual(bytes);
        expect(await db('email_sending_logs').where({ tenant: TENANT, pdf_delivery_attempt_id: attemptId }).first())
          .toMatchObject({ status: 'sent', entity_id: options.invoiceId });
        expect(sendEmail.mock.calls.at(-1)?.[0]).toMatchObject({
          invoicePdfReservation: queuedParams?.invoicePdfReservation,
          _retryCount: outcome === 'success' || outcome === 'acceptedDB' ? 1 : 2,
        });
        clientViewer = true;
        expect(await downloadClientInvoicePdf(options.invoiceId)).toMatchObject({ pdfData: Array.from(bytes) });
      }
      if (outcome === 'uncertain') {
        expect(await worker.processReady()).toBe(0);
        expect(providerSend).toHaveBeenCalledOnce();
      }

    }, 45_000,
  );

  it.runIf(Boolean(redisUrl))('reopens a settled mixed delayed batch after concurrent workers and restart', async () => {
    const { options } = await invoiceDeliveryFixture('DELAY-ACCEPTED');
    const invoiceIds = [options.invoiceId, randomUUID(), randomUUID(), randomUUID()];
    const invoiceNumbers = ['DELAY-ACCEPTED', 'DELAY-REFUSED', 'DELAY-EXHAUSTED', 'DELAY-UNCERTAIN'];
    await db('invoices').insert(invoiceIds.slice(1).map((invoice_id, index) => ({
      tenant: TENANT, invoice_id, invoice_number: invoiceNumbers[index + 1],
      client_id: CLIENT, status: 'sent', currency_code: 'USD', total_amount: 10000,
    })));
    mockInvoiceDeliveryRender(() => 'Mixed delayed attachment');
    let worker = await freshDeliveryWorker(1);
    const jobId = randomUUID();
    await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice_email', status: 'pending' });
    const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
    const service = await JobService.create();

    const providerSend = vi.fn(async (message: { subject: string }) => {
      const refused = message.subject.includes('DELAY-REFUSED');
      const uncertain = message.subject.includes('DELAY-UNCERTAIN');
      return {
        success: !refused && !uncertain,
        metadata: { definitelyNotSent: refused, requiresReconciliation: uncertain },
        providerId: 'fixture', providerType: 'smtp', sentAt: new Date(),
      };
    });
    class MixedBatchEmail extends BaseEmailService {
      protected getServiceName() { return 'MixedBatchEmail'; }
      protected getFromAddress() { return 'sender@example.test'; }
      protected async getEmailProvider() {
        return { providerId: 'fixture', providerType: 'smtp', sendEmail: providerSend } as import('@alga-psa/types').IEmailProvider;
      }
      protected override async logEmailSendResult() {}
    }
    const mail = new MixedBatchEmail();
    const reservations: Array<NonNullable<BaseEmailParams['invoicePdfReservation']>> = [];
    sendEmail.mockImplementation(async (params: BaseEmailParams, beforeDispatch, observe) => {
      if (params._retryCount === undefined) {
        reservations.push(params.invoicePdfReservation!);
        await worker.enqueue(TENANT, params);
        return { success: true, queued: true };
      }
      if (params.entityId === invoiceIds[2]) {
        return { success: false, metadata: { definitelyNotSent: true, retryable: true } };
      }
      return mail.sendEmail(params, beforeDispatch, observe);
    });

    const { recordScheduledPdfOutcome } = await import('../src/services/pdfDeliverySettlement');
    let initial: Parameters<typeof service.updateJobStatus> | undefined;
    updateJobStatus.mockImplementation(async (...args: Parameters<typeof service.updateJobStatus>) => {
      if (args[2].deliverySummary && !initial) {
        initial = args;
        expect(args[2].deliverySummary.pendingCount).toBe(4);
        // Win the settlement race before the initial summary lands in Postgres.
        await Promise.all([worker.processReady(), worker.processReady()]);
        // The production worker takes at most one entry per tenant per cycle.
        for (let cycle = 0; cycle < 5 && (await worker.getStats()).pendingCount; cycle++) {
          await worker.processReady();
        }
        expect(await worker.getStats()).toMatchObject({ pendingCount: 0 });
      }
      return service.updateJobStatus(...args);
    });
    onTestFinished(() => { updateJobStatus.mockReset(); });

    await InvoiceEmailHandler.handle(randomUUID(), {
      jobServiceId: jobId, tenantId: TENANT, invoiceIds, includeCopies: false,
      metadata: { tenantId: TENANT, user_id: USER },
      steps: invoiceIds.flatMap((invoiceId) => ['pdf', 'email'].map((type) => ({
        stepName: type, type, metadata: { invoiceId, tenantId: TENANT },
      }))),
    });
    const result = {
      successCount: 1, failureCount: 2, uncertainCount: 1, pendingCount: 0, suppressedCount: 0,
      results: [
        { status: 'sent', guidance: 'deliveryRecorded' },
        { status: 'failed', guidance: 'providerRefused' },
        { status: 'failed', guidance: 'preflightExhausted' },
        { status: 'uncertain', guidance: 'reconcileDelivery' },
      ].map((record, i) => ({ ...record, invoiceId: invoiceIds[i], invoiceNumber: invoiceNumbers[i] })),
    };
    await expect(getJobProgressAction(jobId)).resolves.toMatchObject({ deliverySummary: result });

    await Promise.all([
      recordScheduledPdfOutcome(reservations[0], 'accepted'),
      recordScheduledPdfOutcome(reservations[1], 'refused'),
      recordScheduledPdfOutcome(reservations[2], 'exhausted'),
      recordScheduledPdfOutcome(reservations[3], 'unconfirmed'),
      service.updateJobStatus(...initial!),
    ]);
    worker = await freshDeliveryWorker();
    expect(await worker.processReady()).toBe(0);
    await expect(getJobProgressAction(jobId)).resolves.toMatchObject({ deliverySummary: result });
    expect(providerSend.mock.calls.map(([{ subject }]) => subject).sort()).toEqual(
      [invoiceNumbers[0], invoiceNumbers[1], invoiceNumbers[3]].map((n) => expect.stringContaining(n)),
    );
  }, 45_000);

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)('reports a mixed %s invoice batch', async (path) => {
    const { options, doc } = await invoiceDeliveryFixture('MIXED-SENT');
    const invoiceIds = [options.invoiceId, randomUUID(), randomUUID(), randomUUID()];
    await db('invoices').insert(invoiceIds.slice(1).map((invoice_id, index) => ({
      tenant: TENANT, invoice_id, invoice_number: ['MIXED-PENDING', 'MIXED-FAILED', 'MIXED-UNCONFIRMED'][index],
      client_id: CLIENT, status: 'sent', currency_code: 'USD', total_amount: 10000,
    })));
    mockInvoiceDeliveryRender(() => 'Mixed invoice batch');
    const publish = vi.spyOn(pdfGeneration, 'publishPdfAttachment');
    onTestFinished(() => { publish.mockRestore(); });
    let owningJobId: string | undefined;
    sendEmail.mockImplementationOnce(async () => {
      publish.mockRejectedValueOnce(new Error('Publication temporarily unavailable'));
      return { success: true };
    })
      .mockResolvedValueOnce({ success: true, queued: true })
      .mockResolvedValueOnce({ success: false, metadata: { definitelyNotSent: true } })
      .mockResolvedValueOnce({ success: false, metadata: { requiresReconciliation: true } });
    if (path === 'immediate') {
      await expect(sendInvoiceEmailAction(invoiceIds)).resolves.toMatchObject({
        successCount: 1, pendingCount: 1, failureCount: 1, uncertainCount: 1,
        results: [
          { success: true, invoiceNumber: 'MIXED-SENT', finalizationPending: true },
          { pending: true, invoiceNumber: 'MIXED-PENDING' },
          { success: false, invoiceNumber: 'MIXED-FAILED' },
          { uncertain: true, invoiceNumber: 'MIXED-UNCONFIRMED' },
        ],
      });
    } else {
      const jobId = owningJobId = randomUUID();
      await db('jobs').insert({ tenant: TENANT, job_id: jobId, type: 'invoice-email', status: 'pending' });
      const { JobService } = await vi.importActual<typeof import('server/src/services/job.service')>('server/src/services/job.service');
      const service = await JobService.create();
      updateJobStatus.mockImplementation(service.updateJobStatus.bind(service));
      onTestFinished(() => { updateJobStatus.mockReset(); });
      await expect(InvoiceEmailHandler.handle(randomUUID(), {
        jobServiceId: jobId, tenantId: TENANT, invoiceIds, includeCopies: false,
        metadata: { tenantId: TENANT, user_id: USER },
        steps: invoiceIds.flatMap((invoiceId) => ['pdf', 'email'].map((type) => ({
          stepName: type, type, metadata: { invoiceId },
        }))),
      })).resolves.toBeDefined();
      await expect(getJobProgressAction(jobId)).resolves.toMatchObject({
        header: { status: 'completed' },
        deliverySummary: {
          successCount: 1, pendingCount: 1, failureCount: 1, uncertainCount: 1,
          results: [
            { invoiceId: invoiceIds[0], status: 'sent', invoiceNumber: 'MIXED-SENT', finalizationPending: true },
            { invoiceId: invoiceIds[1], status: 'pending', invoiceNumber: 'MIXED-PENDING' },
            { invoiceId: invoiceIds[2], status: 'failed', invoiceNumber: 'MIXED-FAILED' },
            { invoiceId: invoiceIds[3], status: 'uncertain', invoiceNumber: 'MIXED-UNCONFIRMED' },
          ],
        },
      });
    }
    expect(await queue.processReady()).toBe(1);
    if (owningJobId) {
      const progress = await getJobProgressAction(owningJobId);
      expect(progress).toMatchObject({
        deliverySummary: { successCount: 1, pendingCount: 1, failureCount: 1, uncertainCount: 1,
          results: [{ invoiceId: invoiceIds[0], status: 'sent' }, ...invoiceIds.slice(1).map((invoiceId) => ({ invoiceId }))],
        },
      });
      expect('deliverySummary' in progress && progress.deliverySummary?.results[0]).not.toHaveProperty('finalizationPending');
    }
    expect(sendEmail).toHaveBeenCalledTimes(4);
    expect(await doc()).toMatchObject({ is_client_visible: true, invoice_delivery_attempts: [] });
    for (const [number, count] of [['MIXED-PENDING', 1], ['MIXED-FAILED', 0], ['MIXED-UNCONFIRMED', 1]] as const) {
      const row = await db('documents').where({ tenant: TENANT, document_name: `Invoice_${number}.pdf` }).first();
      expect(row.is_client_visible).toBe(false);
      expect(row.invoice_delivery_attempts).toHaveLength(count);
    }
  }, 45_000);

  it.runIf(Boolean(redisUrl))('completes a scheduled batch when recording a PDF filing failure also fails', async () => {
    const { options, jobId } = await invoiceDeliveryFixture('BATCH-FIRST');
    const invoiceIds = [options.invoiceId, randomUUID(), randomUUID()];
    const invoiceNumbers = [options.invoiceNumber, 'BATCH-FILING-FAILURE', 'BATCH-LAST'];
    const failedInvoiceId = invoiceIds[1];
    await db('invoices').insert(invoiceIds.slice(1).map((invoice_id, index) => ({
      tenant: TENANT, invoice_id, invoice_number: invoiceNumbers[index + 1],
      client_id: CLIENT, status: 'sent', currency_code: 'USD', total_amount: 10000,
    })));
    mockInvoiceDeliveryRender(() => 'Scheduled invoice PDF');

    const filingError = new Error('fixture: scheduled PDF filing refused');
    const recordAssociation = DocumentAssociation.create;
    const filing = vi.spyOn(DocumentAssociation, 'create').mockImplementation(async (trx, association) => {
      if (association.entity_type === 'invoice' && association.entity_id === failedInvoiceId) throw filingError;
      return recordAssociation(trx, association);
    });
    onTestFinished(() => { filing.mockRestore(); });

    const jobModule = await import('server/src/services/job.service');
    const { JobService } = await vi.importActual<typeof jobModule>('server/src/services/job.service');
    const service = await JobService.create();
    const create = vi.spyOn(jobModule.JobService, 'create').mockResolvedValue(service);
    const recordDetail = service.updateJobDetailRecord.bind(service);
    const progressError = new Error('fixture: failed PDF detail write refused');
    let rejectedDetail = false;
    const progress = vi.spyOn(service, 'updateJobDetailRecord').mockImplementation(async (detailId, status, metadata) => {
      if (!rejectedDetail && status === 'failed' && metadata?.invoiceId === failedInvoiceId) {
        const detail = await db('job_details').where({ tenant: TENANT, job_id: jobId, detail_id: detailId }).first();
        if (detail?.step_name === 'pdf') {
          rejectedDetail = true;
          throw progressError;
        }
      }
      await recordDetail(detailId, status, metadata);
    });
    onTestFinished(() => { create.mockRestore(); progress.mockRestore(); });

    const providerSend = vi.fn(async (_message: { attachments?: { filename: string }[] }) => ({
      success: true, providerId: 'fixture', providerType: 'smtp', sentAt: new Date(),
    }));
    class ScheduledBatchEmail extends BaseEmailService {
      protected getServiceName() { return 'ScheduledBatchEmail'; }
      protected getFromAddress() { return 'sender@example.test'; }
      protected async getEmailProvider() {
        return { providerId: 'fixture', providerType: 'smtp', sendEmail: providerSend } as import('@alga-psa/types').IEmailProvider;
      }
      protected override async logEmailSendResult() {}
    }
    const email = new ScheduledBatchEmail();
    sendEmail.mockImplementation(email.sendEmail.bind(email));
    const deliveredAttachments = () => providerSend.mock.calls.map(([message]) => message.attachments?.[0]?.filename);

    const runBatch = async (id: string, ids: string[]) => {
      await db('jobs').insert({ tenant: TENANT, job_id: id, type: 'invoice-email', status: 'pending' });
      return InvoiceEmailHandler.handle(randomUUID(), {
        jobServiceId: id, tenantId: TENANT, invoiceIds: ids, includeCopies: false,
        metadata: { tenantId: TENANT, user_id: USER },
        steps: ids.flatMap((invoiceId) => ['pdf', 'email'].map((type) => ({
          stepName: type, type, metadata: { invoiceId },
        }))),
      });
    };
    const summary = await runBatch(jobId, invoiceIds);
    expect(rejectedDetail).toBe(true);
    expect(summary).toMatchObject({
      successCount: 2, failureCount: 1, pendingCount: 0, uncertainCount: 0,
      results: [
        { invoiceId: invoiceIds[0], invoiceNumber: invoiceNumbers[0], status: 'sent' },
        {
          invoiceId: failedInvoiceId, invoiceNumber: invoiceNumbers[1], status: 'failed',
          error: `Failed to process Invoice #${invoiceNumbers[1]} for Race fixture: ${filingError.message}`,
          progressRecordingFailed: true,
        },
        { invoiceId: invoiceIds[2], invoiceNumber: invoiceNumbers[2], status: 'sent' },
      ],
    });
    await expect(getJobProgressAction(jobId)).resolves.toMatchObject({ header: { status: 'completed' } });
    const originalJob = await db('jobs').where({ tenant: TENANT, job_id: jobId }).first();
    expect(originalJob.metadata.deliverySummary).toEqual(summary);
    expect(summary.results.filter(({ status }) => status === 'sent')).toEqual([
      expect.objectContaining({ guidance: 'deliveryRecorded', settledByWorker: true }),
      expect.objectContaining({ guidance: 'deliveryRecorded', settledByWorker: true }),
    ]);
    expect(deliveredAttachments()).toEqual([invoiceNumbers[0], invoiceNumbers[2]].map((number) => `invoice_${number}.pdf`));

    filing.mockRestore();
    progress.mockRestore();
    const retryJobId = randomUUID();
    const retry = await runBatch(retryJobId, [failedInvoiceId]);
    expect(retry).toMatchObject({
      successCount: 1, failureCount: 0,
      results: [{ invoiceId: failedInvoiceId, invoiceNumber: invoiceNumbers[1], status: 'sent' }],
    });
    expect(deliveredAttachments()).toEqual([invoiceNumbers[0], invoiceNumbers[2], invoiceNumbers[1]].map((number) => `invoice_${number}.pdf`));
    expect(await db('jobs').where({ tenant: TENANT, job_id: jobId }).first()).toMatchObject({
      status: 'completed', metadata: { deliverySummary: originalJob.metadata.deliverySummary },
    });
  }, 45_000);

  it.runIf(Boolean(redisUrl)).each(['immediate', 'background'] as const)('retains the exact %s invoice attachment during refresh', async (path) => {
    const { options, doc, deliver } = await invoiceDeliveryFixture(path === 'immediate' ? 'RACE-101' : 'RACE-102');
    const { invoiceId, invoiceNumber } = options;
    const numberBefore = 'Attachment PDF A';
    const numberAfter = 'Concurrent PDF B';
    let marker = numberBefore;
    mockInvoiceDeliveryRender(() => marker);

    const service = createPDFGenerationService(TENANT);
    const attachmentReady = Promise.withResolvers<Buffer>();
    const resume = Promise.withResolvers<void>();
    sendEmail.mockImplementationOnce(async (message) => {
      attachmentReady.resolve(message.attachments[0].content);
      await resume.promise;
      return { success: true };
    });
    const delivery = deliver(path);
    let attached: Buffer;
    let original: { document_id: string; file_id: string; generation_key: string; generation_sha256: string; storage_path: string };
    try {
      attached = await Promise.race([
        attachmentReady.promise,
        delivery.then((outcome) => { throw new Error(`Delivery ended before attachment: ${JSON.stringify(outcome)}`); }),
      ]);
      expect(await pdfText(attached)).toContain(numberBefore);
      original = await doc();
      expect(original).toMatchObject({ is_client_visible: false, generation_sha256: sha256(attached) });
      marker = numberAfter;
      const upload = storage.upload.bind(storage);
      const refreshedBytes = Promise.withResolvers<Buffer>();
      const capture = vi.spyOn(storage, 'upload').mockImplementationOnce(async (bytes, ...args) => {
        if (!Buffer.isBuffer(bytes)) throw new Error('Expected a PDF buffer');
        refreshedBytes.resolve(bytes);
        return upload(bytes, ...args);
      });
      try {
        await service.generateAndStore({ ...options, version: 2, regenerate: true });
        const bytes = await refreshedBytes.promise;
        expect(await pdfText(bytes)).toContain(numberAfter);
        expect(sha256(bytes)).not.toBe(sha256(attached));
      } finally {
        capture.mockRestore();
      }
    } finally {
      resume.resolve();
      await delivery;
    }

    if (path === 'immediate') expect(await delivery).toMatchObject({ successCount: 1, failureCount: 0 });
    else expect(updateJobStatus).toHaveBeenCalledWith(expect.any(String), 'completed', expect.anything());
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(sendEmail.mock.calls[0][0].attachments).toHaveLength(1);
    const issued = await doc();
    expect(issued).toMatchObject({
      document_id: original.document_id, file_id: original.file_id, generation_key: original.generation_key,
      generation_sha256: sha256(attached), is_client_visible: true,
    });
    const stored = await FileStoreModel.findById(db, issued.file_id);
    expect(stored).toMatchObject({ file_id: original.file_id, storage_path: original.storage_path });
    const retained = await storage.download(stored!.storage_path);
    expect(retained).toEqual(attached);
    expect(sha256(retained)).toBe(issued.generation_sha256);
    clientViewer = true;
    const portal = await downloadClientInvoicePdf(invoiceId);
    expect(portal).toEqual({
      success: true, documentId: issued.document_id, pdfData: Array.from(attached), invoiceNumber,
    });
    if ('pdfData' in portal && portal.pdfData) expect(sha256(Buffer.from(portal.pdfData))).toBe(issued.generation_sha256);
  }, 45_000);

  it('downloads the issued invoice by identity and fails closed on changed bytes or MIME', async () => {
    const invoiceId = randomUUID();
    const invoiceNumber = 'ISSUED-101';
    await db('invoices').insert({ tenant: TENANT, invoice_id: invoiceId, invoice_number: invoiceNumber, client_id: CLIENT, status: 'sent' });
    const service = createPDFGenerationService(TENANT);
    const ast = template();
    const htmlContent = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}));
    const render = vi.spyOn(PDFGenerationService.prototype as unknown as Record<'getInvoiceHtml', () => Promise<unknown>>, 'getInvoiceHtml')
      .mockResolvedValue({ htmlContent, templateAst: ast, templateId: null, templateVersion: null });
    onTestFinished(() => { render.mockRestore(); });

    const name = `Invoice_${invoiceNumber}.pdf`;
    const failedRender = refuseNextFiling(name);
    await expect(service.generateAndStore({ userId: USER, invoiceId, invoiceNumber })).rejects.toThrow('fixture: document association refused');
    expect(await pdfText(failedRender()!)).toContain(fixtureHeading);
    expect(await db('documents').where({ tenant: TENANT, document_name: name })).toHaveLength(0);

    const filed = await service.generateAndStore({ userId: USER, invoiceId, invoiceNumber });
    await publishGeneratedDocumentsToClient(TENANT, 'invoice', invoiceId);
    const issued = await storage.download(filed.storage_path);
    await expect(readGeneratedPdfForDelivery(filed)).resolves.toEqual(issued);
    const upload = await competingUpload(invoiceId, 'invoice', name);

    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toEqual({
      success: true, documentId: filed.document_id, pdfData: Array.from(issued), invoiceNumber,
    });

    await writeFile(join(root, filed.storage_path), upload.bytes);
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toHaveProperty('actionError');
    await expect(readGeneratedPdfForDelivery(filed)).rejects.toThrow('The filed PDF could not be verified for delivery');

    await writeFile(join(root, filed.storage_path), issued);
    await db('documents').where({ tenant: TENANT, document_id: filed.document_id }).update({ mime_type: 'image/png' });
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toHaveProperty('actionError');

    await db('documents').where({ tenant: TENANT, document_id: filed.document_id }).update({ mime_type: 'application/pdf' });
    await db('external_files').where({ tenant: TENANT, file_id: filed.file_id }).update({ mime_type: 'image/png' });
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toHaveProperty('actionError');

    await db('invoices').where({ tenant: TENANT, invoice_id: invoiceId }).update({ client_id: randomUUID() });
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toMatchObject({ actionError: 'Invoice not found or access denied' });
    expect(render).toHaveBeenCalledTimes(2);
    await expectUploadIntact(upload);
  }, 30_000);

  it.each(['generated', 'historical'] as const)('serves the latest published invoice after a private regeneration (%s)', async (first) => {
    const { options } = await invoiceDeliveryFixture('ISSUED-LATEST');
    const service = createPDFGenerationService(TENANT);
    let version = 'A';
    mockInvoiceDeliveryRender(() => `Invoice version ${version}`);
    if (first === 'historical') {
      await fileHistoricalPdf('invoice', options.invoiceId, `Invoice_${options.invoiceNumber}.pdf`, `${options.invoiceNumber}.pdf`);
    } else {
      await service.generateAndStore(options);
      await publishGeneratedDocumentsToClient(TENANT, 'invoice', options.invoiceId);
    }

    version = 'B';
    const published = await service.generateAndStore({ ...options, regenerate: true });
    await publishGeneratedDocumentsToClient(TENANT, 'invoice', options.invoiceId);
    const issued = await storage.download(published.storage_path);

    version = 'C';
    const privatePdf = await service.generateAndStore({ ...options, regenerate: true });
    expect(await db('documents').where({ tenant: TENANT, document_id: privatePdf.document_id }).first())
      .toMatchObject({ is_client_visible: false });
    clientViewer = true;
    const unavailable = vi.spyOn(storage, 'download').mockRejectedValueOnce(new Error('Storage temporarily unavailable'));
    await expect(downloadClientInvoicePdf(options.invoiceId)).resolves.toHaveProperty('actionError');
    unavailable.mockRestore();
    await expect(downloadClientInvoicePdf(options.invoiceId)).resolves.toMatchObject({
      success: true, documentId: published.document_id, pdfData: Array.from(issued),
    });
  }, 45_000);

  it('downloads a moved or renamed historical invoice without rendering', async () => {
    const invoiceId = randomUUID();
    const invoiceNumber = 'HISTORICAL-01';
    const name = `Invoice_${invoiceNumber}.pdf`;
    await db('invoices').insert({ tenant: TENANT, invoice_id: invoiceId, invoice_number: invoiceNumber, client_id: CLIENT, status: 'sent' });
    const { documentId, bytes, fileId } = await fileHistoricalPdf('invoice', invoiceId, name, `${invoiceNumber}.pdf`);
    const render = vi.spyOn(PDFGenerationService.prototype, 'generateAndStore');
    onTestFinished(() => { render.mockRestore(); });
    const upload = await competingUpload(invoiceId, 'invoice', name);
    await db('documents').where({ tenant: TENANT, document_id: upload.documentId }).update({ folder_path: '/Clients/Invoices' });

    const document = () => db('documents').where({ tenant: TENANT, document_id: documentId });
    const expected = { success: true, documentId, pdfData: Array.from(bytes), invoiceNumber };
    await document().update({ folder_path: '/Archive' });
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toEqual(expected);

    await document().update({ document_name: 'Archived invoice.pdf' });
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toEqual(expected);

    // Evidence of issuance remains even when the original filename is inconsistent.
    await db('external_files').where({ tenant: TENANT, file_id: fileId }).update({ original_name: 'Unrelated.pdf' });
    await expect(downloadClientInvoicePdf(invoiceId)).resolves.toHaveProperty('actionError');
    expect(render).not.toHaveBeenCalled();
  });

  it('downloads a renamed and moved historical quote without rendering, then refuses ambiguous copies', async () => {
    const quoteId = randomUUID();
    const title = 'Historical proposal';
    const fileName = `${title}.pdf`;
    await db('quotes').insert({ tenant: TENANT, quote_id: quoteId, title, quote_number: 'Q-406', status: 'accepted', client_id: CLIENT });
    const { documentId, bytes } = await fileHistoricalPdf('quote', quoteId, fileName, fileName);
    const render = vi.spyOn(PDFGenerationService.prototype, 'generateAndStore');
    onTestFinished(() => { render.mockRestore(); });

    const document = () => db('documents').where({ tenant: TENANT, document_id: documentId });
    const expected = { success: true, documentId, pdfData: Array.from(bytes), fileName };
    await document().update({ document_name: 'Archived proposal.pdf' });
    await expect(downloadClientQuotePdf(quoteId)).resolves.toEqual(expected);

    const signed = await fileHistoricalPdf('quote', quoteId, `${title}-signed.pdf`, `${title}-signed.pdf`);
    await db('documents').where({ tenant: TENANT, document_id: signed.documentId }).update({ document_name: fileName });
    await document().update({ folder_path: '/Archive' });
    await expect(downloadClientQuotePdf(quoteId)).resolves.toEqual(expected);

    await fileHistoricalPdf('quote', quoteId, 'Second filing.pdf', fileName);
    await expect(downloadClientQuotePdf(quoteId)).rejects.toThrow('The filed PDF could not be verified for delivery');
    expect(render).not.toHaveBeenCalled();
  });

  it('uses the newest sent quote generation, ignoring a signed copy and a later same-name upload', async () => {
    const quoteId = randomUUID();
    const decisionId = randomUUID();
    const title = 'Issued proposal';
    await db('quotes').insert({ tenant: TENANT, quote_id: quoteId, title, quote_number: 'Q-405', status: 'accepted', client_id: CLIENT });
    const service = createPDFGenerationService(TENANT);
    const first = await service.generateAndStore({ quoteId, userId: USER });
    const latest = await service.generateAndStore({ quoteId, userId: USER });
    const signed = await service.generateAndStore({
      quoteId, userId: USER, quoteVariant: 'signed', quoteDecisionId: decisionId,
      acceptance: { acceptedAt: '2026-12-27T00:00:00Z', method: 'email_link' },
    });
    const row = (document_id: string) => db('documents').where({ tenant: TENANT, document_id });
    const keys = await Promise.all([first, latest, signed].map(async (pdf) => (await row(pdf.document_id!).first()).generation_key));
    const [firstKey, latestKey, signedKey] = keys.map((key) => JSON.parse(key));
    expect(firstKey.slice(0, 5)).toEqual(['v1', TENANT, 'quote', quoteId, 'sent']);
    expect(latestKey.slice(0, 5)).toEqual(firstKey.slice(0, 5));
    expect(latestKey[5]).not.toBe(firstKey[5]);
    expect(signedKey.slice(4)).toEqual(['signed', decisionId]);

    const upload = await competingUpload(quoteId, 'quote', `${title}.pdf`);
    const original = await storage.download(latest.storage_path);
    const render = vi.spyOn(PDFGenerationService.prototype, 'generateAndStore');
    onTestFinished(() => { render.mockRestore(); });
    await expect(downloadClientQuotePdf(quoteId)).resolves.toEqual({
      success: true, documentId: latest.document_id, pdfData: Array.from(original), fileName: `${title}.pdf`,
    });
    // A historical-looking candidate remains after the latest one fails.
    await row(first.document_id!).update({ generation_key: null, generation_sha256: null });
    await row(latest.document_id!).update({ mime_type: 'text/plain' });
    await expect(downloadClientQuotePdf(quoteId)).rejects.toThrow('The filed PDF could not be verified for delivery');
    await row(latest.document_id!).update({ mime_type: 'application/pdf' });
    await writeFile(join(root, latest.storage_path), upload.bytes);
    await expect(downloadClientQuotePdf(quoteId)).rejects.toThrow('The filed PDF could not be verified for delivery');
    await writeFile(join(root, latest.storage_path), original);
    await row(latest.document_id!).update({ generation_key: JSON.stringify([...latestKey.slice(0, 5), decisionId + '-invalid']) });
    await expect(downloadClientQuotePdf(quoteId)).rejects.toThrow('The filed PDF could not be verified for delivery');
    expect(render).not.toHaveBeenCalled();
  }, 45_000);

  it.runIf(Boolean(redisUrl))('blocks sales-order mail after rendering succeeds and filing rolls back, then files and sends once', async () => {
    const soId = randomUUID();
    await db('sales_orders').insert({ tenant: TENANT, so_id: soId, so_number: 'SO-FILING-01', client_id: CLIENT });
    await db('tenants').insert({ tenant: TENANT, client_name: fixtureBrand });
    const ast = template();
    const htmlContent = await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}));
    const render = vi.spyOn(PDFGenerationService.prototype as unknown as Record<'getSalesOrderHtml', () => Promise<unknown>>, 'getSalesOrderHtml')
      .mockResolvedValue({ htmlContent, templateAst: ast, templateId: null, templateVersion: null });
    onTestFinished(() => { render.mockRestore(); });
    const failedRender = refuseNextFiling('SalesOrder_SO-FILING-01.pdf');
    sendEmail.mockResolvedValue({ success: true, messageId: 'sales-order-message-1' });

    await expect(emailSalesOrderConfirmation(soId)).resolves.toMatchObject({
      success: false, error: 'The order confirmation PDF could not be filed or verified. No email was sent. Please try again.',
    });
    expect(await pdfText(failedRender()!)).toContain(fixtureHeading);
    expect(await db('documents').where({ tenant: TENANT, document_name: 'SalesOrder_SO-FILING-01.pdf' })).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();

    await expect(emailSalesOrderConfirmation(soId)).resolves.toMatchObject({
      success: true, messageId: 'sales-order-message-1',
    });
    const filed = await db('documents').where({ tenant: TENANT, document_name: 'SalesOrder_SO-FILING-01.pdf' });
    expect(filed).toHaveLength(1);
    expect(filed[0].is_client_visible).toBe(true);
    const attached = await storage.download(filed[0].storage_path);
    expect(filed[0].generation_sha256).toBe(sha256(attached));
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      entityType: 'sales_order', entityId: soId,
      attachments: [expect.objectContaining({ content: attached, contentType: 'application/pdf' })],
    }), undefined, expect.any(Function));
  }, 45_000);

  async function salesConfirmationFixture(caseName: string) {
    const soId = randomUUID();
    const soNumber = `SO-DELIVERY-${caseName}`;
    const salesOrder = () => db('sales_orders').where({ tenant: TENANT, so_id: soId });
    await db('sales_orders').insert({ tenant: TENANT, so_id: soId, so_number: soNumber, client_id: CLIENT, total_amount: 10000 });
    await db('tenants').insert({ tenant: TENANT, client_name: fixtureBrand });
    let marker = 'Confirmation PDF A';
    const render = vi.spyOn(PDFGenerationService.prototype as unknown as Record<
      'getSalesOrderHtml', () => Promise<unknown>
    >, 'getSalesOrderHtml').mockImplementation(async () => {
      const ast = template({ id: 'marker', type: 'text', content: { type: 'literal', value: `${marker} Total ${(await salesOrder().first('total_amount')).total_amount}` } });
      return { htmlContent: await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {})),
        templateAst: ast, templateId: null, templateVersion: null };
    });
    onTestFinished(() => { render.mockRestore(); });
    return {
      soId, soNumber, setMarker: (value: string) => { marker = value; },
      setAmount: (amount: number) => salesOrder().update({ total_amount: amount }),
      document: () => db('documents').where({ tenant: TENANT, document_name: `SalesOrder_${soNumber}.pdf` }).first(),
      send: () => emailSalesOrderConfirmation(soId),
    };
  }

  it.runIf(Boolean(redisUrl))('blocks a changed sales-order confirmation while the prior send is in flight', async () => {
    const fixture = await salesConfirmationFixture('EDITED');
    const started = Promise.withResolvers<Buffer>();
    const acknowledgement = Promise.withResolvers<{ success: boolean }>();
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
      started.resolve(params.attachments![0].content);
      return acknowledgement.promise;
    });
    const originalSend = fixture.send();
    const bytes = await started.promise;
    try {
      const original = await fixture.document();
      await fixture.setAmount(20000);
      await expect(fixture.send()).resolves.toMatchObject({
        success: false, retryable: false, error: expect.stringContaining('Resolve the previous delivery'),
      });
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(await fixture.document()).toMatchObject(original);
      expect(await storage.download(original.storage_path)).toEqual(bytes);
    } finally {
      acknowledgement.resolve({ success: true });
      await expect(originalSend).resolves.toMatchObject({ success: true });
    }
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.send()).resolves.toMatchObject({ success: true });
    expect(await pdfText(sendEmail.mock.calls.at(-1)?.[0].attachments[0].content)).toContain('Total 20000');
  }, 45_000);

  it.runIf(Boolean(redisUrl))('sends the edited sales confirmation when the first delivery settles during rendering', async () => {
    const fixture = await salesConfirmationFixture('ISSUED-DURING-RENDER');
    const started = Promise.withResolvers<Buffer>();
    const acknowledgement = Promise.withResolvers<{ success: boolean }>();
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
      started.resolve(params.attachments![0].content);
      return acknowledgement.promise;
    }).mockResolvedValueOnce({ success: true });

    const originalSend = fixture.send();
    try {
      const originalBytes = await Promise.race([started.promise, originalSend.then(() => {
        throw new Error('The first sales confirmation did not reach the provider');
      })]);
      const original = await fixture.document();
      await fixture.setAmount(20000);
      const upload = storage.upload.bind(storage);
      const settleDuringRender = vi.spyOn(storage, 'upload').mockImplementationOnce(async (bytes, ...args) => {
        if (!Buffer.isBuffer(bytes)) throw new Error('Expected rendered PDF bytes');
        expect(await pdfText(bytes)).toContain('Total 20000');
        acknowledgement.resolve({ success: true });
        await expect(originalSend).resolves.toMatchObject({ success: true });
        expect(await fixture.document()).toMatchObject({
          document_id: original.document_id, is_client_visible: true, invoice_delivery_attempts: [],
        });
        await expect(downloadSalesOrderPDF(fixture.soId)).resolves.toMatchObject({
          pdfData: Array.from(originalBytes),
        });
        return upload(bytes, ...args);
      });
      onTestFinished(() => { settleDuringRender.mockRestore(); });

      await expect(fixture.send()).resolves.toMatchObject({ success: true });
      expect(settleDuringRender).toHaveBeenCalledOnce();
      expect(sendEmail).toHaveBeenCalledTimes(2);
      const updatedBytes = sendEmail.mock.calls[1][0].attachments[0].content;
      expect(await pdfText(updatedBytes)).toContain('Total 20000');
      expect(await storage.download(original.storage_path)).toEqual(originalBytes);
      expect(await db('documents').where({ tenant: TENANT, document_id: original.document_id }).first())
        .toMatchObject({ file_id: original.file_id, generation_sha256: sha256(originalBytes), is_client_visible: true });
      await expect(downloadSalesOrderPDF(fixture.soId)).resolves.toMatchObject({
        pdfData: Array.from(updatedBytes),
      });
    } finally {
      acknowledgement.resolve({ success: true });
      await originalSend;
    }
  }, 45_000);

  it.runIf(Boolean(redisUrl))('sends the edited sales confirmation when the original settles before the initial issued lookup', async () => {
    const fixture = await salesConfirmationFixture('ISSUED-BEFORE-RENDER');
    const started = Promise.withResolvers<Buffer>();
    const acknowledgement = Promise.withResolvers<{ success: boolean }>();
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
      started.resolve(params.attachments![0].content);
      return acknowledgement.promise;
    }).mockResolvedValueOnce({ success: true });

    const originalSend = fixture.send();
    try {
      const originalBytes = await Promise.race([started.promise, originalSend.then(() => {
        throw new Error('The first sales confirmation did not reach the provider');
      })]);
      const original = await fixture.document();
      await fixture.setAmount(20000);
      const check = queue.hasPendingPdfRefusal.bind(queue);
      const settleBeforeLookup = vi.spyOn(queue, 'hasPendingPdfRefusal').mockImplementationOnce(async (key) => {
        expect((await fixture.document()).invoice_delivery_attempts).toHaveLength(1);
        acknowledgement.resolve({ success: true });
        await expect(originalSend).resolves.toMatchObject({ success: true });
        expect(await fixture.document()).toMatchObject({
          document_id: original.document_id, is_client_visible: true, invoice_delivery_attempts: [],
        });
        await expect(downloadSalesOrderPDF(fixture.soId)).resolves.toMatchObject({
          pdfData: Array.from(originalBytes),
        });
        return check(key);
      });
      onTestFinished(() => { settleBeforeLookup.mockRestore(); });

      await expect(fixture.send()).resolves.toMatchObject({ success: true });
      expect(settleBeforeLookup).toHaveBeenCalledOnce();
      expect(sendEmail).toHaveBeenCalledTimes(2);
      expect(await pdfText(sendEmail.mock.calls[1][0].attachments[0].content)).toContain('Total 20000');
      expect(await storage.download(original.storage_path)).toEqual(originalBytes);
    } finally {
      acknowledgement.resolve({ success: true });
      await originalSend;
    }
  }, 45_000);

  it.runIf(Boolean(redisUrl))('retains the sales confirmation attachment during staff download regeneration', async () => {
    const fixture = await salesConfirmationFixture('RACE');
    const prepared = Promise.withResolvers<Buffer>();
    const acknowledgement = Promise.withResolvers<{ success: boolean }>();
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => {
      prepared.resolve(params.attachments![0].content as Buffer);
      return acknowledgement.promise;
    });
    const sending = fixture.send();
    const attached = await Promise.race([prepared.promise, sending.then(() => {
      throw new Error('Sales confirmation never reached dispatch');
    })]);
    const original = await fixture.document();
    try {
      expect(await pdfText(attached)).toContain('Confirmation PDF A');
      expect(original.is_client_visible).toBe(false);
      fixture.setMarker('Concurrent confirmation PDF B');
      const upload = storage.upload.bind(storage);
      const generated = vi.spyOn(storage, 'upload').mockImplementationOnce(async (bytes, ...args) => {
        expect(Buffer.isBuffer(bytes)).toBe(true);
        expect(await pdfText(bytes as Buffer)).toContain('Concurrent confirmation PDF B');
        return upload(bytes, ...args);
      });
      try {
        await expect(downloadSalesOrderPDF(fixture.soId)).resolves.toMatchObject({
          soNumber: fixture.soNumber, pdfData: Array.from(attached),
        });
        expect(generated).toHaveBeenCalledOnce();
      } finally {
        generated.mockRestore();
      }
    } finally {
      acknowledgement.resolve({ success: true });
      await sending;
    }
    expect(await sending).toMatchObject({ success: true });
    const issued = await fixture.document();
    expect(issued).toMatchObject({
      document_id: original.document_id, file_id: original.file_id, generation_key: original.generation_key,
      is_client_visible: true, generation_sha256: sha256(attached), invoice_delivery_attempts: [],
    });
    expect(await storage.download(issued.storage_path)).toEqual(attached);
    expect(sendEmail.mock.calls[0][0].attachments).toHaveLength(1);
  }, 45_000);

  it.runIf(Boolean(redisUrl))('publishes only the attached sales confirmation among sales-order variants', async () => {
    const fixture = await salesConfirmationFixture('VARIANTS');
    await downloadSalesOrderPDF(fixture.soId, 'packing-slip');
    await downloadSalesOrderPDF(fixture.soId, 'pick-list');
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.send()).resolves.toMatchObject({ success: true });
    const documentIds = db('document_associations').where({
      tenant: TENANT, entity_type: 'sales_order', entity_id: fixture.soId,
    }).select('document_id');
    const documents = await db('documents').where({ tenant: TENANT }).whereIn('document_id', documentIds);
    expect(documents).toHaveLength(3);
    expect(documents.filter((doc) => doc.is_client_visible).map((doc) => doc.document_id))
      .toEqual([(await fixture.document()).document_id]);
  }, 45_000);

  it.runIf(Boolean(redisUrl))('declines rate-limited sales confirmation and releases it for a fresh retry', async () => {
    const fixture = await salesConfirmationFixture('RATE');
    sendEmail.mockImplementationOnce(async (params: BaseEmailParams) => params.rateLimitBehavior === 'fail'
      ? { success: false, metadata: { definitelyNotSent: true, retryable: false, errorCode: 'RATE_LIMITED' } }
      : { success: true, queued: true });
    await expect(fixture.send()).resolves.toMatchObject({ success: false, retryable: true });
    const refused = await fixture.document();
    expect(refused).toMatchObject({ is_client_visible: false, invoice_delivery_attempts: [] });
    fixture.setMarker('Confirmation PDF B after refusal');
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.send()).resolves.toMatchObject({ success: true });
    const sent = await fixture.document();
    const attached = sendEmail.mock.calls[1][0].attachments[0].content;
    expect(sent.file_id).not.toBe(refused.file_id);
    expect(sent).toMatchObject({ is_client_visible: true, generation_sha256: sha256(attached), invoice_delivery_attempts: [] });
    expect(await storage.download(sent.storage_path)).toEqual(attached);
  }, 45_000);

  it.runIf(Boolean(redisUrl))('recovers a refused sales confirmation without releasing an overlapping attempt', async () => {
    await freshDeliveryWorker(undefined, true);
    const fixture = await salesConfirmationFixture('REFUSAL-DB');
    const service = createPDFGenerationService(TENANT);
    const stored = await service.generateAndStore({ salesOrderId: fixture.soId, userId: USER });
    const active = await prepareSalesOrderConfirmationAttachment(TENANT, fixture.soId, stored);
    const connection = vi.spyOn(databaseAccess, 'createTenantKnex');
    sendEmail.mockImplementationOnce(async () => {
      connection.mockRejectedValue(new Error('Reservation write unavailable'));
      return { success: false, metadata: { definitelyNotSent: true } };
    });
    try {
      await expect(fixture.send()).resolves.toMatchObject({ success: false, retryable: true });
      expect((await fixture.document()).invoice_delivery_attempts).toHaveLength(2);
      expect(await queue.getStats()).toMatchObject({ pendingCount: 1 });
    } finally {
      connection.mockRestore();
    }
    fixture.setMarker('Confirmation PDF B');
    await fixture.setAmount(20000);
    await expect(fixture.send()).resolves.toMatchObject({ success: false });
    expect(sendEmail).toHaveBeenCalledOnce();
    expect((await fixture.document()).invoice_delivery_attempts).toHaveLength(2);

    const recovery = await freshDeliveryWorker(undefined, true);
    expect(await recovery.processReady()).toBe(0);
    const due = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 70_000);
    try {
      expect(await recovery.processReady()).toBe(1);
    } finally {
      due.mockRestore();
    }
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(await fixture.document()).toMatchObject({ invoice_delivery_attempts: [active.attemptId], is_client_visible: false });
    await active.release();
    sendEmail.mockResolvedValueOnce({ success: true });
    await expect(fixture.send()).resolves.toMatchObject({ success: true });
    const bytes = sendEmail.mock.calls[1][0].attachments[0].content as Buffer;
    const issued = await fixture.document();
    expect(await pdfText(bytes)).toContain('Confirmation PDF B Total 20000');
    expect(await storage.download(issued.storage_path)).toEqual(bytes);
    expect(issued).toMatchObject({ generation_sha256: sha256(bytes), invoice_delivery_attempts: [], is_client_visible: true });
    expect(await recovery.getStats()).toMatchObject({ pendingCount: 0 });
    expect(sendEmail).toHaveBeenCalledTimes(2);
  }, 45_000);

  it('delivers the selected generated PDF and verifies the bytes again at delivery', async () => {
    const quoteId = randomUUID();
    const decisionId = randomUUID();
    await db('quotes').insert({
      tenant: TENANT, quote_id: quoteId, quote_number: 'Q-301', title: 'Delivery Fixture',
      status: 'accepted', created_by: USER, client_id: CLIENT,
    });
    await db('quote_decisions').insert({
      tenant: TENANT, quote_id: quoteId, decision_id: decisionId, decision: 'accepted', method: 'email_link',
      signer_name: 'Fixture Signer', signer_email: 'signer@example.test', decided_at: '2026-12-27T00:00:00Z',
    });
    const upload = await competingUpload(quoteId, 'quote', 'Delivery Fixture-signed.pdf');
    sendEmail.mockResolvedValue({ success: true });
    const selected = await createPDFGenerationService(TENANT).generateAndStore({
      quoteId, quoteDecisionId: decisionId, quoteVariant: 'signed', userId: USER,
      acceptance: { acceptedAt: '2026-12-27T00:00:00Z', method: 'email_link', signerName: 'Fixture Signer' },
    });
    expect(selected.document_id).not.toBe(upload.documentId);

    // Simulate a storage replacement after the selected artifact passed the
    // lookup hash check and immediately before the delivery read.
    const originalDownload = storage.download.bind(storage);
    const delivery = vi.spyOn(storage, 'download').mockImplementationOnce(async (path) => {
      await writeFile(join(root, path), await markedPdf('Bytes changed after selection'));
      return originalDownload(path);
    });
    try {
      const refused = await finalizeLinkAcceptedQuote(TENANT, quoteId, decisionId);
      expect(refused.documentId).toBe(selected.document_id);
      expect(refused.documentId).not.toBe(upload.documentId);
      expect(refused.errors).toContain('The signed PDF could not be verified for delivery');
      expect(sendEmail).not.toHaveBeenCalled();
      expect(delivery).toHaveBeenCalledOnce();
      // Retry renders a replacement, without ever asking the transport to send
      // the changed file or the same-name upload.
      const delivered = await finalizeLinkAcceptedQuote(TENANT, quoteId, decisionId);
      expect(delivered).toMatchObject({ emailSent: true, errors: [] });
      expect(delivered.documentId).not.toBe(refused.documentId);
      expect(delivered.documentId).not.toBe(upload.documentId);
      const doc = await db('documents').where({ tenant: TENANT, document_id: delivered.documentId }).first();
      const file = await FileStoreModel.findById(db, doc.file_id);
      const attached: Buffer = sendEmail.mock.calls[0][0].attachments[0].content;
      expect(sendEmail).toHaveBeenCalledOnce();
      expect(sendEmail.mock.calls[0][0].to).toEqual(['signer@example.test']);
      expect(attached).toEqual(await originalDownload(file!.storage_path));
      expect(sha256(attached)).toBe(doc.generation_sha256);
      const text = await pdfText(attached);
      expect(text).toContain(fixtureHeading);
      expect(text).toContain('Fixture Signer');
      expect(text).not.toContain('User uploaded PDF');
      expect(text).not.toContain('Bytes changed after selection');
      await expectUploadIntact(upload);
    } finally {
      delivery.mockRestore();
    }
  }, 45_000);

  it.each([
    { mode: 'svg', visible: true }, { mode: 'raster', visible: true },
    { mode: 'missing', visible: false }, { mode: 'unauthorized', visible: false },
    { mode: 'invalid', visible: false }, { mode: 'unavailable', visible: false },
    { mode: 'loopback', visible: false },
  ])('prints actual standard label branding for $mode', async ({ mode, visible }) => {
    let hits = 0;
    const canary = createServer((_request, response) => { hits++; response.end(); });
    await new Promise<void>((resolve) => canary.listen(0, '127.0.0.1', resolve));
    try {
      const id = randomUUID();
      const origin = `http://127.0.0.1:${(canary.address() as AddressInfo).port}`;
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="12"><rect width="40" height="12" fill="#e51ac7"/></svg>');
      if (mode === 'loopback') logoUrl = `${origin}/fixture.png`;
      else if (mode !== 'missing') {
        const raster = mode === 'raster';
        const bytes = raster ? await sharp(svg).png().toBuffer()
          : mode === 'invalid' ? Buffer.from('invalid SVG content') : svg;
        const mime = raster ? 'image/png' : 'image/svg+xml';
        const path = randomUUID();
        if (mode !== 'unavailable') await storage.upload(bytes, path, { mime_type: mime });
        await db('external_files').insert({
          tenant: TENANT, file_id: id, storage_path: path, mime_type: mime, file_size: bytes.length,
        });
        await db('documents').insert({ tenant: TENANT, document_id: id, file_id: id });
        if (mode !== 'unauthorized') {
          await db('document_associations').insert({
            tenant: TENANT, document_id: id, entity_id: TENANT, entity_type: 'tenant', is_entity_logo: true,
          });
        }
        logoUrl = `/api/documents/view/${id}`;
      }
      const { pdf } = await renderLabelBatchPdf(TENANT, [{
        viewModel: {
          labelClass: 'ticket-work-tag', entityType: 'ticket', recordId: id,
          url: `${origin}/msp/tickets/${id}`, identifier: 'T-235', code128Value: null,
          title: 'Fixture label', clientName: 'Fixture Client', detail: null,
        },
      }], { kind: 'one-per-page', pageSize: { width: 4, height: 2, unit: 'in' } }, {
        missingImageText: () => 'Image unavailable',
      });
      const text = await pdfText(pdf);
      expect(text).toContain('T-235');
      if (visible) expect(text).not.toContain(fixtureBrand);
      else expect(text).toContain(fixtureBrand);

      const pinkPixels = await countPinkPixels(pdf);
      if (visible) expect(pinkPixels).toBeGreaterThan(100);
      else expect(pinkPixels).toBe(0);
      expect(hits).toBe(0);
    } finally {
      await new Promise<void>((resolve) => canary.close(() => resolve()));
    }
  }, 30_000);

  it.each(['count', 'download', 'expanded', 'deadline', 'remaining', 'deduplication'] as const)(
    'shares quote line, template and final HTML budgets for %s',
    async (constraint) => {
      const quoteId = randomUUID();
      await db('quotes').insert({ tenant: TENANT, quote_id: quoteId, quote_number: 'Q-assets' });
      const tile = (width: number, color: string) =>
        sharp({ create: { width, height: 4, channels: 3, background: color } });
      const jpeg = await tile(17, '#221195').jpeg().toBuffer();
      const png = await tile(28, '#119522').png().toBuffer();
      const extra = await tile(39, '#951122').png().toBuffer();
      const lineFile = await StorageService.uploadFile(TENANT, jpeg, 'line.jpg', {
        uploaded_by_id: USER, mime_type: 'image/jpeg', metadata: { context: 'document_preview' },
      });
      const templateFile = await StorageService.uploadFile(TENANT, png, 'logo.png', {
        uploaded_by_id: USER, mime_type: 'image/png',
      });
      const logoDoc = randomUUID();
      // System-signed rendering can see the actual public logo and the
      // derivative copies belonging to this quote's lines.
      await db('documents').insert({ tenant: TENANT, document_id: logoDoc, file_id: templateFile.file_id });
      await db('document_associations').insert({
        tenant: TENANT, document_id: logoDoc, entity_id: TENANT, entity_type: 'tenant', is_entity_logo: true,
      });
      await db('quote_items').insert([0, 1].map((display_order) => ({
        tenant: TENANT, quote_id: quoteId, quote_item_id: randomUUID(),
        image_file_id: lineFile.file_id, display_order,
      })));
      const lineLength = `data:image/jpeg;base64,${jpeg.toString('base64')}`.length;
      const logoLength = `data:image/png;base64,${png.toString('base64')}`.length;
      const limits: Partial<RenderAssetLimits> = {
        count: { maxAssets: 1 },
        download: { maxTotalBytes: jpeg.length + png.length - 1 },
        expanded: { maxExpandedOutputBytes: 2 * lineLength - 1 },
        deadline: { totalTimeoutMs: 500 },
        remaining: { totalTimeoutMs: 500 },
        deduplication: { maxAssets: 2, maxTotalBytes: jpeg.length + png.length, maxExpandedOutputBytes: 2 * lineLength + logoLength },
      }[constraint];
      const source = `/api/documents/view/${templateFile.file_id}`;
      const lineImage = { type: 'path', path: 'line_items.0.image_url' } as const;
      const nonImageBindings = constraint === 'deduplication'
        ? Array.from({ length: 8 }, (_, index) => ({
          id: `non-image-${index}`, type: index % 2 ? 'richText' as const : 'text' as const, content: lineImage,
        })) : [];
      const ast = template(
        ...nonImageBindings,
        { id: 'first-line', type: 'image', src: lineImage, alt: lineImage },
        { id: 'second-line', type: 'image', src: { type: 'path', path: 'line_items.1.image_url' } },
        { id: 'logo', type: 'image', src: { type: 'literal', value: source } },
      );
      const render = vi.spyOn(templateRenderer, 'renderTemplateAstHtmlDocument').mockImplementation(async (...args) => {
        const html = await renderTemplateAstHtmlDocument(...args);
        if (constraint === 'deduplication') {
          const payload = jpeg.toString('base64');
          expect(html.split(payload)).toHaveLength(3);
          expect(html).not.toMatch(/alt="data:image/);
          expect(html).not.toMatch(/>data:image/);
        }
        return html.replace('</body>', `<img src="data:image/png;base64,${extra.toString('base64')}" alt="Extra"></body>`);
      });
      const originalRead = storage.getReadStream.bind(storage);
      let resolveStream: ((stream: Readable) => void) | undefined;
      const stalled = new Readable({ read() {} });
      let lineSignal: AbortSignal | undefined;
      let lineWasActiveWhenLogoStarted = false;
      const read = vi.spyOn(storage, 'getReadStream').mockImplementation(async (path, range, signal) => {
        if (constraint === 'remaining') {
          if (path === lineFile.storage_path) {
            lineSignal = signal;
            await delay(120);
          } else if (path === templateFile.storage_path) {
            lineWasActiveWhenLogoStarted = lineSignal?.aborted === false;
            return new Promise((resolve) => { resolveStream = resolve; });
          }
        }
        if (constraint === 'deadline' && path === lineFile.storage_path) {
          return new Promise((resolve) => { resolveStream = resolve; });
        }
        return originalRead(path, range, signal);
      });
      try {
        const service = new PDFGenerationService(TENANT, limits);
        const pdf = await service.generatePDF({ quoteId, userId: USER, renderAsService: true, templateAst: ast });
        const text = await pdfText(pdf);
        expect(text).toContain(fixtureHeading);
        if (constraint !== 'download') expect(text).toContain('Extra');
        const widths = await inspectPdf(pdf, (path) => execFileSync('pdfimages', ['-list', path], { encoding: 'utf8' }))
          .then((report) => report.split('\n').slice(2).filter(Boolean).map((row) => Number(row.trim().split(/\s+/)[3])));
        expect(widths).toEqual({
          count: [17, 17], download: [17, 17, 39], expanded: [17], deadline: [], remaining: [17, 17], deduplication: [17, 17, 28],
        }[constraint]);
        const paths = read.mock.calls.map(([path]) => path);
        expect(paths.filter((path) => path === lineFile.storage_path)).toHaveLength(1);
        const logoCount = ['deduplication', 'remaining'].includes(constraint) ? 1 : 0;
        expect(paths.filter((path) => path === templateFile.storage_path)).toHaveLength(logoCount);
        if (constraint === 'remaining') expect(lineWasActiveWhenLogoStarted).toBe(true);
        if (constraint === 'deadline' || constraint === 'remaining') {
          expect(read.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true);
          expect(resolveStream).toBeDefined();
          const started = vi.spyOn(stalled, '_read');
          resolveStream!(stalled);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(stalled.destroyed).toBe(true);
          expect(started).not.toHaveBeenCalled();
          expect(read).toHaveBeenCalledTimes(1 + logoCount);
        }
      } finally {
        stalled.destroy();
        render.mockRestore();
        read.mockRestore();
      }
    }, 12_000,
  );

  it('prints worksheet image markers during storage failure and recovers on retry', async () => {
    const fileId = randomUUID();
    const missing = randomUUID();
    const bytes = await sharp({
      create: { width: 40, height: 20, channels: 3, background: '#e51ac7' },
    }).png().toBuffer();
    await storage.upload(bytes, fileId, { mime_type: 'image/png' });
    await db('documents').insert({ tenant: TENANT, document_id: randomUUID(), file_id: fileId });
    await db('external_files').insert({
      tenant: TENANT, file_id: fileId, storage_path: fileId, mime_type: 'image/png',
      file_size: bytes.length, is_deleted: false,
    });
    await db('render_document_viewers').insert({ tenant: TENANT, user_id: USER, file_id: fileId });
    const print = () => renderLabelBatchPdf(TENANT, [{
      templateCode: STANDARD_LABEL_TICKET_CUSTOMER_WORKSHEET_CODE,
      viewModel: {
        labelClass: 'ticket-work-tag', entityType: 'ticket', recordId: QUOTE,
        url: `https://psa.example.test/msp/tickets/${QUOTE}`, identifier: 'T-235', code128Value: null,
        title: 'Fixture worksheet', clientName: 'Fixture Client', detail: null,
        ticketDescriptionRichText: [
          { type: 'image', props: { url: `/api/documents/view/${missing}`, name: 'Missing screenshot' } },
          { type: 'image', props: { url: `/api/documents/view/${fileId}`, name: 'Recoverable screenshot' } },
        ],
      },
    }], { kind: 'one-per-page', pageSize: { width: 8.5, height: 11, unit: 'in' } }, {
      principal: { user_id: USER, tenant: TENANT } as IUser,
      missingImageText: (name) => `Image omitted - ${name}`,
    });

    const read = vi.spyOn(storage, 'getReadStream').mockRejectedValueOnce(new Error('fixture storage outage'));
    try {
      const outage = await print();
      const outageText = await pdfText(outage.pdf);
      expect(outageText).toContain('Image omitted - Missing screenshot');
      expect(outageText).toContain('Image omitted - Recoverable screenshot');
      expect(outage).toMatchObject({ missingImages: 1, unavailableImages: 1 });

      const retry = await print();
      expect(retry).toMatchObject({ missingImages: 1, unavailableImages: 0 });
      const retryText = await pdfText(retry.pdf);
      expect(retryText).toContain('Image omitted - Missing screenshot');
      expect(retryText).not.toContain('Image omitted - Recoverable screenshot');
      expect(await countPinkPixels(retry.pdf)).toBeGreaterThan(100);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  }, 30_000);

  it.each([
    { name: 'total only', bindings: ['componentTotal'], total: true, rate: false },
    { name: 'unit price only', bindings: ['componentRate'], total: false, rate: true },
    { name: 'both prices', bindings: ['componentTotal', 'componentRate'], total: true, rate: true },
    { name: 'unpriced', bindings: [], total: false, rate: false },
    { name: 'unresolved binding', bindings: ['missing'], total: false, rate: false },
    { name: 'orphaned price cells', bindings: [], childRows: true, total: false, rate: false },
    { name: 'restored total column', bindings: [], childRows: true, total: true, rate: false },
    { name: 'restored rate column', bindings: [], childRows: true, total: false, rate: true },
    { name: 'both restored columns', bindings: [], childRows: true, total: true, rate: true },
  ])('renders only visible component amounts ($name)', async ({ bindings, childRows, total, rate }) => {
    const invoiceId = randomUUID();
    const templateId = randomUUID();
    const itemId = randomUUID();
    const detailId = randomUUID();
    const allocatedTotal = 7253;
    const unitPrice = 1947;
    const ast = template(
      { id: 'invoice-number', type: 'text', content: { type: 'path', path: 'invoiceNumber' } },
      ...bindings.map((bindingId) => ({
        id: bindingId, type: 'field' as const, binding: { bindingId }, format: 'currency' as const,
      })),
    );
    ast.bindings = { values: {
      componentTotal: { id: 'componentTotal', kind: 'value', path: ' items.0.components.0.total ' },
      componentRate: { id: 'componentRate', kind: 'value', path: 'items.0.components.0.unitPrice' },
    } };
    await db('invoice_templates').insert({
      tenant: TENANT, template_id: templateId, name: 'Component pricing', version: 1, templateAst: ast,
    });
    if (childRows) {
      ast.bindings.collections = { items: { id: 'items', kind: 'collection', path: 'items' } };
      const column = (id: string, label: string): TemplateDynamicTableNode['columns'][number] => ({
        id, header: { i18nKey: id, defaultValue: label }, value: { type: 'literal', value: '' },
      });
      const table: TemplateDynamicTableNode = {
        id: 'charges', type: 'dynamic-table',
        repeat: { sourceBinding: { bindingId: 'items' }, itemBinding: 'item' },
        columns: [column('quantity', 'Quantity')],
        childRows: {
          sourcePath: 'item.components', itemBinding: 'component',
          cells: {
            quantity: { value: { type: 'path', path: 'component.quantity' }, format: 'number' },
            total: { value: { type: 'path', path: 'component.total' }, format: 'currency' },
            rate: { value: { type: 'path', path: 'component.unitPrice' }, format: 'currency' },
          },
        },
      };
      if (ast.layout.type !== 'document') throw new Error('Expected a document');
      ast.layout.children.push(table);
      const saved = db('invoice_templates').where({ tenant: TENANT, template_id: templateId });
      await saved.clone().update({ templateAst: ast });
      if (total) table.columns.push(column('total', 'Total'));
      if (rate) table.columns.push(column('rate', 'Rate'));
      await saved.update({ templateAst: ast });
    }
    await db('invoice_template_assignments').insert({
      tenant: TENANT, scope_type: 'tenant', template_source: 'custom', invoice_template_id: templateId,
    });
    await db('clients').insert({ tenant: TENANT, client_id: CLIENT, client_name: 'Fixture client', locale: 'en-US' });
    await db('invoices').insert({
      tenant: TENANT, invoice_id: invoiceId, invoice_number: 'COMPONENT-101', client_id: CLIENT, status: 'sent',
      currency_code: 'USD', invoice_date: '2026-12-01', due_date: '2026-12-30', subtotal: 98000, tax: 0, total_amount: 98000,
    });
    await db('invoice_charges').insert({
      tenant: TENANT, invoice_id: invoiceId, item_id: itemId, description: 'Managed IT',
      quantity: 1, unit_price: 98000, total_price: 98000, net_amount: 98000, tax_amount: 0,
      bundle_presentation: {
        version: 1,
        components: [{
          serviceId: randomUUID(), name: 'Backup', quantity: 3, order: 0, pricingBasis: 'unit', detailItemIds: [detailId],
        }],
      },
    });
    await db('invoice_charge_details').insert({ tenant: TENANT, item_id: itemId, item_detail_id: detailId, rate: unitPrice });
    await db('invoice_charge_fixed_details').insert({ tenant: TENANT, item_detail_id: detailId, allocated_amount: allocatedTotal });
    onTestFinished(async () => {
      await db('invoice_template_assignments').where({ invoice_template_id: templateId }).delete();
      await db('clients').where({ tenant: TENANT, client_id: CLIENT, client_name: 'Fixture client' }).delete();
    });

    const projected: string[] = [];
    const captureProjection = ({ sql }: { sql: string }) => {
      if (sql.includes('"invoice_charge_fixed_details" as "icfd"')) projected.push(sql);
    };
    const expectProjection = () => {
      expect.soft(projected).toHaveLength(total || rate ? 1 : 0);
      expect.soft(projected.some((sql) => sql.includes('icfd.allocated_amount'))).toBe(total);
      expect.soft(projected.some((sql) => sql.includes('icd.rate'))).toBe(rate);
      projected.length = 0;
    };
    db.on('query', captureProjection);
    onTestFinished(() => { db.removeListener('query', captureProjection); });

    clientViewer = true;
    const payload = await getClientInvoicePreview(invoiceId);
    expectProjection();
    if (!('invoice' in payload)) throw new Error(`Preview did not load: ${JSON.stringify(payload)}`);
    expect(payload.template?.template_id).toBe(templateId);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('bundle_component_amounts');
    const charge = JSON.parse(JSON.stringify(payload.invoice.invoice_charges[0]));
    const component = charge.bundle_components?.components[0];
    if (childRows || total || rate) expect.soft(component).toMatchObject({ name: 'Backup', quantity: 3 });
    if (total) expect.soft(component?.total).toBe(allocatedTotal);
    else expect.soft(component ?? {}).not.toHaveProperty('total');
    if (rate) expect.soft(component?.unitPrice).toBe(unitPrice);
    else expect.soft(component ?? {}).not.toHaveProperty('unitPrice');

    const preview = await renderTemplateOnServer(templateId, mapDbInvoiceToWasmViewModel(payload.invoice), {
      invoiceId, paginate: true, includeLicenceBreakdownAppendix: false,
    });
    if (!('html' in preview)) throw new Error(`Preview did not render: ${JSON.stringify(preview)}`);
    expect(preview.documentHtml).toBeTruthy();
    const browser = await browserPoolService.getBrowser();
    try {
      const page = await browser.newPage();
      try {
        await page.setContent('<iframe sandbox="allow-same-origin"></iframe>');
        await page.$eval('iframe', (element, html) => { element.srcdoc = html; }, preview.documentHtml!);
        await page.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.getElementById('invoice-number'), { timeout: 5_000 });
        const text = await page.$eval('iframe', (element) => element.contentDocument!.body.innerText);
        expect(text).toContain('COMPONENT-101');
        expect.soft(text.includes('$72.53')).toBe(total);
        expect.soft(text.includes('$19.47')).toBe(rate);
      } finally {
        await page.close();
      }
    } finally {
      await browserPoolService.releaseBrowser(browser);
    }

    const pdf = await createPDFGenerationService(TENANT).generatePDF({
      invoiceId, userId: USER, includeLicenceBreakdownAppendix: false,
    });
    expectProjection();
    const text = await pdfText(pdf);
    expect(text).toContain('COMPONENT-101');
    expect.soft(text.includes('$72.53')).toBe(total);
    expect.soft(text.includes('$19.47')).toBe(rate);
  }, 60_000);

  it.each([
    ['https://psa.example.test', '//psa.example.test'],
    ['http://psa.example.test:80', 'https://psa.example.test:443'],
    ['https://psa.example.test:443', 'http://psa.example.test:80'],
  ])('prints authorized document pixels with app %s and reference %s', async (app, origin) => {
    const fileId = randomUUID();
    const bytes = await sharp({
      create: { width: 40, height: 20, channels: 3, background: '#e51ac7' },
    }).png().toBuffer();
    await storage.upload(bytes, fileId, { mime_type: 'image/png' });
    await db('documents').insert({ tenant: TENANT, document_id: randomUUID(), file_id: fileId });
    await db('external_files').insert({
      tenant: TENANT, file_id: fileId, storage_path: fileId, mime_type: 'image/png',
      file_size: bytes.length, is_deleted: false,
    });
    await db('render_document_viewers').insert({ tenant: TENANT, user_id: USER, file_id: fileId });
    const ast: TemplateAst = {
      kind: 'invoice-template-ast', version: TEMPLATE_AST_VERSION,
      layout: { id: 'root', type: 'document', children: [
        { id: 'image', type: 'image', src: { type: 'literal', value: `${origin}/api/documents/view/${fileId}` } },
      ] },
    };
    const print = async (user_id: string) => renderHtmlToPdf(
      await renderTemplateAstHtmlDocument(ast, evaluateTemplateAst(ast, {}), {
        assets: { knex: db, tenant: TENANT, principal: { user_id, tenant: TENANT } as IUser },
      }),
      { format: 'letter', printBackground: true },
    );
    vi.stubEnv('NEXTAUTH_URL', app);
    vi.stubEnv('APP_URL', undefined);
    vi.stubEnv('APPLICATION_URL', undefined);
    const read = vi.spyOn(storage, 'getReadStream');
    const publicFetch = vi.spyOn(isolatedRendering, 'fetchPublicRenderImage').mockResolvedValue(null);
    try {
      expect.soft(await countPinkPixels(await print(USER))).toBeGreaterThan(100);
      expect.soft(await countPinkPixels(await print(randomUUID()))).toBe(0);
      expect.soft(read).toHaveBeenCalledTimes(1);
      expect(publicFetch).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      publicFetch.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('resolves a document image only for the authorized tenant viewer and only in the image node', async () => {
    const fileId = randomUUID();
    const documentId = randomUUID();
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    await storage.upload(bytes, fileId, { mime_type: 'image/png' });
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
