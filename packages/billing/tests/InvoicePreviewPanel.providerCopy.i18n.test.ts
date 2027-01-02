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
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    return (value as Record<string, unknown>)[key];
  }, record);
}

describe('InvoicePreviewPanel provider-aware copy', () => {
  it('T001: Xero and QuickBooks sync/drift actions and feedback interpolate the resolved provider', () => {
    const source = read('../src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx');
    const en = readJson<Record<string, unknown>>('../../../server/public/locales/en/msp/invoicing.json');
    const es = readJson<Record<string, unknown>>('../../../server/public/locales/es/msp/invoicing.json');

    // Every provider-named action/feedback passes the resolved provider, not a
    // hardcoded QuickBooks string.
    for (const key of [
      'invoicePreview.actions.syncNow',
      'invoicePreview.actions.driftReexport',
      'invoicePreview.actions.driftAccept',
      'invoicePreview.syncFeedback.driftReexportQueued',
      'invoicePreview.syncFeedback.driftAccepted',
    ]) {
      expect(source).toContain(key);
    }
    expect(source).toContain("provider: syncProviderLabel");
    expect(source).toContain("syncStatus?.provider === 'xero' ? 'Xero' : 'QuickBooks'");

    for (const locale of [en, es]) {
      for (const key of [
        'invoicePreview.actions.syncNow',
        'invoicePreview.actions.driftReexport',
        'invoicePreview.actions.driftAccept',
        'invoicePreview.syncFeedback.driftReexportQueued',
        'invoicePreview.syncFeedback.driftAccepted',
      ]) {
        const value = getLeaf(locale, key);
        expect(typeof value, key).toBe('string');
        expect(value as string, key).toContain('{{provider}}');
        expect(value as string, key).not.toMatch(/QuickBooks|Xero/);
      }
    }

    // Provider-specific deep links keep their own identity.
    expect(getLeaf(en, 'invoicePreview.actions.viewInQbo')).toContain('QuickBooks');
    expect(getLeaf(en, 'invoicePreview.actions.viewInXero')).toContain('Xero');
  });

  it('T002: every locale defines every syncFeedback key the panel uses, and the failed message keeps {{provider}} and {{reason}}', () => {
    const source = read('../src/components/billing-dashboard/invoicing/InvoicePreviewPanel.tsx');
    const usedKeys = Array.from(new Set(
      Array.from(source.matchAll(/invoicePreview\.syncFeedback\.(\w+)/g), (match) => match[1]),
    ));
    expect(usedKeys).toContain('failed');
    expect(usedKeys).toContain('failedNoReason');
    const localesDir = path.resolve(__dirname, '../../../server/public/locales');
    const locales = fs.readdirSync(localesDir).filter((name) => fs.existsSync(path.join(localesDir, name, 'msp/invoicing.json')));
    expect(locales.sort()).toEqual(['af', 'de', 'en', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy']);
    for (const locale of locales) {
      const json = readJson<Record<string, unknown>>(`../../../server/public/locales/${locale}/msp/invoicing.json`);
      for (const key of usedKeys) {
        expect(typeof getLeaf(json, `invoicePreview.syncFeedback.${key}`), `${locale}:${key}`).toBe('string');
      }
      const failed = getLeaf(json, 'invoicePreview.syncFeedback.failed') as string;
      expect(failed, `${locale}:failed`).toContain('{{provider}}');
      expect(failed, `${locale}:failed`).toContain('{{reason}}');
      const unmappedHint = getLeaf(json, 'invoicePreview.syncFeedback.unmappedTaxRegionHint') as string;
      expect(unmappedHint, `${locale}:unmappedTaxRegionHint`).toContain('{{regions}}');
      const openXeroTaxMappings = getLeaf(json, 'invoicePreview.syncFeedback.openXeroTaxMappings') as string;
      expect(typeof openXeroTaxMappings, `${locale}:openXeroTaxMappings`).toBe('string');
      expect(openXeroTaxMappings.length, `${locale}:openXeroTaxMappings`).toBeGreaterThan(0);

      const billingJson = readJson<Record<string, unknown>>(`../../../server/public/locales/${locale}/msp/billing.json`);
      const billingAction = getLeaf(billingJson, 'accountingExports.actions.openXeroTaxMappings') as string;
      expect(typeof billingAction, `${locale}:billing:openXeroTaxMappings`).toBe('string');
      expect(billingAction.length, `${locale}:billing:openXeroTaxMappings`).toBeGreaterThan(0);
    }
  });
});
