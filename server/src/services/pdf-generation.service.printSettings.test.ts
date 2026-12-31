import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TemplateAst } from '@alga-psa/types';

vi.mock('@alga-psa/db', () => ({
  runWithTenant: vi.fn(async (_tenant: string, callback: () => Promise<unknown>) => callback()),
  createTenantKnex: vi.fn(),
  // BillingEngine -> @alga-psa/inventory/lib -> @alga-psa/assets/actions pulls in
  // AssetAuditService, which extends BaseService at module scope; the barrel this
  // test imports evaluates that whole chain even though it never calls into it.
  BaseService: class {},
  withTransaction: vi.fn(async (_knex: unknown, work: (trx: unknown) => Promise<unknown>) => work(undefined)),
  tenantDb: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  getInvoiceForRendering: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/invoiceTemplates', () => ({
  getInvoiceTemplates: vi.fn(),
  getInvoiceTemplate: vi.fn(),
}));

vi.mock('@alga-psa/formatting/avatarUtils', () => ({
  getClientLogoUrl: vi.fn(),
}));

vi.mock('@alga-psa/formatting/blocknoteUtils', () => ({
  convertBlockContentToHTML: vi.fn(),
}));

vi.mock('@alga-psa/billing/lib/invoice-template-ast/evaluator', () => ({
  evaluateTemplateAst: vi.fn(),
}));

vi.mock('@alga-psa/billing/lib/invoice-template-ast/server-render', () => ({
  renderTemplateAstHtmlDocument: vi.fn(),
}));

vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: { createProvider: vi.fn() },
  generateStoragePath: vi.fn(),
  FileStoreModel: { create: vi.fn() },
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@alga-psa/workflow-streams', async (importOriginal) => ({
  ...((await importOriginal()) as any),
  buildDocumentGeneratedPayload: vi.fn(),
}));

import { PDFGenerationService } from '@alga-psa/billing/services';
import { browserPoolService } from '../../../packages/billing/src/services/browserPoolService';

const buildTemplateAst = ({
  paperPreset,
  marginMm,
  widthPx,
  heightPx,
  paddingPx,
}: {
  paperPreset?: 'Letter' | 'A4' | 'Legal';
  marginMm?: number;
  widthPx: number;
  heightPx: number;
  paddingPx: number;
}): TemplateAst => ({
  kind: 'invoice-template-ast',
  version: 1,
  metadata: paperPreset && typeof marginMm === 'number' ? { printSettings: { paperPreset, marginMm } } : undefined,
  layout: {
    id: 'document-root',
    type: 'document',
    style: {
      inline: {
        width: `${widthPx}px`,
        height: `${heightPx}px`,
      },
    },
    children: [
      {
        id: 'page-root',
        type: 'section',
        style: {
          inline: {
            width: `${widthPx}px`,
            height: `${heightPx}px`,
            padding: `${paddingPx}px`,
          },
        },
        children: [],
      },
    ],
  },
});

describe('PDFGenerationService print settings', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('passes resolved format and margin options to page.pdf(...)', async () => {
    const page = {
      setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
      setRequestInterception: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      setContent: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue([]),
      pdf: vi.fn().mockResolvedValue(Buffer.from('pdf-output')),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const context = {
      newPage: vi.fn().mockResolvedValue(page),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const browser = {
      createBrowserContext: vi.fn().mockResolvedValue(context),
    };
    const originalGetBrowser = browserPoolService.getBrowser;
    const originalReleaseBrowser = browserPoolService.releaseBrowser;
    browserPoolService.getBrowser = vi.fn().mockResolvedValue(browser) as any;
    browserPoolService.releaseBrowser = vi.fn().mockResolvedValue(undefined) as any;

    const service = new PDFGenerationService('tenant-1');
    const templateAst = buildTemplateAst({
      paperPreset: 'Legal',
      marginMm: 18,
      widthPx: 816,
      heightPx: 1344,
      paddingPx: 68,
    });

    try {
      await (service as any).generatePDFBuffer('<html><body>Invoice</body></html>', templateAst);

      expect(page.setJavaScriptEnabled).toHaveBeenCalledWith(false);
      expect(page.setRequestInterception).toHaveBeenCalledWith(true);
      expect(context.close).toHaveBeenCalledOnce();
      expect(browserPoolService.releaseBrowser).toHaveBeenCalledWith(browser);
      expect(page.pdf).toHaveBeenCalledWith({
        format: 'Legal',
        printBackground: true,
        margin: {
          top: '18mm',
          right: '18mm',
          bottom: '18mm',
          left: '18mm',
        },
      });
    } finally {
      browserPoolService.getBrowser = originalGetBrowser;
      browserPoolService.releaseBrowser = originalReleaseBrowser;
    }
  });

  it('generates a PDF successfully for a template with explicit paper preset and margin settings', async () => {
    const page = {
      setJavaScriptEnabled: vi.fn().mockResolvedValue(undefined),
      setRequestInterception: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      setContent: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue([]),
      pdf: vi.fn().mockResolvedValue(Buffer.from('pdf-output')),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const context = {
      newPage: vi.fn().mockResolvedValue(page),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const browser = {
      createBrowserContext: vi.fn().mockResolvedValue(context),
    };
    const originalGetBrowser = browserPoolService.getBrowser;
    const originalReleaseBrowser = browserPoolService.releaseBrowser;
    browserPoolService.getBrowser = vi.fn().mockResolvedValue(browser) as any;
    browserPoolService.releaseBrowser = vi.fn().mockResolvedValue(undefined) as any;

    const service = new PDFGenerationService('tenant-1');
    const templateAst = buildTemplateAst({
      paperPreset: 'Letter',
      marginMm: 16,
      widthPx: 816,
      heightPx: 1056,
      paddingPx: 60,
    });
    (service as any).getInvoiceHtml = vi.fn().mockResolvedValue({
      htmlContent: '<html><body>Invoice</body></html>',
      templateAst,
    });

    try {
      const pdfBuffer = await service.generatePDF({
        invoiceId: 'inv-1',
        userId: 'user-1',
      });

      expect(Buffer.isBuffer(pdfBuffer)).toBe(true);
      expect(context.close).toHaveBeenCalledOnce();
      expect(page.pdf).toHaveBeenCalledWith({
        format: 'Letter',
        printBackground: true,
        margin: {
          top: '16mm',
          right: '16mm',
          bottom: '16mm',
          left: '16mm',
        },
      });
    } finally {
      browserPoolService.getBrowser = originalGetBrowser;
      browserPoolService.releaseBrowser = originalReleaseBrowser;
    }
  });
});
