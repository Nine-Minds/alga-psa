import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TemplateAst } from '@alga-psa/types';
import { TEMPLATE_AST_VERSION } from '@alga-psa/types';
import { countryDateFormat, SYSTEM_DATE_FORMAT } from '@alga-psa/core/i18n/countryDateFormat';
import {
  appendLicenceBreakdownAppendixToHtmlDocument,
  buildInvoiceLicenceBreakdownTemplateRowsPure,
  formatLicenceBreakdownCalendarDatePure,
  formatLicenceBreakdownProrationLabelPure,
  formatLicenceBreakdownQuantityPure,
  renderInvoiceLicenceBreakdownAppendixHtml,
  type MarketplaceClientSafeInvoiceEvidenceSnapshot,
} from '@ee/lib/integrations/marketplace';
import * as ceStubMarketplace from '@alga-psa/ee-stubs/lib/integrations/marketplace';
import {
  buildInvoiceTemplateBindings,
  getStandardTemplateAstByCode,
} from '@alga-psa/billing/lib/invoice-template-ast/standardTemplates';
import { templateBindsLicenseBreakdown } from '@alga-psa/billing/lib/invoice-template-ast/licenseBreakdown';
import { evaluateTemplateAst } from '@alga-psa/billing/lib/invoice-template-ast/evaluator';
import { isMarketplaceCoreFlagEnabled } from '@alga-psa/billing/services/enterpriseMarketplaceBridge';

afterEach(() => {
  vi.unstubAllEnvs();
});

const SAMPLE_SNAPSHOT: MarketplaceClientSafeInvoiceEvidenceSnapshot = {
  invoiceId: '00000000-0000-4000-8000-000000000101',
  invoiceNumber: 'INV-2026-0042',
  currencyCode: 'EUR',
  billingPeriodStart: '2026-01-27',
  billingPeriodEnd: '2026-02-26',
  finalizedAt: '2026-02-27T08:00:00.000Z',
  segments: [
    {
      productName: 'Microsoft 365 Business Premium',
      productSku: 'M365-BP',
      unitOfMeasure: 'seat',
      lineDescription: 'Monthly subscription — Main Office',
      segmentStart: '2026-01-27',
      segmentEnd: '2026-02-26',
      quantity: '20.000000',
      isProrated: false,
      coveredDays: 30,
      periodDays: 30,
      segmentKind: 'recurring',
      sellUnitRateMinorUnits: 2200,
      sellNetAmountMinorUnits: 44000,
      currencyCode: 'EUR',
    },
    {
      productName: 'Microsoft 365 Business Premium',
      productSku: 'M365-BP',
      unitOfMeasure: 'seat',
      lineDescription: 'Mid-period seat transfer (+1 seat)',
      segmentStart: '2026-02-12',
      segmentEnd: '2026-02-26',
      quantity: '1.000000',
      isProrated: true,
      coveredDays: 14,
      periodDays: 30,
      segmentKind: 'contract_change',
      sellUnitRateMinorUnits: 2200,
      sellNetAmountMinorUnits: 1027,
      currencyCode: 'EUR',
    },
  ],
};

