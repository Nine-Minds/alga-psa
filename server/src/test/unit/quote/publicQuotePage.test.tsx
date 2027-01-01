import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  resolve: vi.fn(),
  record: vi.fn(async () => true),
  load: vi.fn(),
  branding: vi.fn(),
  generatePDF: vi.fn(async () => Buffer.from('%PDF-1.4')),
  recipientLocale: vi.fn(async () => 'en'),
}));

vi.mock('next/headers.js', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '1.2.3.4' }) }));
vi.mock('@alga-psa/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@alga-psa/billing/services', () => ({
  fingerprintPublicQuoteView: () => 'fp',
  getCurrentQuoteAgreement: () => ({ version: 'v', text: 't', hash: 'h' }),
  QuoteAccessLinks: { resolve: (...a: unknown[]) => m.resolve(...a) },
  loadPublicQuoteContent: (...a: unknown[]) => m.load(...a),
  loadPublicQuoteImages: async () => ({ 'item-0': 'data:image/jpeg;base64,AA' }),
  recordQuoteViewedViaEmailLink: (...a: unknown[]) => m.record(...a),
  resolveQuoteRecipientLocale: (...a: unknown[]) => m.recipientLocale(...a),
  createPDFGenerationService: () => ({ generatePDF: m.generatePDF }),
}));
vi.mock('@alga-psa/client-portal/components', () => ({ PublicQuoteReview: () => null }));
// Use the real generator so branding assertions exercise the actual CSS output.
vi.mock('@alga-psa/tenancy', async () => {
  const actual = await vi.importActual<any>('@alga-psa/tenancy/lib/generateBrandingStyles');
  return { generateBrandingStyles: actual.generateBrandingStyles };
});
vi.mock('@alga-psa/tenancy/actions/tenant-actions/getTenantBrandingByDomain', () => ({
  getTenantBrandingByTenantId: (...a: unknown[]) => m.branding(...a),
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  resolveRequestLocale: async () => 'en',
  getServerTranslation: async () => ({ t: (_k: string, o?: any) => o?.defaultValue ?? _k }),
}));
vi.mock('../../../lib/quote/publicQuoteOutcome', async (orig) => ({
  ...(await orig<any>()),
  loadPublicQuoteResources: async () => ({}),
}));

import PublicQuotePage from '../../../app/quote/[token]/page';
import { GET as pdfGET } from '../../../app/api/quote/[token]/pdf/route';

const TOKEN = 'B'.repeat(43);
const okResult = {
  status: 'ok',
  tenant: 't1',
  quote: { quote_id: 'q1', quote_number: 'Q-1', status: 'sent', created_by: 'u1' },
  link: { link_id: 'l1', created_by: 'u1' },
  recipient: { contactId: 'c1', email: 'a@example.com' },
  readOnly: false,
};
const content = {
  view: { quote: { quote_id: 'q1', status: 'sent' }, items: [], locations: [] },
  imageFiles: new Map([['item-0', 'stored-file-id']]),
};

beforeEach(() => {
  vi.clearAllMocks();
  m.load.mockResolvedValue(content);
  m.recipientLocale.mockResolvedValue('en');
  m.branding.mockResolvedValue({ clientName: 'Acme MSP', logoUrl: null });
});

const childElements = (el: React.ReactElement<any>) =>
  React.Children.toArray(el.props.children) as React.ReactElement<any>[];

const findReview = (el: React.ReactElement<any>) =>
  childElements(el).find((child) => child && child.props && 'locale' in child.props);

describe('public quote page reader', () => {
  const render = async () =>
    (await PublicQuotePage({ params: Promise.resolve({ token: TOKEN }) })) as React.ReactElement<any>;

  it("renders in the recipient's language, resolving the token once", async () => {
    m.resolve.mockResolvedValue(okResult);
    m.recipientLocale.mockResolvedValue('de');
    const el = await render();
    expect(findReview(el)!.props.locale).toBe('de');
    expect(m.recipientLocale).toHaveBeenCalledWith({}, 't1', okResult.recipient);
    expect(m.resolve).toHaveBeenCalledTimes(1);
  });

  it('embeds the pictures with the one link lookup, and never passes a file id on', async () => {
    m.resolve.mockResolvedValue(okResult);
    const el = await render();
    expect(findReview(el)!.props.images).toEqual({ 'item-0': 'data:image/jpeg;base64,AA' });
    expect(JSON.stringify(el)).not.toContain('stored-file-id');
    expect(m.resolve).toHaveBeenCalledTimes(1);
  });

  it('falls back to English for an unsupported recipient locale', async () => {
    m.resolve.mockResolvedValue(okResult);
    m.recipientLocale.mockResolvedValue('kl');
    const el = await render();
    expect(findReview(el)!.props.locale).toBe('en');
  });

  it('never resolves a reader for a failed token', async () => {
    m.resolve.mockResolvedValue({ status: 'expired' });
    await render();
    expect(m.recipientLocale).not.toHaveBeenCalled();
  });
});

