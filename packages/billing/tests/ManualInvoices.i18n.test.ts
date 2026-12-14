// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, relativePath), 'utf8');
}

function readJson<T>(relativePath: string): T {
  return JSON.parse(read(relativePath)) as T;
}

function getLeaf(record: Record<string, unknown>, dottedPath: string): unknown {
  return dottedPath.split('.').reduce<unknown>((value, key) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }

    return (value as Record<string, unknown>)[key];
  }, record);
}

describe('ManualInvoices i18n wiring contract', () => {
  it.each(['en', 'af', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'])(
    'provides named term controls and selection errors in %s', locale => {
      const base = '../../../server/public/locales';
      const english = readJson<{ namedTerms: Record<string, string> }>(`${base}/en/features/billing.json`);
      const billing = readJson<{ namedTerms: Record<string, string> }>(`${base}/${locale}/features/billing.json`);
      const invoicing = readJson<Record<string, unknown>>(`${base}/${locale}/msp/invoicing.json`);
      expect(Object.keys(billing.namedTerms).sort()).toEqual(Object.keys(english.namedTerms).sort());
      expect(billing.namedTerms.loadFailed).toBeTruthy();
      expect(billing.namedTerms.partialMatch).toBeTruthy();
      expect(getLeaf(invoicing, 'manualInvoices.errors.INVALID_PAYMENT_TERM')).toBeTruthy();
    },
  );

  it('T011: headings, descriptions, field labels, placeholders, automated item headers, and line-item section titles resolve through msp/invoicing', () => {
    const source = read('../src/components/billing-dashboard/ManualInvoices.tsx');
    const en = readJson<Record<string, unknown>>(
      '../../../server/public/locales/en/msp/invoicing.json',
    );

    const keyChecks = [
      'manualInvoices.title',
      'manualInvoices.detailsTitle',
      'manualInvoices.detailsDescription',
      'manualInvoices.description',
      'manualInvoices.fields.client',
      'manualInvoices.fields.invoiceNumber',
      'manualInvoices.fields.invoiceNumberOptional',
      'manualInvoices.fields.sourceSalesOrder',
      'manualInvoices.placeholders.selectClient',
      'manualInvoices.placeholders.invoiceNumberOptional',
      'manualInvoices.placeholders.sourceSalesOrder',
      'manualInvoices.placeholders.searchSalesOrders',
      'manualInvoices.placeholders.noInvoiceableSalesOrders',
      'manualInvoices.salesOrderContext.summary',
      'manualInvoices.automatedItems.title',
      'manualInvoices.automatedItems.service',
      'manualInvoices.automatedItems.total',
      'manualInvoices.lineItems.manual',
      'manualInvoices.lineItems.all',
      'manualInvoices.labels.total',
      'common.labels.unknownClient',
    ];

    expect(source).toContain("useTranslation('msp/invoicing')");
    expect(source).toContain('useFormatters()');
    expect(source).toContain("placeholder={t('manualInvoices.placeholders.selectClient'");

    for (const key of keyChecks) {
      expect(source).toContain(key);
      expect(getLeaf(en, key)).toBeDefined();
    }
  });

  it('T012: action buttons, submit states, prepayment controls, credit-expiration help, and validation errors resolve through msp/invoicing', () => {
    const source = read('../src/components/billing-dashboard/ManualInvoices.tsx');
    const en = readJson<Record<string, unknown>>(
      '../../../server/public/locales/en/msp/invoicing.json',
    );

    const directKeyChecks = [
      'manualInvoices.actions.addCharge',
      'manualInvoices.actions.addDiscount',
      'manualInvoices.actions.saveChanges',
      'manualInvoices.actions.generate',
      'manualInvoices.actions.generateSalesOrderInvoice',
      'manualInvoices.actions.clearSalesOrderSource',
      'manualInvoices.actions.processing',
      'manualInvoices.prepayment.label',
      'manualInvoices.prepayment.description',
      'manualInvoices.creditExpiration.label',
      'manualInvoices.creditExpiration.helpText',
      'manualInvoices.errors.selectClient',
      'manualInvoices.errors.invoiceNumberUnique',
      'manualInvoices.errors.noTaxRateConfigured',
      'manualInvoices.errors.serviceNotFound',
      'manualInvoices.errors.cannotModify',
      'manualInvoices.errors.loadItems',
      'manualInvoices.errors.refresh',
      'manualInvoices.errors.salesOrderGenerateFailed',
      'manualInvoices.errors.salesOrderNothingToInvoice',
      'manualInvoices.errors.salesOrderNotInvoiceable',
      'manualInvoices.warnings.noBillingEmail',
      'manualInvoices.automatedItems.unknownService',
    ];
    const dynamicLocaleChecks = [
      'manualInvoices.errors.updateFailed',
      'manualInvoices.errors.generateFailed',
    ];
    const structuredErrorKeys = [
      'NO_BILLING_EMAIL',
      'CLIENT_NOT_FOUND',
      'SERVICE_NOT_FOUND',
      'INVALID_PAYMENT_TERM',
      'INVALID_QUANTITY',
      'NO_TAX_RATE',
      'DISCOUNT_TARGET_NOT_FOUND',
      'INVOICE_NUMBER_CONFLICT',
      'PERMISSION_DENIED',
      'UNEXPECTED',
    ];
    const translationSource = read(
      '../src/components/billing-dashboard/manualInvoiceErrorTranslation.ts',
    );

    expect(source).toContain('translateManualInvoiceError');
    expect(source).toContain("mode === 'update' ? 'updateFailed' : 'generateFailed'");
    expect(source).toContain("t('manualInvoices.prepayment.label'");
    expect(source).toContain("t('manualInvoices.creditExpiration.helpText'");

    for (const key of directKeyChecks) {
      expect(source).toContain(key);
      expect(getLeaf(en, key)).toBeDefined();
    }

    for (const key of dynamicLocaleChecks) {
      expect(getLeaf(en, key)).toBeDefined();
    }

    for (const code of structuredErrorKeys) {
      expect(translationSource).toContain(`'${code}'`);
      expect(getLeaf(en, `manualInvoices.errors.${code}`)).toBeDefined();
    }
  });

  it('T013: error fallback resolves title and retry action through msp/invoicing', () => {
    const source = read('../src/components/billing-dashboard/ManualInvoices.tsx');
    const en = readJson<Record<string, unknown>>(
      '../../../server/public/locales/en/msp/invoicing.json',
    );

    const keyChecks = [
      'manualInvoices.errorFallback.title',
      'manualInvoices.errorFallback.retry',
    ];

    for (const key of keyChecks) {
      expect(source).toContain(key);
      expect(getLeaf(en, key)).toBeDefined();
    }
  });
});