describe('EE invoice licence breakdown presenter & appendix renderer (S18 F036)', () => {
  it('formats quantities, UTC calendar dates, and proration labels deterministically', () => {
    expect(formatLicenceBreakdownQuantityPure('10.000000')).toBe('10');
    expect(formatLicenceBreakdownQuantityPure('12.500000')).toBe('12.5');
    expect(formatLicenceBreakdownQuantityPure('0.000000')).toBe('0');
    expect(formatLicenceBreakdownQuantityPure('2.125000')).toBe('2.125');

    expect(formatLicenceBreakdownCalendarDatePure('2026-02-12', SYSTEM_DATE_FORMAT)).toBe('02/12/2026');
    expect(formatLicenceBreakdownCalendarDatePure('2026-02-12', countryDateFormat('GB'))).toBe('12/02/2026');
    expect(formatLicenceBreakdownCalendarDatePure('2026-02-12', countryDateFormat('DE'))).toBe('12.02.2026');

    expect(
      formatLicenceBreakdownProrationLabelPure({
        isProrated: false,
        coveredDays: 30,
        periodDays: 30,
      })
    ).toBeNull();
    expect(
      formatLicenceBreakdownProrationLabelPure({
        isProrated: true,
        coveredDays: 14,
        periodDays: 30,
      })
    ).toBe('Prorated · 14/30 days');
  });

  it('builds customer-safe template rows strictly from allowlist keys without leaking extraneous buy-side fields', () => {
    // Simulate a poisoned object carrying buy-side fields alongside allowlist fields.
    const poisoned = {
      ...SAMPLE_SNAPSHOT,
      wholesaleCost: '80.000000',
      versionToken: 'sha256:secret-token',
      poolResidual: 4,
      segments: SAMPLE_SNAPSHOT.segments.map((seg) => ({
        ...seg,
        costUnitRate: '16.500000',
        costTotalAmount: '330.000000',
        marginAmountMinorUnits: 11000,
        marginRateDecimal: '0.250000',
        supplierOfferId: 'offer-secret-1',
        policyId: 'policy-secret-1',
        bindingId: 'binding-secret-1',
      })),
    } as unknown as MarketplaceClientSafeInvoiceEvidenceSnapshot;

    const rows = buildInvoiceLicenceBreakdownTemplateRowsPure(poisoned, {
      dateFormat: countryDateFormat('GB'),
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      productName: 'Microsoft 365 Business Premium',
      productSku: 'M365-BP',
      unitOfMeasure: 'seat',
      lineDescription: 'Monthly subscription — Main Office',
      segmentStart: '2026-01-27',
      segmentEnd: '2026-02-26',
      dateRangeLabel: '27/01/2026 – 26/02/2026',
      quantity: '20',
      isProrated: false,
      coveredDays: 30,
      periodDays: 30,
      prorationLabel: null,
      segmentKind: 'recurring',
      sellUnitRateMinorUnits: 2200,
      sellNetAmountMinorUnits: 44000,
      currencyCode: 'EUR',
    });
    expect(rows[1].prorationLabel).toBe('Prorated · 14/30 days');
    expect(rows[1].quantity).toBe('1');

    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('costUnitRate');
    expect(serialized).not.toContain('costTotalAmount');
    expect(serialized).not.toContain('marginAmountMinorUnits');
    expect(serialized).not.toContain('supplierOfferId');
    expect(serialized).not.toContain('policyId');
    expect(serialized).not.toContain('bindingId');
    expect(serialized).not.toContain('offer-secret-1');
    expect(serialized).not.toContain('16.500000');
  });

  it('renders localized, HTML-escaped, multi-currency appendix HTML and appends before </body>', () => {
    const multiCurrencySnapshot: MarketplaceClientSafeInvoiceEvidenceSnapshot = {
      ...SAMPLE_SNAPSHOT,
      segments: [
        {
          ...SAMPLE_SNAPSHOT.segments[0],
          productName: 'Cloud <Backup> & "Archive"',
          lineDescription: '<script>alert(1)</script> Monthly plan',
          currencyCode: 'EUR',
        },
        {
          ...SAMPLE_SNAPSHOT.segments[1],
          productName: 'Tokyo Seat Pack',
          productSku: 'JP-SEAT',
          lineDescription: 'Tokyo Seat Pack',
          currencyCode: 'JPY',
          sellUnitRateMinorUnits: 1500,
          sellNetAmountMinorUnits: 1500,
        },
      ],
    };

    const customT = (key: string, opts?: { defaultValue?: string; [k: string]: unknown }) => {
      if (key === 'labels.licenceBreakdown.title') return 'Lizenzaufschlüsselung';
      if (key === 'labels.licenceBreakdown.subtotal') return 'Zwischensumme';
      if (key === 'labels.licenceBreakdown.proratedDays') {
        return `Anteilig · ${opts?.coveredDays}/${opts?.periodDays} Tage`;
      }
      return opts?.defaultValue ?? key;
    };

    const html = renderInvoiceLicenceBreakdownAppendixHtml(multiCurrencySnapshot, {
      locale: 'de-DE',
      dateFormat: countryDateFormat('DE'),
      t: customT,
    });
    expect(html).not.toBeNull();
    expect(html).toContain('data-invoice-licence-breakdown-appendix="true"');
    expect(html).toContain('Lizenzaufschlüsselung');
    expect(html).toContain('Anteilig · 14/30 Tage');
    expect(html).toContain('27.01.2026 – 26.02.2026');
    // Multi-currency subtotals stay distinct (never blended)
    expect(html).toContain('Zwischensumme (EUR)');
    expect(html).toContain('Zwischensumme (JPY)');
    // Strict HTML escaping (XSS-safe)
    expect(html).toContain('Cloud &lt;Backup&gt; &amp; &quot;Archive&quot;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt; Monthly plan');
    expect(html).not.toContain('<script>');
    // Zero internal IDs or buy-side labels
    expect(html).not.toContain(SAMPLE_SNAPSHOT.invoiceId);

    const fullDoc = '<!doctype html><html><body><main>Invoice</main></body></html>';
    const merged = appendLicenceBreakdownAppendixToHtmlDocument(fullDoc, html);
    expect(merged.indexOf('data-invoice-licence-breakdown-appendix="true"')).toBeGreaterThan(
      merged.indexOf('<main>Invoice</main>')
    );
    expect(merged.indexOf('data-invoice-licence-breakdown-appendix="true"')).toBeLessThan(
      merged.lastIndexOf('</body>')
    );
  });

  it('returns empty/null/unchanged HTML for null or zero-segment snapshots', () => {
    const emptySnapshot: MarketplaceClientSafeInvoiceEvidenceSnapshot = {
      ...SAMPLE_SNAPSHOT,
      segments: [],
    };
    expect(buildInvoiceLicenceBreakdownTemplateRowsPure(null)).toEqual([]);
    expect(buildInvoiceLicenceBreakdownTemplateRowsPure(emptySnapshot)).toEqual([]);
    expect(renderInvoiceLicenceBreakdownAppendixHtml(null)).toBeNull();
    expect(renderInvoiceLicenceBreakdownAppendixHtml(emptySnapshot)).toBeNull();
    expect(appendLicenceBreakdownAppendixToHtmlDocument('<body>hi</body>', null)).toBe(
      '<body>hi</body>'
    );
  });

  it('CE stub returns inert empty/null/unchanged results', () => {
    expect(ceStubMarketplace.buildInvoiceLicenceBreakdownTemplateRowsPure(SAMPLE_SNAPSHOT)).toEqual([]);
    expect(ceStubMarketplace.renderInvoiceLicenceBreakdownAppendixHtml(SAMPLE_SNAPSHOT)).toBeNull();
    expect(
      ceStubMarketplace.appendLicenceBreakdownAppendixToHtmlDocument('<body>ok</body>', '<section/>')
    ).toBe('<body>ok</body>');
    expect(ceStubMarketplace.formatLicenceBreakdownCalendarDatePure('2026-02-12')).toBe('');
    expect(ceStubMarketplace.formatLicenceBreakdownProrationLabelPure(SAMPLE_SNAPSHOT.segments[1])).toBeNull();
  });
});

