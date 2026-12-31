// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const localesRoot = path.resolve(__dirname, '../../../../../server/public/locales');
const readLocale = (file: string, locale = 'en') => JSON.parse(fs.readFileSync(path.join(localesRoot, locale, file), 'utf8'));
const shippedLocales = fs.readdirSync(localesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
const bankAccountKeys = [
  'account.billing.bankAccount',
  'account.billing.actions.addBankAccount',
  'account.billing.autopay.bankConsent',
  'account.billing.autopay.changeBankAccount',
  'account.billing.autopay.noPaymentMethods',
  'account.billing.bankVerification.pending',
  'account.billing.bankVerification.expired',
  'account.billing.bankVerification.update',
  'account.billing.bankVerification.usdOnly',
  'invoice.bankPaymentPending',
];
const lookup = (messages: unknown, key: string) => key.split('.').reduce<any>((node, part) => node?.[part], messages);

describe('payment methods and auto-pay locale keys', () => {
  it('defines the portal labels and confirmation messages used by the billing screens', () => {
    const portal = readLocale('client-portal.json');
    expect(portal.tabs.paymentMethods).toEqual(expect.any(String));
    expect(portal.invoice.autopayWillCharge).toEqual(expect.any(String));
    expect(portal.account.billing.cardSetup).toMatchObject({ success: expect.any(String), error: expect.any(String) });
    expect(portal.account.billing.autopay).toMatchObject({
      title: expect.any(String), loading: expect.any(String), profileUnavailable: expect.any(String),
      cardFallback: expect.any(String), enrolled: expect.any(String), disable: expect.any(String),
      consent: expect.any(String), enable: expect.any(String), noCards: expect.any(String),
    });
    expect(portal.account.billing.publicCardSetup).toMatchObject({
      saved: expect.any(String), failed: expect.any(String), savedDescription: expect.any(String), failedDescription: expect.any(String),
    });
  });

  it.each(shippedLocales)('defines the bank-account auto-pay text in %s', (locale) => {
    const portal = readLocale('client-portal.json', locale);
    const english = readLocale('client-portal.json');
    for (const key of bankAccountKeys) {
      const value = lookup(portal, key);
      expect(value, key).toEqual(expect.any(String));
      expect(value.trim(), key).not.toBe('');
      // xx and yy are generated pseudo-locales; they differ from English by construction.
      if (locale !== 'en') expect(value, key).not.toBe(lookup(english, key));
    }
  });

  it.each(shippedLocales)('defines the stopped-card warning in %s', (locale) => {
    const value = lookup(readLocale('client-portal.json', locale), 'account.billing.cardStopped');
    expect(value).toEqual(expect.any(String));
    expect(value.trim()).not.toBe('');
    if (locale !== 'en') expect(value).not.toBe(lookup(readLocale('client-portal.json'), 'account.billing.cardStopped'));
  });

  it('defines MSP setup-link fallback and unknown-actor labels', () => {
    const clients = readLocale('msp/clients.json');
    expect(clients.clientAutopay).toMatchObject({
      setupLinkTitle: expect.any(String), setupLinkFallback: expect.any(String), unknownUser: expect.any(String),
    });
  });
});
