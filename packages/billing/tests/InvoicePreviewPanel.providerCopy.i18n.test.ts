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
});