describe('public quote page telemetry', () => {
  it('records one view on ok and resolves exactly once', async () => {
    m.resolve.mockResolvedValue(okResult);
    await PublicQuotePage({ params: Promise.resolve({ token: TOKEN }) });
    expect(m.resolve).toHaveBeenCalledTimes(1);
    expect(m.record).toHaveBeenCalledTimes(1);
    expect(m.record).toHaveBeenCalledWith({}, 't1', { quoteId: 'q1', linkId: 'l1', recipientEmail: 'a@example.com' });
    expect(JSON.stringify(m.record.mock.calls)).not.toContain(TOKEN);
  });

  it.each(['not_found', 'expired', 'revoked', 'superseded', 'decided', 'rate_limited'])(
    'writes nothing and loads nothing on %s',
    async (status) => {
      m.resolve.mockResolvedValue({ status });
      await PublicQuotePage({ params: Promise.resolve({ token: TOKEN }) });
      expect(m.record).not.toHaveBeenCalled();
      expect(m.load).not.toHaveBeenCalled();
    },
  );

  it('does not fail the page if recording throws', async () => {
    m.resolve.mockResolvedValue(okResult);
    m.record.mockRejectedValueOnce(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(PublicQuotePage({ params: Promise.resolve({ token: TOKEN }) })).resolves.toBeTruthy();
    expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
    spy.mockRestore();
  });
});

describe('public quote page branding', () => {
  const render = async () =>
    (await PublicQuotePage({ params: Promise.resolve({ token: TOKEN }) })) as React.ReactElement<any>;

  const colors = {
    clientName: 'Acme',
    logoUrl: null,
    primaryColor: '#00AA00',
    secondaryColor: '#0000AA',
  };

  it('T001 emits the tenant primary and secondary CSS variables when colors are set', async () => {
    m.resolve.mockResolvedValue(okResult);
    m.branding.mockResolvedValue(colors);

    const el = await render();
    const html = renderToStaticMarkup(el);

    expect(html).toContain('id="server-tenant-branding-styles"');
    expect(html).toContain('--color-primary-500: 0 170 0');
    expect(html).toContain('--color-secondary-500: 0 0 170');
    expect(findReview(el)!.props.images).toEqual({ 'item-0': 'data:image/jpeg;base64,AA' });
  });

  it('T002 emits no branding style when the tenant has no colors', async () => {
    m.resolve.mockResolvedValue(okResult);
    m.branding.mockResolvedValue({ clientName: 'Acme', logoUrl: null });

    const html = renderToStaticMarkup(await render());

    expect(html).not.toContain('server-tenant-branding-styles');
    expect(html).not.toContain('--color-primary');
  });

  it('T002 emits no branding style when the portal follows the organization theme', async () => {
    m.resolve.mockResolvedValue(okResult);
    m.branding.mockResolvedValue({ primaryColor: '#00AA00', portalFollowsTheme: true });

    const html = renderToStaticMarkup(await render());

    expect(html).not.toContain('server-tenant-branding-styles');
    expect(html).not.toContain('--color-primary');
  });

  it('T004 keeps the branding style on the decided (read-only) view', async () => {
    m.resolve.mockResolvedValue({
      ...okResult,
      readOnly: true,
      quote: { ...okResult.quote, status: 'accepted' },
    });
    m.load.mockResolvedValue({
      view: { quote: { quote_id: 'q1', status: 'accepted' }, items: [], locations: [] },
      imageFiles: new Map(),
    });
    m.branding.mockResolvedValue(colors);

    const html = renderToStaticMarkup(await render());

    expect(html).toContain('id="server-tenant-branding-styles"');
    expect(html).toContain('--color-primary-500: 0 170 0');
  });

  it('T004 brands the resolved-tenant unknown outcome page', async () => {
    m.resolve.mockResolvedValue(okResult);
    m.load.mockResolvedValue(null);
    m.branding.mockResolvedValue(colors);

    const el = await render();
    const children = childElements(el);
    const style = children.find((child) => child.props?.id === 'server-tenant-branding-styles');

    expect(style).toBeTruthy();
    expect(style!.props.dangerouslySetInnerHTML.__html).toContain('--color-primary-500: 0 170 0');
    expect(children.some((child) => child.props?.outcome === 'unknown')).toBe(true);
  });
});

describe('public quote PDF route', () => {
  const call = () =>
    pdfGET(new Request(`http://x/api/quote/${TOKEN}/pdf`) as any, { params: Promise.resolve({ token: TOKEN }) });

  it('serves a PDF on ok, with hardening headers and no activity entry', async () => {
    m.resolve.mockResolvedValue(okResult);
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/pdf');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(m.record).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', 404],
    ['revoked', 404],
    ['expired', 410],
    ['rate_limited', 429],
  ])('%s -> %i with an empty body', async (status, code) => {
    m.resolve.mockResolvedValue({ status });
    const res = await call();
    expect(res.status).toBe(code);
    expect(await res.text()).toBe('');
    expect(m.generatePDF).not.toHaveBeenCalled();
  });
});