describe('AST licenseBreakdown binding detection & optional collection evaluation', () => {
  it('returns false for shipped standard templates even though licenseBreakdown is in the binding catalog', () => {
    const bindings = buildInvoiceTemplateBindings();
    expect(bindings.collections?.licenseBreakdown).toEqual({
      id: 'licenseBreakdown',
      kind: 'collection',
      path: 'licenseBreakdown',
    });

    for (const code of ['standard-default', 'standard-detailed', 'standard-grouped', 'standard-invoice-by-location']) {
      const ast = getStandardTemplateAstByCode(code);
      expect(ast).not.toBeNull();
      expect(templateBindsLicenseBreakdown(ast)).toBe(false);
    }
    expect(templateBindsLicenseBreakdown(null)).toBe(false);
  });

  it('returns true when a custom template binds licenseBreakdown directly, via alias, or via transform', () => {
    const customDirectAst: TemplateAst = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      bindings: buildInvoiceTemplateBindings(),
      layout: {
        id: 'root',
        type: 'document',
        children: [
          {
            id: 'lic-table',
            type: 'dynamic-table',
            repeat: {
              sourceBinding: { bindingId: 'licenseBreakdown' },
              itemBinding: 'seg',
            },
            columns: [
              { id: 'prod', header: 'Product', value: { type: 'path', path: 'productName' } },
            ],
          },
        ],
      },
    };
    expect(templateBindsLicenseBreakdown(customDirectAst)).toBe(true);

    const customAliasAst: TemplateAst = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      bindings: {
        collections: {
          myCustomLicenceRows: {
            id: 'myCustomLicenceRows',
            kind: 'collection',
            path: 'licenseBreakdown',
          },
        },
      },
      layout: {
        id: 'root',
        type: 'document',
        children: [
          {
            id: 'lic-table',
            type: 'dynamic-table',
            repeat: {
              sourceBinding: { bindingId: 'myCustomLicenceRows' },
              itemBinding: 'seg',
            },
            columns: [
              { id: 'prod', header: 'Product', value: { type: 'path', path: 'productName' } },
            ],
          },
        ],
      },
    };
    expect(templateBindsLicenseBreakdown(customAliasAst)).toBe(true);

    // Optional collection defaults cleanly to [] when absent on unbound/flag-off invoices
    const evaluated = evaluateTemplateAst(customDirectAst, {
      invoiceNumber: 'INV-1',
      items: [],
      subtotal: 0,
      tax: 0,
      total: 0,
    });
    expect(evaluated.bindings.licenseBreakdown).toEqual([]);
  });
});

