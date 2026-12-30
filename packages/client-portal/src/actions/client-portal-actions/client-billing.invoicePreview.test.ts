import { Readable } from 'node:stream';
import type { RenderAssetLimits } from '@alga-psa/core/rendering/isolatedRendering';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';
import { mapDbInvoiceToWasmViewModel } from '@alga-psa/billing/lib/adapters/invoiceAdapters';

const currentUser = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'client', roles: [] };
const staffUser = { ...currentUser, user_id: 'staff-1', user_type: 'internal' };
const LOGO_ID = 'aaaa1111-0000-4000-8000-000000000001';
const IMAGE_ID = 'bbbb2222-0000-4000-8000-000000000002';
const LOGO_REFERENCE = `/api/documents/view/${LOGO_ID}?t=123`;
const IMAGE_REFERENCE = `/api/documents/view/${IMAGE_ID}`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGbYAAAAASUVORK5CYII=', 'base64');
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const svg = (fill: string) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="${fill}"/></svg>`,
);

const mocks = vi.hoisted(() => ({
  getConnection: vi.fn(),
  getInvoiceForRendering: vi.fn(),
  getInvoiceTemplates: vi.fn(),
  getStoredTemplates: vi.fn(),
  getResolvedInvoiceTemplateId: vi.fn(),
  read: vi.fn(),
  fetchPublicImage: vi.fn(async () => null),
  staffRender: false,
  limits: undefined as Partial<RenderAssetLimits> | undefined,
  authorize: vi.fn(),
  paginationUnavailable: false,
  invoiceRow: undefined as Record<string, unknown> | undefined,
  // external_files rows by id, each tagged with its owning tenant
  files: new Map<string, Record<string, unknown>>(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (action: any) =>
    async (...args: any[]) =>
      action(mocks.staffRender ? staffUser : currentUser, { tenant: currentUser.tenant }, ...args),
}));

function chain(first: () => unknown) {
  const c: any = {};
  for (const m of ['where', 'whereNot', 'select']) c[m] = vi.fn(() => c);
  c.first = vi.fn(async () => first());
  return c;
}

vi.mock('@alga-psa/db', () => ({
  getConnection: (...a: any[]) => mocks.getConnection(...a),
  withTransaction: (conn: any, handler: (trx: any) => Promise<unknown>) => handler(conn),
  createTenantKnex: async () => ({ knex: await mocks.getConnection() }),
  // Applies the tenant filter like the real tenantDb: a row only matches for its own tenant.
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => {
      if (table === 'external_files') {
        let id = '';
        const c: any = {
          where: (w: any) => { id = w.file_id; return c; },
          first: async () => {
            const row = mocks.files.get(id);
            return row && row.tenant === tenant ? row : undefined;
          },
        };
        return c;
      }
      return conn(table);
    },
    unscoped: (table: string) => conn(table),
    tenantJoin: (q: any) => q,
  }),
}));

vi.mock('@alga-psa/storage', () => ({
  StorageProviderFactory: { createProvider: async () => ({ getReadStream: mocks.read }) },
}));

vi.mock('@alga-psa/documents/lib/publicTenantLogo', () => ({
  isPublicTenantLogoFile: async (_db: unknown, tenant: string, id: string) =>
    tenant === 'tenant-1' && id === LOGO_ID,
}));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getAuthorizedDocumentByFileId: mocks.authorize,
}));
vi.mock('@alga-psa/core/rendering/isolatedRendering', async (original) => {
  const rendering = await original<typeof import('@alga-psa/core/rendering/isolatedRendering')>();
  return {
    ...rendering,
    fetchPublicRenderImage: mocks.fetchPublicImage,
    withRenderAssetResolver: (
      options: Parameters<typeof rendering.withRenderAssetResolver>[0],
      visit: Parameters<typeof rendering.withRenderAssetResolver>[1],
    ) => rendering.withRenderAssetResolver({ ...options, limits: mocks.limits }, visit),
  };
});

vi.mock('./clientBillingPermissions', () => ({
  getClientIdFromPortalUser: vi.fn(async () => 'client-1'),
  hasClientBillingReadPermission: vi.fn(async () => true),
}));

vi.mock('@alga-psa/billing/actions/invoiceJobActions', () => ({ scheduleInvoiceEmailAction: vi.fn() }));
vi.mock('@alga-psa/billing/models/invoice', () => ({ default: { getAllTemplates: mocks.getStoredTemplates } }));
vi.mock('@alga-psa/billing/models/quote', () => ({ default: {} }));
vi.mock('@alga-psa/billing/models/quoteActivity', () => ({ default: {} }));
vi.mock('@alga-psa/billing/services', () => ({ recalculateQuoteFinancials: vi.fn(), getStoredInvoicePdf: vi.fn() }));
vi.mock('@alga-psa/billing/actions/invoiceQueries', () => ({
  fetchInvoicesByClient: vi.fn(),
  getInvoiceLineItems: vi.fn(),
  getInvoiceForRendering: (...a: any[]) => mocks.getInvoiceForRendering(...a),
  getResolvedInvoiceTemplateId: (...a: any[]) => mocks.getResolvedInvoiceTemplateId(...a),
}));
vi.mock('@alga-psa/billing/actions/invoiceTemplates', async (original) => ({
  ...await original<typeof import('@alga-psa/billing/actions/invoiceTemplates')>(),
  getInvoiceTemplates: mocks.getInvoiceTemplates,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/core/server', () => ({ deleteEntityWithValidation: vi.fn() }));
vi.mock('@alga-psa/billing/services/pdfGenerationService', () => ({
  createPDFGenerationService: () => ({
    resolveRenderLocale: async () => 'en',
    resolveRenderCountry: async () => undefined,
  }),
}));
vi.mock('@alga-psa/billing/services/enterpriseMarketplaceBridge', () => ({
  isEnterpriseMarketplaceBuild: () => false,
}));
vi.mock('@alga-psa/billing/lib/invoice-template-ast/previewPagination.server', async (original) => {
  const pagination = await original<typeof import('@alga-psa/billing/lib/invoice-template-ast/previewPagination.server')>();
  return {
    ...pagination,
    paginateDocumentPreviewHtml: (...args: Parameters<typeof pagination.paginateDocumentPreviewHtml>) =>
      mocks.paginationUnavailable ? { html: args[0], pageCount: 0 } : pagination.paginateDocumentPreviewHtml(...args),
  };
});
vi.mock('@alga-psa/billing/actions/invoiceModification', () => ({ finalizeInvoice: vi.fn(), unfinalizeInvoice: vi.fn() }));
vi.mock('@alga-psa/jobs', () => ({ JobService: class {}, JobStatus: {} }));

const file = (id: string, overrides: Record<string, unknown> = {}) => ({
  file_id: id,
  tenant: currentUser.tenant,
  is_deleted: false,
  mime_type: 'image/png',
  file_size: PNG.length,
  storage_path: id,
  bytes: PNG,
  ...overrides,
});

const templateWith = (id: string, extra: Record<string, unknown> = {}): { template_id: string; templateAst: TemplateAst } => ({
  template_id: id,
  name: id,
  version: 1,
  templateAst: {
    kind: 'invoice-template-ast',
    version: TEMPLATE_AST_VERSION,
    layout: {
      id: 'root',
      type: 'document',
      children: [
        { id: 'logo', type: 'image', alt: { type: 'literal', value: 'Tenant logo' }, src: { type: 'path', path: 'tenantClient.logoUrl' } },
        { id: 'image', type: 'image', alt: { type: 'literal', value: 'Template image' }, src: { type: 'literal', value: IMAGE_REFERENCE } },
        { id: 'invoice-number', type: 'text', content: { type: 'path', path: 'invoiceNumber' } },
      ],
    },
  } satisfies TemplateAst,
  ...extra,
});

const invoiceFixture = {
  invoice_id: 'inv-1',
  invoice_number: 'INV-1',
  invoice_date: '2026-02-01',
  due_date: '2026-02-15',
  client: { name: 'Acme' },
  tenantClient: { name: 'MSP', address: null, logoUrl: LOGO_REFERENCE },
  invoice_charges: [],
};

async function getPreview() {
  const { getClientInvoicePreview } = await import('./client-billing');
  const payload = await getClientInvoicePreview('inv-1');
  if (!('invoice' in payload) || !payload.template?.templateAst) throw new Error('Missing preview fixture');
  return payload;
}

async function renderFinal() {
  const { renderTemplateOnServer } = await import('@alga-psa/billing/actions/invoiceTemplates');
  const { invoice, template } = await getPreview();
  const result = await renderTemplateOnServer(template!.template_id!, mapDbInvoiceToWasmViewModel(invoice), {
    templateAst: template!.templateAst, invoiceId: invoice.invoice_id,
  });
  return result;
}

function seedSvg(id: string, bytes: Buffer) {
  mocks.files.set(id, file(id, { mime_type: 'image/svg+xml', file_size: bytes.length, bytes }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.files.clear();
  for (const id of [LOGO_ID, IMAGE_ID]) mocks.files.set(id, file(id));
  mocks.invoiceRow = { invoice_id: 'inv-1', client_id: 'client-1', status: 'sent' };
  mocks.getConnection.mockResolvedValue((table: string) => {
    if (table === 'invoices') return chain(() => mocks.invoiceRow);
    throw new Error(`Unexpected table: ${table}`);
  });
  mocks.authorize.mockResolvedValue({ document_id: 'image-document' });
  mocks.limits = undefined;
  mocks.paginationUnavailable = false;
  mocks.read.mockImplementation(async (id: string) => Readable.from([mocks.files.get(id)?.bytes]));
  mocks.getInvoiceForRendering.mockResolvedValue(invoiceFixture);
  mocks.getInvoiceTemplates.mockResolvedValue([templateWith('tpl-std', { isStandard: true }), templateWith('tpl-custom')]);
  mocks.getStoredTemplates.mockImplementation(() => mocks.getInvoiceTemplates());
  mocks.getResolvedInvoiceTemplateId.mockResolvedValue(null);
});

describe('getClientInvoicePreview', () => {
  it('keeps both stored SVG references until the authorized final render', async () => {
    seedSvg(LOGO_ID, svg('red'));
    seedSvg(IMAGE_ID, svg('blue'));

    const payload = await getPreview();
    const earlyReads = mocks.read.mock.calls.length;
    const result = await renderFinal();
    expect(result).toMatchObject({ html: expect.stringContaining('INV-1') });
    expect(payload.invoice.tenantClient?.logoUrl).toBe(LOGO_REFERENCE);
    expect(payload.template?.templateAst?.layout).toMatchObject({
      children: [expect.anything(), expect.objectContaining({ src: { type: 'literal', value: IMAGE_REFERENCE } }), expect.anything()],
    });
    expect(earlyReads).toBe(0);
    for (const color of ['red', 'blue']) {
      expect(result).toMatchObject({ html: expect.stringContaining(`data:image/svg+xml;base64,${svg(color).toString('base64')}`) });
    }
    expect(mocks.authorize).toHaveBeenCalledExactlyOnceWith(expect.anything(), currentUser.tenant, currentUser, IMAGE_ID);
    expect(mocks.read.mock.calls.map(([id]) => id)).toEqual([LOGO_ID, IMAGE_ID]);
  });

  it('refuses an invoice that belongs to another client, before loading or reading anything', async () => {
    mocks.invoiceRow = undefined;
    const { getClientInvoicePreview } = await import('./client-billing');
    const result = await getClientInvoicePreview('inv-other');

    expect(result).toEqual({ actionError: 'Invoice not found or access denied', messageKey: 'client-portal:errors.billing.invoiceNotFound' });
    expect(mocks.getInvoiceForRendering).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('keeps text containing document references out of image resolution', async () => {
    const template = templateWith('tpl-ref-text');
    if (template.templateAst.layout.type !== 'document') throw new Error('Expected a document');
    template.templateAst.layout.children.push({
      id: 'reference-text', type: 'text', content: { type: 'literal', value: '/api/documents/view/cccc3333' },
    });
    mocks.getInvoiceTemplates.mockResolvedValue([template]);
    const result = await renderFinal();

    expect(result).toMatchObject({ html: expect.stringContaining('/api/documents/view/cccc3333') });
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['count', { maxAssets: 1 }],
    ['downloaded bytes', { maxTotalBytes: PNG.length }],
    ['encoded bytes', { maxExpandedOutputBytes: PNG_URI.length }],
  ] as const)('shares the %s budget between the logo and template', async (_limit, limits) => {
    mocks.limits = limits;
    const result = await renderFinal();
    expect('html' in result && result.html.split(PNG_URI).length - 1).toBe(1);
    expect(mocks.read).toHaveBeenCalledOnce();
  });

  it.each([true, false])('deduplicates the logo source and charges repeated output (fits=%s)', async (fits) => {
    const template = templateWith('tpl-shared');
    if (template.templateAst.layout.type !== 'document') throw new Error('Expected a document');
    const image = template.templateAst.layout.children[1];
    if (image.type !== 'image') throw new Error('Expected an image');
    image.src = { type: 'literal', value: `/api/documents/view/${LOGO_ID}` };
    mocks.getInvoiceTemplates.mockResolvedValue([template]);
    mocks.limits = { maxAssets: 1, maxTotalBytes: PNG.length, maxExpandedOutputBytes: PNG_URI.length * (fits ? 2 : 1) };

    const result = await renderFinal();
    expect('html' in result && result.html.split(PNG_URI).length - 1).toBe(fits ? 2 : 1);
    expect(mocks.read).toHaveBeenCalledOnce();
  });

  it.each([true, false])('uses one deadline and stops late asset reads (logo completes=%s)', async (completes) => {
    await renderFinal(); // Load the renderer before starting the controlled clock.
    mocks.read.mockClear();
    mocks.limits = { totalTimeoutMs: 50, perAssetTimeoutMs: 80 };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const signals: AbortSignal[] = [];
      let releaseLogo!: (stream: Readable) => void;
      let markLogoStarted!: () => void;
      const logoStarted = new Promise<void>((resolve) => { markLogoStarted = resolve; });
      mocks.read.mockImplementation((_path, _range, signal: AbortSignal) => {
        signals.push(signal);
        if (signals.length === 1) {
          markLogoStarted();
          return new Promise<Readable>((resolve) => { releaseLogo = resolve; });
        }
        return new Promise<Readable>(() => {});
      });
      const response = renderFinal();
      await Promise.race([
        logoStarted,
        response.then(() => { throw new Error('Render ended before starting the logo read'); }),
      ]);
      await vi.advanceTimersByTimeAsync(30);
      expect(mocks.read).toHaveBeenCalledOnce();
      if (completes) releaseLogo(Readable.from([PNG]));
      await vi.advanceTimersByTimeAsync(20);
      const result = await response;
      expect('html' in result && result.html.split(PNG_URI).length - 1).toBe(completes ? 1 : 0);
      expect(mocks.read).toHaveBeenCalledTimes(completes ? 2 : 1);
      expect(signals.every((signal) => signal === signals[0] && signal.aborted)).toBe(true);
      if (!completes) {
        const late = Readable.from([PNG]);
        releaseLogo(late);
        await vi.advanceTimersByTimeAsync(100);
        expect(late.destroyed).toBe(true);
        expect(mocks.read).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  describe('template selection', () => {
    it('uses the resolved client/tenant template when available', async () => {
      mocks.getResolvedInvoiceTemplateId.mockResolvedValue('tpl-custom');
      const { getClientInvoicePreview } = await import('./client-billing');
      const result: any = await getClientInvoicePreview('inv-1');
      expect(result.template.template_id).toBe('tpl-custom');
    });

    it('falls back to the first standard template, then the first template', async () => {
      mocks.getResolvedInvoiceTemplateId.mockResolvedValue('tpl-missing');
      const { getClientInvoicePreview } = await import('./client-billing');
      expect(((await getClientInvoicePreview('inv-1')) as any).template.template_id).toBe('tpl-std');

      mocks.getInvoiceTemplates.mockResolvedValue([templateWith('tpl-a'), templateWith('tpl-b')]);
      expect(((await getClientInvoicePreview('inv-1')) as any).template.template_id).toBe('tpl-a');
    });

    it('returns a null template when none exist', async () => {
      mocks.getInvoiceTemplates.mockResolvedValue([]);
      const { getClientInvoicePreview } = await import('./client-billing');
      expect(((await getClientInvoicePreview('inv-1')) as any).template).toBeNull();
    });
  });
});

const browserMarker = '<script>document.body.dataset.executed = "yes";</script>';
const fixtureCss = '#portal-marker, #invoice-number { color: rgb(1, 2, 3); }';
const fixtureHtml = `<p id="invoice-number">Override invoice</p>
  <img src="https://preview-canary.invalid/image.png">${browserMarker}`;

// Bridge the two server actions in-process while Chromium mounts the production preview components.
describe('client invoice preview in Chromium', () => {
  let browser: Browser;
  let script: string;
  let styles: string;

  beforeAll(async () => {
    const billing = fileURLToPath(new URL('../../../../billing/src/components/billing-dashboard/', import.meta.url));
    const bundle = await build({
      stdin: {
        resolveDir: fileURLToPath(new URL('.', import.meta.url)),
        loader: 'tsx',
        contents: `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import ClientInvoicePreview from '../../components/billing/ClientInvoicePreview';
          import { TemplateRenderer } from ${JSON.stringify(billing + 'TemplateRenderer.tsx')};
          import PaperInvoice from ${JSON.stringify(billing + 'PaperInvoice.tsx')};
          import { mapDbInvoiceToWasmViewModel } from '@alga-psa/billing/lib/adapters/invoiceAdapters';
          window.mountPreview = async (mode, override) => {
            const root = createRoot(document.getElementById('preview'));
            if (mode === 'portal') {
              root.render(<ClientInvoicePreview invoiceId="inv-1" />);
            } else if (mode === 'override') {
              root.render(<TemplateRenderer template={null} invoiceData={null} renderOverride={override} />);
            } else {
              const { invoice, template } = await window.getClientInvoicePreview('inv-1');
              root.render(<TemplateRenderer template={template} useStoredTemplate invoiceData={mapDbInvoiceToWasmViewModel(invoice)}
                invoiceId="inv-1" paginated fallbackWrapper={children => <PaperInvoice>{children}</PaperInvoice>} />);
            }
          };
        `,
      },
      bundle: true,
      write: false,
      outdir: 'preview-harness',
      define: { 'process.env.NODE_ENV': '"production"' },
      plugins: [{
        name: 'standalone-preview-bridges',
        setup(builder) {
          const shims: Record<string, string> = {
            '@alga-psa/billing/components': `
              export { TemplateRenderer } from ${JSON.stringify(billing + 'TemplateRenderer.tsx')};
              export { default as PaperInvoice } from ${JSON.stringify(billing + 'PaperInvoice.tsx')};
            `,
            '@alga-psa/billing/actions/invoiceTemplates':
              'export const renderTemplateOnServer = (...args) => window.renderTemplateOnServer(...args);',
            '@alga-psa/client-portal/actions':
              'export const getClientInvoicePreview = (...args) => window.getClientInvoicePreview(...args);',
            '@alga-psa/ui/lib/i18n/client':
              'const t = (key, options) => options?.defaultValue ?? key; export const useTranslation = () => ({ t });',
          };
          builder.onResolve({ filter: /^@alga-psa\// }, ({ path }) =>
            path in shims ? { path, namespace: 'preview-bridge' } : undefined);
          builder.onLoad({ filter: /.*/, namespace: 'preview-bridge' }, ({ path }) => ({ contents: shims[path], resolveDir: billing }));
        },
      }],
    });
    script = bundle.outputFiles.find((output) => output.path.endsWith('.js'))!.text;
    styles = bundle.outputFiles.find((output) => output.path.endsWith('.css'))!.text;
    browser = await puppeteer.launch({ args: ['--no-sandbox'] });
    console.info('Standalone invoice preview browser:', await browser.version());
  });

  afterAll(async () => {
    await browser?.close();
    const { browserPoolService } = await import('@alga-psa/billing/services/browserPoolService');
    await browserPoolService.cleanup();
  });

  async function withPreview(
    mode: 'portal' | 'staff' | 'paginated' | 'override',
    verify: (page: Page) => Promise<void>,
    width = 350,
  ) {
    const { getClientInvoicePreview } = await import('./client-billing');
    const { renderTemplateOnServer } = await import('@alga-psa/billing/actions/invoiceTemplates');
    const page = await browser.newPage();
    const requests: string[] = [];
    const errors: string[] = [];
    try {
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        if (/^https?:/.test(request.url())) {
          requests.push(request.url());
          void request.abort();
        } else {
          void request.continue();
        }
      });
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.exposeFunction('getClientInvoicePreview', getClientInvoicePreview);
      await page.exposeFunction('renderTemplateOnServer', async (...args: Parameters<typeof renderTemplateOnServer>) => {
        mocks.staffRender = mode === 'staff';
        const result = await renderTemplateOnServer(...args).finally(() => { mocks.staffRender = false; });
        if (!('html' in result)) return result;
        return {
          ...result,
          html: result.html + browserMarker,
          css: result.css + fixtureCss,
          documentHtml: result.documentHtml?.replace('</body>', `<style>${fixtureCss}</style>${browserMarker}</body>`),
        };
      });
      await page.setContent(`<base href="https://preview-shell.invalid/"><style>
        * { box-sizing: border-box; }
        .w-full { width: 100%; } .block { display: block; } .border-0 { border: 0; }
        .overflow-auto { overflow: auto; }
        #portal-marker { color: rgb(10, 20, 30); }
      </style><div id="portal-marker">Portal</div><div id="preview" style="width:${width}px"></div><iframe id="positive"></iframe>`);
      await page.addStyleTag({ content: styles });
      await page.addScriptTag({ content: script });
      await page.evaluate((mode, override, marker) => {
        const host = window as unknown as { mountPreview: (mode: string, override: unknown) => Promise<void> };
        document.querySelector<HTMLIFrameElement>('#positive')!.srcdoc = marker;
        return host.mountPreview(mode, override);
      }, mode, { html: fixtureHtml, css: fixtureCss }, `<body>${browserMarker}</body>`);
      await page.waitForFunction(() => {
        const frame = document.querySelector<HTMLIFrameElement>('#preview iframe');
        return frame?.contentDocument?.readyState === 'complete' &&
          frame.contentDocument.getElementById('invoice-number') &&
          document.querySelector<HTMLIFrameElement>('#positive')?.contentDocument?.body.dataset.executed === 'yes';
      }, { timeout: 5_000 }).catch(async (error: Error) => {
        throw new Error(`${error.message}\n${await page.$eval('#preview', (element) => element.textContent)}\n${errors.join('\n')}`);
      });
      const protection = await page.$eval('#preview iframe', (element) => {
        const frame = element as HTMLIFrameElement;
        const doc = frame.contentDocument!;
        return {
          sandbox: frame.getAttribute('sandbox'),
          csp: doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
          markerPresent: doc.querySelector('script') !== null,
          executed: doc.body.dataset.executed ?? null,
          outside: getComputedStyle(document.getElementById('portal-marker')!).color,
          inside: getComputedStyle(doc.getElementById('invoice-number')!).color,
          leakedMarkup: document.getElementById('invoice-number') !== null,
        };
      });
      expect(protection).toMatchObject({
        sandbox: 'allow-same-origin', csp: expect.stringContaining("script-src 'none'"),
        markerPresent: true, executed: null, outside: 'rgb(10, 20, 30)', inside: 'rgb(1, 2, 3)', leakedMarkup: false,
      });
      expect(protection.csp).toContain('img-src data:');
      await verify(page);
      expect(requests).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }

  it.each([
    ['SVG logo', true, false, undefined, ['logo', 'image']],
    ['SVG template image', false, true, undefined, ['logo', 'image']],
    ['both stored SVGs', true, true, undefined, ['logo', 'image']],
    ['both raster images', false, false, undefined, ['logo', 'image']],
    ['missing logo', true, true, 'missing', ['image']],
    ['document access denied', true, true, 'denied', ['logo']],
    ['cross-tenant image', true, true, 'cross-tenant', ['logo']],
    ['invalid SVG', true, true, 'invalid', ['logo']],
    ['oversized image', true, true, 'oversized', ['logo']],
    ['asset budget exhausted', true, true, 'budget', ['logo']],
    ['missing storage object', true, true, 'storage', ['logo']],
  ] as const)('loads visible branding through the portal and render actions with %s', async (_scenario, svgLogo, svgImage, fault, expected) => {
    if (svgLogo) seedSvg(LOGO_ID, svg('red'));
    if (svgImage) seedSvg(IMAGE_ID, svg('blue'));
    if (fault === 'missing') mocks.files.delete(LOGO_ID);
    if (fault === 'denied') mocks.authorize.mockResolvedValue(null);
    if (fault === 'cross-tenant') mocks.files.get(IMAGE_ID)!.tenant = 'other-tenant';
    if (fault === 'invalid') seedSvg(IMAGE_ID, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'));
    if (fault === 'oversized') mocks.files.get(IMAGE_ID)!.file_size = 50 * 1024 * 1024;
    if (fault === 'budget') mocks.limits = { maxAssets: 1 };
    if (fault === 'storage') mocks.read.mockImplementation(async (id: string) => {
      if (id === IMAGE_ID) throw new Error('object gone');
      return Readable.from([mocks.files.get(id)?.bytes]);
    });

    await withPreview('portal', async (page) => {
      await page.waitForFunction(() => {
        const frame = document.querySelector<HTMLIFrameElement>('#preview iframe')!;
        return [...frame.contentDocument!.images].every((image) => image.complete && image.naturalWidth > 0);
      }, { timeout: 3_000 });
      const rendered = await page.$eval('#preview iframe', (element) => {
        const doc = (element as HTMLIFrameElement).contentDocument!;
        return [...doc.images].map((image) => {
          const canvas = doc.createElement('canvas');
          canvas.width = canvas.height = 1;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0, 1, 1);
          const rect = image.getBoundingClientRect();
          return {
            id: image.id,
            width: image.naturalWidth,
            visible: rect.width > 0 && rect.height > 0 && rect.bottom <= doc.documentElement.clientHeight,
            pixel: [...ctx.getImageData(0, 0, 1, 1).data],
            embedded: image.src.startsWith('data:image/'),
          };
        });
      });
      expect(rendered).toEqual(expected.map((id) => {
        const isSvg = id === 'logo' ? svgLogo : svgImage;
        const pixel = isSvg
          ? id === 'logo' ? [255, 0, 0, 255] : [0, 0, 255, 255]
          : expect.any(Array);
        return { id, width: isSvg ? 40 : 1, visible: true, embedded: true, pixel };
      }));
      expect(rendered.every(({ pixel }) => pixel[3] === 255)).toBe(true);
    });
    if (['denied', 'cross-tenant', 'oversized', 'budget'].includes(fault ?? '')) {
      expect(mocks.read.mock.calls.map(([id]) => id)).toEqual([LOGO_ID]);
    }
  });

  it('renders a stored invoice total and adjacent styling when a legacy width is invalid', async () => {
    const template = templateWith('tpl-legacy');
    if (template.templateAst.layout.type !== 'document') throw new Error('Expected a document');
    template.templateAst.bindings = { values: { total: { id: 'total', kind: 'value', path: 'total' } } };
    template.templateAst.layout.children.push({
      id: 'invoice-total', type: 'field', format: 'currency',
      binding: { bindingId: 'total' },
      style: { inline: { width: 'legacy-width', fontWeight: '700' } },
    });
    mocks.getInvoiceTemplates.mockResolvedValue([template]);
    mocks.getInvoiceForRendering.mockResolvedValue({ ...invoiceFixture, total: 12345, currency_code: 'USD' });

    await withPreview('portal', async (page) => {
      const total = await page.$eval('#preview iframe', (element) => {
        const doc = (element as HTMLIFrameElement).contentDocument!;
        const total = doc.getElementById('invoice-total')!;
        return {
          text: total.textContent,
          width: total.style.width,
          fontWeight: getComputedStyle(total).fontWeight,
          cssContainsInvalidWidth: doc.documentElement.outerHTML.includes('legacy-width'),
        };
      });
      expect(total).toEqual({ text: '$123.45', width: '', fontWeight: '700', cssContainsInvalidWidth: false });
    });
  }, 30_000);

  it.each([
    ['portal', 'class'],
    ['staff', 'class'],
    ['portal', 'image'],
    ['staff', 'image'],
  ] as const)('renders a stored %s preview with an unsupported %s', async (mode, fault) => {
    const template = templateWith('tpl-legacy');
    if (template.templateAst.layout.type !== 'document') throw new Error('Expected a document');
    template.templateAst.bindings = { values: { total: { id: 'total', kind: 'value', path: 'total' } } };
    template.templateAst.styles = {
      classes: { total: { fontWeight: '700' }, ...(fault === 'class' ? { 'bad.class': { color: 'magenta' } } : {}) },
    };
    template.templateAst.layout.children.push({
      id: 'invoice-total', type: 'field', format: 'currency',
      binding: { bindingId: 'total' },
      style: { tokenIds: fault === 'class' ? ['total', 'bad.class'] : ['total'] },
    });
    if (fault === 'image') {
      template.templateAst.layout.children.push({
        id: 'legacy-image', type: 'image',
        src: { type: 'literal', value: 'https://preview-canary.invalid/not an image.png' },
      });
    }
    mocks.getInvoiceTemplates.mockResolvedValue([templateWith('unselected'), template]);
    mocks.getResolvedInvoiceTemplateId.mockResolvedValue(template.template_id);
    mocks.getInvoiceForRendering.mockResolvedValue({ ...invoiceFixture, total: 12345, currency_code: 'USD' });

    await withPreview(mode, async (page) => {
      const rendered = await page.$eval('#preview iframe', (element) => {
        const doc = (element as HTMLIFrameElement).contentDocument!;
        const total = doc.getElementById('invoice-total')!;
        return {
          invoice: doc.getElementById('invoice-number')?.textContent,
          total: total.textContent,
          fontWeight: getComputedStyle(total).fontWeight,
          invalidClass: total.classList.contains('ast-bad.class'),
          invalidRule: [...doc.querySelectorAll('style')].some((style) => style.textContent?.includes('magenta')),
          images: [...doc.querySelectorAll<HTMLImageElement>('img[id]')].map((image) => image.id).sort(),
        };
      });
      expect(rendered).toEqual({
        invoice: 'INV-1', total: '$123.45', fontWeight: '700', invalidClass: false, invalidRule: false, images: ['image', 'logo'],
      });
    });
    expect(mocks.getStoredTemplates).toHaveBeenCalled();
    expect(mocks.authorize).toHaveBeenCalledWith(
      expect.anything(), currentUser.tenant, mode === 'staff' ? staffUser : currentUser, IMAGE_ID,
    );
    expect(mocks.read.mock.calls.map(([id]) => id)).toEqual([LOGO_ID, IMAGE_ID]);
    expect(mocks.fetchPublicImage).not.toHaveBeenCalled();
  }, 30_000);

  it.each([
    ['portal', 'https://psa.example.test', '', 'allowed'],
    ['portal', 'https://psa.example.test', '//psa.example.test', 'allowed'],
    ['portal', 'https://psa.example.test', 'https://psa.example.test', 'allowed'],
    ['portal', 'https://psa.example.test', '//psa.example.test', 'denied'],
    ['portal', 'https://psa.example.test', '//unrelated.example.test', 'omitted'],
    ['portal', 'http://psa.example.test:80', 'https://psa.example.test:443', 'allowed'],
    ['staff', 'https://psa.example.test:443', 'http://psa.example.test:80', 'allowed'],
    ['portal', 'http://psa.example.test:8443', 'https://psa.example.test:8443', 'allowed'],
    ['staff', 'https://psa.example.test', 'http://psa.example.test', 'denied'],
    ['portal', 'http://psa.example.test:8443', 'https://psa.example.test:3000', 'public'],
    ['portal', 'https://psa.example.test', 'http://psa.example.test:443', 'public'],
    ['portal', 'http://psa.example.test', 'https://unrelated.example.test', 'public'],
    ['portal', 'http://psa.example.test', 'https://fixture:fixture@psa.example.test', 'public'],
    ['portal', 'http://psa.example.test', 'ftp://psa.example.test', 'omitted'],
  ] as const)('renders %s branding with app %s, reference %s and outcome %s', async (mode, app, origin, outcome) => {
    vi.stubEnv('NEXTAUTH_URL', app);
    vi.stubEnv('APP_URL', undefined);
    vi.stubEnv('APPLICATION_URL', undefined);
    try {
      const reference = `${origin}/api/documents/view/${IMAGE_ID}?v=1`;
      const template = templateWith('tpl-brand');
      if (template.templateAst.layout.type !== 'document') throw new Error('Expected a document');
      const image = template.templateAst.layout.children[1];
      if (image.type !== 'image') throw new Error('Expected an image');
      image.src = { type: 'literal', value: reference };
      mocks.getInvoiceTemplates.mockResolvedValue([template]);
      mocks.authorize.mockResolvedValue(outcome === 'denied' ? null : { document_id: 'image-document' });
      seedSvg(IMAGE_ID, svg('blue'));

      const visible = outcome === 'allowed';
      await withPreview(mode, async (page) => {
        const pixel = await page.$eval('#preview iframe', async (element) => {
          const doc = (element as HTMLIFrameElement).contentDocument!;
          const image = doc.querySelector<HTMLImageElement>('#image');
          if (!image) return null;
          await image.decode();
          const canvas = doc.createElement('canvas');
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(image, 0, 0);
          return [...ctx.getImageData(1, 1, 1, 1).data];
        });
        expect(pixel).toEqual(visible ? [0, 0, 255, 255] : null);
      });
      expect(mocks.read.mock.calls.map(([id]) => id)).toEqual(visible ? [LOGO_ID, IMAGE_ID] : [LOGO_ID]);
      if (visible || outcome === 'denied') {
        expect(mocks.authorize).toHaveBeenCalledExactlyOnceWith(
          expect.anything(), currentUser.tenant, mode === 'staff' ? staffUser : currentUser, IMAGE_ID,
        );
      } else {
        expect(mocks.authorize).not.toHaveBeenCalled();
      }
      if (outcome === 'public') {
        expect(mocks.fetchPublicImage).toHaveBeenCalledExactlyOnceWith(reference, expect.anything());
      } else {
        expect(mocks.fetchPublicImage).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it.each(['portal', 'paginated', 'fallback', 'override'] as const)('measures the %s preview in a narrow, scrollable pane', async (mode) => {
    const template = templateWith('tpl-long');
    if (template.templateAst.layout.type !== 'document') throw new Error('Expected a document');
    template.templateAst.layout.children.push(
      { id: 'next-page', type: 'divider', style: { inline: { breakAfter: 'page' } } },
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `row-${i}`, type: 'text' as const, content: { type: 'literal' as const, value: `Row ${i}` },
      })),
    );
    mocks.getInvoiceTemplates.mockResolvedValue([template]);
    mocks.paginationUnavailable = mode === 'fallback';

    await withPreview(mode === 'fallback' ? 'paginated' : mode, async (page) => {
      await page.waitForFunction((mode) => {
        const frame = document.querySelector<HTMLIFrameElement>('#preview iframe')!;
        const doc = frame.contentDocument!;
        const measured = doc.body.getBoundingClientRect().height;
        return Math.abs(frame.clientHeight - measured) <= 19 &&
          (mode === 'override' || frame.clientHeight > 640);
      }, { timeout: 5_000 }, mode);
      const layout = await page.$eval('#preview iframe', (element, mode) => {
        const frame = element as HTMLIFrameElement;
        const pane = document.querySelector<HTMLElement>('#preview > div')!;
        const doc = frame.contentDocument!;
        const lastRow = doc.getElementById('row-99');
        if (mode === 'portal') pane.scrollTop = pane.scrollHeight;
        return {
          pages: doc.querySelectorAll('[data-preview-page]').length,
          hasPaperShell: !!frame.closest('[data-automation-id="paper-invoice-sheet"]'),
          lastRowInside: !!lastRow && lastRow.getBoundingClientRect().bottom <= frame.clientHeight,
          scrolls: pane.scrollTop > 0,
          horizontalOverflow: pane.scrollWidth > pane.clientWidth + 1,
          bottomVisible: !!lastRow &&
            frame.getBoundingClientRect().top + lastRow.getBoundingClientRect().bottom *
            (frame.getBoundingClientRect().height / frame.clientHeight) <= pane.getBoundingClientRect().bottom + 1,
        };
      }, mode);
      if (mode === 'paginated') expect(layout.pages).toBeGreaterThan(1);
      else expect(layout.pages).toBe(0);
      if (mode !== 'override') expect(layout.lastRowInside).toBe(true);
      expect(layout.hasPaperShell).toBe(mode === 'fallback' || mode === 'portal');
      if (mode === 'portal') expect(layout).toMatchObject({ scrolls: true, horizontalOverflow: false, bottomVisible: true });
    });
  }, 30_000);
});
