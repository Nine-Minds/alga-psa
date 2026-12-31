// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pseudoPattern } from '../../../tools/i18n/lib/pseudo-locale.mjs';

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

describe('Credit application and expiration i18n contract', () => {
  it('T021: CreditApplicationUI wires card, column, label, and button copy through msp/credits', () => {
    const source = read('../src/components/billing-dashboard/CreditApplicationUI.tsx');

    expect(source).toContain("const { t } = useTranslation('msp/credits');");
    expect(source).toContain("t('columns.amountAvailable', { defaultValue: 'Amount available' })");
    expect(source).toContain("t('columns.expiration', { defaultValue: 'Expiration' })");
    expect(source).toContain("t('application.totalAvailableCredit', { defaultValue: 'Total available credit:' })");
    expect(source).toContain("t('application.invoiceAmount', { defaultValue: 'Invoice amount:' })");
    expect(source).toContain("t('application.selectCreditToApply', { defaultValue: 'Select credit to apply' })");
    expect(source).toContain("t('application.amountToApply', { defaultValue: 'Amount to apply' })");
    expect(source).toContain("t('actions.select', { defaultValue: 'Select' })");
    expect(source).toContain("t('actions.selected', { defaultValue: 'Selected' })");
    expect(source).toContain("t('actions.applyCredit', { defaultValue: 'Apply credit' })");
  });

  it('T022: CreditApplicationUI translates empty, error, help, and submit states and links invalid submissions to fields', () => {
    const source = read('../src/components/billing-dashboard/CreditApplicationUI.tsx');
    const pseudo = readJson<Record<string, unknown>>(
      '../../../server/public/locales/xx/msp/credits.json',
    );

    expect(source).toContain("t('application.failedToLoadCredits', { defaultValue: 'Failed to load available credits' })");
    expect(source).toContain("t('application.selectCreditError', { defaultValue: 'Please select a credit and enter a valid amount' })");
    expect(source).toContain("t('application.failedToApply', { defaultValue: 'Failed to apply credit' })");
    expect(source).toContain("t('application.noCreditsAvailable', { defaultValue: 'No credits available for this client' })");
    expect(source).toContain("t('application.creditOrderNoteOldestFirst', {");
    expect(source).toContain("t('application.creditOrderNoteNewestFirst', {");
    expect(source).toContain("t('application.creditOrderNoteExpirationFirst', {");
    expect(source).toContain('saveId="apply-credit-button"');
    expect(source).toContain('isSaving={applying}');
    expect(source).toContain('saveDisabled={unavailable}');
    expect(source).toContain('error={!selectionMissing && !validAmount ? selectionMessage : null}');

    expect(getLeaf(pseudo, 'application.noCreditsAvailable')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'application.failedToLoadCredits')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'application.selectCreditError')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'application.failedToApply')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'application.creditOrderNoteOldestFirst')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'application.creditOrderNoteNewestFirst')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'application.creditOrderNoteExpirationFirst')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'actions.applyCredit')).toMatch(pseudoPattern('xx'));
    expect(getLeaf(pseudo, 'actions.applying')).toMatch(pseudoPattern('xx'));
  });

  it('T023: CreditExpirationInfo wires card labels and help text through msp/credits', () => {
    const source = read('../src/components/billing-dashboard/CreditExpirationInfo.tsx');

    expect(source).toContain("const { t } = useTranslation('msp/credits');");
    expect(source).toContain("t('expiration.appliedCredits', { defaultValue: 'Applied credits' })");
    expect(source).toContain("t('expiration.creditAmount', { defaultValue: 'Credit amount:' })");
    expect(source).toContain("t('expiration.created', { defaultValue: 'Created:' })");
    expect(source).toContain("t('expiration.expiration', { defaultValue: 'Expiration:' })");
    expect(source).toContain("t('expiration.creditOrderNote', {");
  });

  it('T024: CreditExpirationInfo keeps the applied-amount description as an interpolation key', () => {
    const source = read('../src/components/billing-dashboard/CreditExpirationInfo.tsx');
    const en = readJson<Record<string, unknown>>(
      '../../../server/public/locales/en/msp/credits.json',
    );

    expect(source).toContain("t('expiration.creditsAppliedToInvoice', {");
    expect(getLeaf(en, 'expiration.creditsAppliedToInvoice')).toBe(
      'Credits applied to this invoice: {{amount}}',
    );
  });

});