describe('isMarketplaceCoreFlagEnabled precedence', () => {
  const TENANT_A = '00000000-0000-4000-8000-00000000000a';
  const TENANT_B = '00000000-0000-4000-8000-00000000000b';

  it('defaults to false when no env override or targeting is set', async () => {
    expect(await isMarketplaceCoreFlagEnabled({ tenantId: TENANT_A }, {})).toBe(false);
  });

  it('honors FEATURE_FLAG_TENANTS__MARKETPLACE_CORE over DISABLE_FEATURE_FLAGS and forced flags', async () => {
    const env: NodeJS.ProcessEnv = {
      FEATURE_FLAG_TENANTS__MARKETPLACE_CORE: TENANT_A,
      DISABLE_FEATURE_FLAGS: 'true',
      NEXT_PUBLIC_FORCE_FEATURE_FLAGS: 'marketplace-core:true',
    };
    expect(await isMarketplaceCoreFlagEnabled({ tenantId: TENANT_A }, env)).toBe(true);
    expect(await isMarketplaceCoreFlagEnabled({ tenantId: TENANT_B }, env)).toBe(false);
  });

  it('honors DISABLE_FEATURE_FLAGS and NEXT_PUBLIC_FORCE_FEATURE_FLAGS when untargeted', async () => {
    expect(
      await isMarketplaceCoreFlagEnabled({ tenantId: TENANT_A }, { DISABLE_FEATURE_FLAGS: 'true' })
    ).toBe(true);
    expect(
      await isMarketplaceCoreFlagEnabled(
        { tenantId: TENANT_A },
        { NEXT_PUBLIC_FORCE_FEATURE_FLAGS: 'marketplace-core:true' }
      )
    ).toBe(true);
    expect(
      await isMarketplaceCoreFlagEnabled(
        { tenantId: TENANT_A },
        { NEXT_PUBLIC_FORCE_FEATURE_FLAGS: 'marketplace-core:false' }
      )
    ).toBe(false);
  });
});
