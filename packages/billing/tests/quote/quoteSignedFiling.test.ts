import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { HTTPRequest } from 'puppeteer';

const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const QUOTE_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const DECISION_ID = '44444444-4444-4444-8444-444444444444';
const signedPdf = Buffer.from('%PDF-signed');

const createTenantKnex = vi.fn();
const mapDbQuoteToViewModel = vi.fn();
const resolveQuoteTemplateAst = vi.fn();
const quoteGetById = vi.fn();
const uploadMock = vi.fn();
const createFileStoreMock = vi.fn();
const getBrowserMock = vi.fn();
const releaseBrowserMock = vi.fn();
const documentInsertMock = vi.fn();
const documentAssociationCreateMock = vi.fn();
const publishWorkflowEventMock = vi.fn();
let existingSigned: unknown = undefined;

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  runWithTenant: async (_tenant: string, fn: () => Promise<unknown>) => fn(),
  withTransaction: (conn: any, handler: (trx: any) => Promise<unknown>) => handler(conn),
  tenantDb: () => ({
    table: (table: string) => {
      if (table === 'quotes') {
        const query: any = {};
        query.where = vi.fn(() => query);
        query.first = vi.fn(async () => ({ title: 'Proposal', quote_number: 'Q-0042' }));
        return query;
      }
      if (table === 'documents') {
        return {
          where: ({ is_client_visible }: { is_client_visible?: boolean }) => ({
            first: async () => is_client_visible ? existingSigned : undefined,
            update: async () => 0,
          }),
          insert: documentInsertMock,
        };
      }
      throw new Error(`Unexpected tenantDb table access: ${table}`);
    },
    tenantJoin: (builder: any) => builder,
  }),
}));

vi.mock('@alga-psa/documents/models', () => ({
  DocumentAssociation: { create: (...args: any[]) => documentAssociationCreateMock(...args) },
}));

vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({
  getTenantDefaultLocale: async () => 'en',
  getUserInfoForEmail: async () => null,
  resolveEmailLocale: async () => 'en',
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: (...args: any[]) => publishWorkflowEventMock(...args),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('../../src/lib/adapters/quoteAdapters', () => ({
  mapDbQuoteToViewModel: (...args: any[]) => mapDbQuoteToViewModel(...args),
}));

vi.mock('../../src/lib/quote-template-ast/templateSelection', () => ({
  resolveQuoteTemplateAst: (...args: any[]) => resolveQuoteTemplateAst(...args),
}));

vi.mock('../../src/models/quote', () => ({
  default: {
    getById: (...args: any[]) => quoteGetById(...args),
  },
}));

vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: {
    createProvider: async () => ({
      upload: (...args: any[]) => uploadMock(...args),
      getReadStream: async () => Readable.from([signedPdf]),
    }),
  },
  generateStoragePath: (...parts: string[]) => parts.join('/'),
  FileStoreModel: {
    create: (...args: any[]) => createFileStoreMock(...args),
    findById: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock('../../src/services/browserPoolService', () => ({
  browserPoolService: {
    getBrowser: (...args: any[]) => getBrowserMock(...args),
    releaseBrowser: (...args: any[]) => releaseBrowserMock(...args),
  },
}));

import { createPDFGenerationService, SIGNED_QUOTE_FILE_SUFFIX } from '../../src/services/pdfGenerationService';
import { getStandardQuoteTemplateAstByCode } from '../../src/lib/quote-template-ast/standardTemplates';
import { buildQuoteViewModelAcceptance } from '../../src/lib/quoteAcceptance';

const acceptance = {
  signerName: 'Casey Signer',
  signerEmail: 'casey@example.com',
  signerTitle: 'CTO',
  acceptedAt: '2026-07-18T23:30:00.000Z',
  method: 'email_link',
  ipAddress: '203.0.113.9',
  timeZone: 'America/Los_Angeles',
};

const baseViewModel = {
  quote_id: QUOTE_ID,
  quote_number: 'Q-0042',
  title: 'Proposal',
  currency_code: 'USD',
  subtotal: 0,
  discount_total: 0,
  tax: 0,
  total_amount: 0,
  client: { name: 'Client', address: null },
  tenant: { name: 'Tenant', address: null },
  line_items: [],
  phases: [],
};

const renderedHtml = async () => {
  const browser = await getBrowserMock.mock.results[0].value;
  const context = await browser.createBrowserContext.mock.results[0].value;
  const page = await context.newPage.mock.results[0].value;
  return page.setContent.mock.calls[0][0] as string;
};

describe('signed quote filing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    existingSigned = undefined;
    getBrowserMock.mockResolvedValue({
      createBrowserContext: vi.fn(async () => ({
        newPage: vi.fn().mockResolvedValue({
          setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
          setRequestInterception: vi.fn().mockResolvedValue(undefined),
          on: vi.fn(),
          setContent: vi.fn().mockResolvedValue(undefined),
          evaluate: vi.fn().mockResolvedValue([]),
          pdf: vi.fn().mockResolvedValue(signedPdf),
          close: vi.fn().mockResolvedValue(undefined),
        }),
        close: vi.fn().mockResolvedValue(undefined),
      })),
    });
    releaseBrowserMock.mockResolvedValue(undefined);
    createTenantKnex.mockResolvedValue({ knex: { scope: 'knex', raw: vi.fn().mockResolvedValue(undefined) }, tenant: TENANT_ID });
    mapDbQuoteToViewModel.mockImplementation(async (_k: unknown, _t: string, _id: string, opts?: { acceptance?: typeof acceptance }) => ({
      ...baseViewModel,
      accepted_by_name: opts?.acceptance ? opts.acceptance.signerName : null,
      acceptance: opts?.acceptance ? buildQuoteViewModelAcceptance(opts.acceptance, opts.acceptance.signerName) : null,
    }));
    resolveQuoteTemplateAst.mockResolvedValue({
      templateAst: getStandardQuoteTemplateAstByCode('standard-quote-default'),
      source: 'standard-fallback',
      standardCode: 'standard-quote-default',
    });
    uploadMock.mockImplementation(async (_b: Buffer, path: string) => ({ path }));
    createFileStoreMock.mockResolvedValue({ file_id: 'file-1', storage_path: 'stored/x.pdf', file_size: 11 });
    documentInsertMock.mockResolvedValue({ document_id: 'doc-1' });
    documentAssociationCreateMock.mockResolvedValue({ association_id: 'assoc-1' });
    publishWorkflowEventMock.mockResolvedValue(undefined);
  });

  it('files the signed copy as its own client-visible, quote-linked "-signed" document', async () => {
    const service = createPDFGenerationService(TENANT_ID);
    const result = await service.generateAndStore({
      quoteId: QUOTE_ID,
      quoteNumber: 'Q-0042',
      userId: USER_ID,
      quoteVariant: 'signed',
      quoteDecisionId: DECISION_ID,
      acceptance,
    });

    expect(SIGNED_QUOTE_FILE_SUFFIX).toBe('-signed');
    expect(documentInsertMock).toHaveBeenCalledTimes(1);
    const [row] = documentInsertMock.mock.calls[0];
    expect(row).toMatchObject({
      document_name: 'Proposal-signed.pdf',
      is_client_visible: true,
      folder_path: '/Quotes/Generated',
      tenant: TENANT_ID,
      generation_key: expect.stringContaining(DECISION_ID),
      generation_sha256: createHash('sha256').update(signedPdf).digest('hex'),
    });
    expect(row.document_name).toMatch(/-signed\.pdf$/);
    expect(createFileStoreMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ original_name: 'Proposal-signed.pdf' })
    );
    expect(documentAssociationCreateMock).toHaveBeenCalledTimes(1);
    expect(documentAssociationCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entity_id: QUOTE_ID, entity_type: 'quote' })
    );
    expect(result.document_id).toBeDefined();
  });

  it('stamps the acceptance block on the signed render only', async () => {
    const service = createPDFGenerationService(TENANT_ID);
    await service.generateAndStore({ quoteId: QUOTE_ID, userId: USER_ID, quoteVariant: 'signed', quoteDecisionId: DECISION_ID, acceptance });
    const html = await renderedHtml();
    expect(html).toContain('data-quote-acceptance-block');
    expect(html).toContain('Casey Signer');
    expect(html).toContain('203.0.113.9');
    expect(mapDbQuoteToViewModel).toHaveBeenCalledWith(expect.anything(), TENANT_ID, QUOTE_ID, { acceptance: expect.objectContaining({ signerName: 'Casey Signer' }) });
  });

  it('leaves the sent copy exactly as before: same name, no block, no acceptance passed', async () => {
    const service = createPDFGenerationService(TENANT_ID);
    await service.generateAndStore({ quoteId: QUOTE_ID, quoteNumber: 'Q-0042', userId: USER_ID });
    const html = await renderedHtml();
    expect(html).not.toContain('data-quote-acceptance-block');
    expect(documentInsertMock.mock.calls[0][0].document_name).toBe('Proposal.pdf');
    expect(mapDbQuoteToViewModel).toHaveBeenCalledWith(expect.anything(), TENANT_ID, QUOTE_ID, { acceptance: undefined });
  });

  it('isolates signed and sent exports and closes each context before releasing the pooled browser', async () => {
    const service = createPDFGenerationService(TENANT_ID);
    await service.generateAndStore({ quoteId: QUOTE_ID, userId: USER_ID, quoteVariant: 'signed', quoteDecisionId: DECISION_ID, acceptance });
    await service.generateAndStore({ quoteId: QUOTE_ID, userId: USER_ID });

    const browser = await getBrowserMock.mock.results[0].value;
    expect(browser.createBrowserContext).toHaveBeenCalledTimes(2);
    const contexts = await Promise.all(browser.createBrowserContext.mock.results.map((result: { value: Promise<unknown> }) => result.value));
    expect(contexts[0]).not.toBe(contexts[1]);
    for (const [index, result] of browser.createBrowserContext.mock.results.entries()) {
      const context = await result.value;
      const page = await context.newPage.mock.results[0].value;
      expect(page.setJavaScriptEnabled).toHaveBeenCalledWith(false);
      expect(page.setRequestInterception).toHaveBeenCalledWith(true);
      expect(page.setRequestInterception.mock.invocationCallOrder[0]).toBeLessThan(page.setContent.mock.invocationCallOrder[0]);
      const onRequest = page.on.mock.calls.find(([event]: [string]) => event === 'request')![1];
      const request = { url: () => 'http://127.0.0.1/private', resourceType: () => 'image', abort: vi.fn(), continue: vi.fn() };
      onRequest(request as unknown as HTTPRequest);
      expect(request.abort).toHaveBeenCalledWith('blockedbyclient');
      expect(request.continue).not.toHaveBeenCalled();
      expect(page.close).toHaveBeenCalledOnce();
      expect(context.close).toHaveBeenCalledOnce();
      expect(context.close.mock.invocationCallOrder[0]).toBeLessThan(releaseBrowserMock.mock.invocationCallOrder[index]);
    }
    expect(releaseBrowserMock).toHaveBeenCalledTimes(2);
    expect(releaseBrowserMock).toHaveBeenNthCalledWith(1, browser);
    expect(releaseBrowserMock).toHaveBeenNthCalledWith(2, browser);
  });

  it('reuses an already-issued signed document instead of filing a second one', async () => {
    existingSigned = {
      document_id: 'doc-signed', file_id: 'file-signed', source_template_id: null,
      generation_sha256: createHash('sha256').update(signedPdf).digest('hex'),
    };
    const { FileStoreModel } = await import('@alga-psa/storage');
    vi.mocked(FileStoreModel.findById).mockResolvedValueOnce({
      file_id: 'file-signed', storage_path: 'stored/signed.pdf', tenant: TENANT_ID, mime_type: 'application/pdf',
    } as Awaited<ReturnType<typeof FileStoreModel.findById>>);

    const service = createPDFGenerationService(TENANT_ID);
    const result = await service.generateAndStore({ quoteId: QUOTE_ID, userId: USER_ID, quoteVariant: 'signed', quoteDecisionId: DECISION_ID, acceptance });

    expect(result).toMatchObject({ document_id: 'doc-signed', file_id: 'file-signed' });
    expect(documentInsertMock).not.toHaveBeenCalled();
    expect(uploadMock).not.toHaveBeenCalled();
  });

  it('refuses a signed copy without acceptance details', async () => {
    const service = createPDFGenerationService(TENANT_ID);
    await expect(
      service.generateAndStore({ quoteId: QUOTE_ID, userId: USER_ID, quoteVariant: 'signed', quoteDecisionId: DECISION_ID })
    ).rejects.toThrow(/acceptance/i);
  });
});
