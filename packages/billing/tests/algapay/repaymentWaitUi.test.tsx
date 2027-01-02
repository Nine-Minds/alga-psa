/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const REASONS = [
  ['queued', false], ['closing_request', false], ['active_payment', false], ['request_mismatch', true],
  ['close_not_permitted', true], ['connection_unavailable', false], ['refund_failed', true], ['needs_review', true],
] as const;
const LOCALES = ['en', 'af', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt', 'sv', 'xx', 'yy'];

const resource = (locale: string, namespace: string) => JSON.parse(readFileSync(
  resolve(__dirname, `../../../../server/public/locales/${locale}/msp/${namespace}.json`), 'utf8',
));
const actions = vi.hoisted(() => ({ getAlgaPayInvoiceDelegationStatusAction: vi.fn() }));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({ useFeatureFlag: () => ({ enabled: true, isLoading: false }) }));
vi.mock('../../src/actions/algapayDelegationActions', () => actions);
vi.mock('../../src/actions/algapayAdjustmentActions', () => ({}));
// Resolve against the shipped English files so a missing key fails the test.
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: (namespace?: string) => ({
    t: (key: string, options: Record<string, unknown> = {}) => {
      // Shared controls ask for other namespaces; they are not under test.
      if (!namespace?.startsWith('msp/')) return String(options.defaultValue ?? key);
      const found = key.split('.').reduce<any>((node, part) => node?.[part],
        resource('en', namespace.slice('msp/'.length)));
      return String(found ?? key).replace(/{{(\w+)}}/g, (_, name) => String(options[name]));
    },
  }),
  useFormatters: () => ({ locale: 'en-US' }),
}));

import AlgaPayDelegationStatusBanner from '../../src/components/billing-dashboard/invoicing/AlgaPayDelegationStatusBanner';
import { AlgaPayAdjustmentReceipt } from '../../src/components/billing-dashboard/payments/AlgaPayAdjustmentReceipt';

const wait = (reason: string, needsAttention: boolean) => ({
  amountMinor: 10000, reason, needsAttention,
  waitingSince: '2027-01-01T10:00:00.000Z', nextCheckAt: '2027-01-01T10:01:00.000Z',
});

describe('repayment refund wait', () => {
  afterEach(cleanup);

  it.each(REASONS)('shows %s in the banner and hides withdraw and renew', async (reason, needsAttention) => {
    actions.getAlgaPayInvoiceDelegationStatusAction.mockResolvedValue({
      state: 'open', currencyCode: 'USD', effectiveBalanceMinor: 20000, pendingBalanceMinor: null,
      localBalanceDueMinor: 20000, authorityExpired: true, unresolvedMismatchReasons: [],
      canWithdrawPermission: true, canWithdraw: true, canRenewPermission: true, canRenew: true,
      renewalBlockedReason: null, repaymentWait: wait(reason, needsAttention),
    });
    const { container } = render(<AlgaPayDelegationStatusBanner invoiceId="invoice" isFinalized />);
    await screen.findByTestId('algapay-delegation-status-banner');
    const alert = container.querySelector('#algapay-delegation-repayment-wait-alert')!;
    expect(alert).toHaveTextContent('$100.00 refund');
    expect(alert).toHaveTextContent(needsAttention ? 'Staff action is required.' : 'No action is needed.');
    expect(alert.textContent).not.toContain('{{');
    if (reason.includes('_')) expect(alert.textContent).not.toContain(reason);
    expect(alert.textContent).not.toContain('repaymentWait');
    expect(container.querySelector('#algapay-delegation-withdraw-button')).toBeNull();
    expect(container.querySelector('#algapay-delegation-renew-button')).toBeNull();
  });

  it.each(REASONS)('shows %s on the receipt cash leg', (reason, needsAttention) => {
    const { container } = render(<AlgaPayAdjustmentReceipt locale="en-US" receipt={{
      kind: 'adjustment', adjustmentId: 'adjustment', mode: 'repayment', currency: 'USD', gross: 10000,
      createdAt: '2027-01-01T10:00:00.000Z', paymentDisplayReference: 'reference', outcome: 'pending',
      source: { invoiceId: 'invoice' },
      legs: [{ legId: 'leg', kind: 'cash', state: 'reserved', amount: 10000, attempts: [], effects: [],
        repaymentWait: wait(reason, needsAttention) }],
    } as never} />);
    expect(container).toHaveTextContent('USD 100.00 refund');
    expect(container).toHaveTextContent(needsAttention ? 'Staff action is required.' : 'No action is needed.');
    expect(container.textContent).not.toContain('repaymentWait');
  });

  it.each(LOCALES)('has every wait message with its variables in %s', locale => {
    const variables = (value: string) => (value.match(/{{\w+}}/g) ?? []).sort();
    for (const [namespace, path] of [
      ['invoicing', ['invoicePreview', 'algapay', 'repaymentWait']],
      ['billing', ['payments', 'adjustments', 'repaymentWait']],
    ] as const) {
      const read = (language: string): Record<string, string> =>
        path.reduce<any>((node, part) => node?.[part], resource(language, namespace));
      const english = read('en');
      const translated = read(locale);
      expect(Object.keys(translated)).toEqual(Object.keys(english));
      for (const [key, value] of Object.entries(english)) {
        expect(variables(translated[key]), key).toEqual(variables(value));
        if (locale !== 'en') expect(translated[key], key).not.toBe(value);
      }
    }
  });
});
