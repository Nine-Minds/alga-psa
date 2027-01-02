// @vitest-environment jsdom
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const localeRoot = path.resolve(__dirname, '../../../../../server/public/locales');
const enBilling = JSON.parse(readFileSync(path.join(localeRoot, 'en/features/billing.json'), 'utf8'));

const actions = vi.hoisted(() => ({
  acceptClientQuote: vi.fn(),
  downloadClientQuotePdf: vi.fn(),
  getClientQuoteById: vi.fn(),
  getClientQuoteImages: vi.fn(),
  getLocationsForClientQuote: vi.fn(),
  rejectClientQuote: vi.fn(),
}));
vi.mock('@alga-psa/client-portal/actions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => ({
  ...await importOriginal(),
  useFormatters: () => ({ formatDate: () => '', formatCalendarDate: () => '' }),
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/ui/hooks/useQuoteEnumOptions', () => ({
  useFormatQuoteStatus: () => (s: string) => s,
}));
vi.mock('@alga-psa/ui/editor', () => ({
  QuoteTermsContent: () => null,
  hasQuoteTermsContent: () => false,
}));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ default: () => null }));

import { CurrencyFormatProvider } from '@alga-psa/ui/lib';
import QuoteDetailPage from './QuoteDetailPage';

function line(id: string, price: number, extra: object = {}) {
  return {
    quote_item_id: id, description: id, quantity: 1, unit_price: price, total_price: price,
    display_order: 0, is_optional: false, is_selected: true, is_discount: false,
    tax_amount_if_included: price / 10, tax_rate_if_included: 10, ...extra,
  };
}

// $200 plus a $50 optional line, both taxed at 10%: $220 without it, $275 with it.
const quote = (items: object[] = [line('base', 20000), line('extra', 5000, { is_optional: true, is_selected: false })]) => ({
  quote_id: 'q1', quote_number: 'Q-1', title: 'Proposal', status: 'sent', currency_code: 'USD',
  subtotal: 20000, discount_total: 0, tax: 2000, total_amount: 22000,
  snapshotLocations: [], quote_items: items,
});

const changed = (total_amount: number) => ({
  status: 'changed',
  quote: quote(),
  totals: { subtotal: 25000, discount_total: 0, tax: total_amount - 25000, total_amount },
});

let testI18n: ReturnType<typeof createInstance>;

beforeEach(async () => {
  vi.resetAllMocks();
  actions.getClientQuoteById.mockResolvedValue(quote());
  actions.getClientQuoteImages.mockResolvedValue({});
  testI18n = createInstance();
  await testI18n.use(initReactI18next).init({
    lng: 'en', fallbackLng: false, ns: ['features/billing'], defaultNS: 'features/billing',
    resources: { en: { 'features/billing': enBilling } },
    interpolation: { escapeValue: false }, react: { useSuspense: false },
  });
});
afterEach(cleanup);

async function renderPage() {
  render(
    <I18nextProvider i18n={testI18n}>
      <CurrencyFormatProvider currencyCode="USD" locale="en">
        <QuoteDetailPage quoteId="q1" />
      </CurrencyFormatProvider>
    </I18nextProvider>,
  );
  await screen.findByText('Proposal');
}

const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const notice = () => document.getElementById('quote-total-changed');
const shownTotal = () => screen.getByText('Total', { selector: 'p' }).nextElementSibling!.textContent;
const optionalSwitch = () => document.getElementById('quote-item-extra-selection')!;

async function accept(calls: number) {
  await waitFor(() => expect(button('accept-quote-button').disabled).toBe(false));
  fireEvent.click(button('accept-quote-button'));
  fireEvent.click(await waitFor(() => {
    expect(button('quote-confirm-submit')).toBeTruthy();
    return button('quote-confirm-submit');
  }));
  await waitFor(() => expect(actions.acceptClientQuote).toHaveBeenCalledTimes(calls));
}

describe('QuoteDetailPage when the total changed', () => {
  it('sends the displayed total, including after an optional line is toggled', async () => {
    actions.acceptClientQuote.mockResolvedValue({ actionError: 'nope' });
    await renderPage();
    expect(shownTotal()).toBe('$220.00');
    await accept(1);
    expect(actions.acceptClientQuote).toHaveBeenLastCalledWith('q1', [], 22000, undefined);

    fireEvent.click(optionalSwitch());
    expect(shownTotal()).toBe('$275.00');
    await accept(2);
    expect(actions.acceptClientQuote).toHaveBeenLastCalledWith('q1', ['extra'], 27500, undefined);
  });

  it('shows both totals, keeps the choices, and accepts the new total without reloading', async () => {
    actions.acceptClientQuote
      .mockResolvedValueOnce(changed(28000))
      .mockResolvedValueOnce({ ...quote(), status: 'accepted', total_amount: 28000 });
    await renderPage();
    fireEvent.click(optionalSwitch());
    await accept(1);

    await waitFor(() => expect(notice()).toBeTruthy());
    expect(notice()!.textContent).toContain('The total has changed');
    expect(notice()!.textContent).toContain(
      'The total changed from $275.00 to $280.00. This quote has not been accepted.',
    );
    expect(shownTotal()).toBe('$280.00');
    expect(optionalSwitch().getAttribute('aria-checked')).toBe('true');
    expect(button('accept-quote-button').disabled).toBe(false);

    await accept(2);
    expect(actions.acceptClientQuote).toHaveBeenLastCalledWith('q1', ['extra'], 28000, undefined);
    await waitFor(() => expect(notice()).toBeNull());
    expect(actions.getClientQuoteById).toHaveBeenCalledTimes(1);
  });

  it('shows and sends the returned total when the browser preview disagrees', async () => {
    // The preview computes $275 for this selection; the server says $270.
    actions.acceptClientQuote
      .mockResolvedValueOnce(changed(27000))
      .mockResolvedValueOnce({ actionError: 'nope' });
    await renderPage();
    fireEvent.click(optionalSwitch());
    await accept(1);

    await waitFor(() => expect(shownTotal()).toBe('$270.00'));
    await accept(2);
    expect(actions.acceptClientQuote).toHaveBeenLastCalledWith('q1', ['extra'], 27000, undefined);
  });

  it('clears the notice and returns to the live preview when a line is toggled', async () => {
    actions.acceptClientQuote.mockResolvedValue(changed(28000));
    await renderPage();
    fireEvent.click(optionalSwitch());
    await accept(1);
    await waitFor(() => expect(notice()).toBeTruthy());

    fireEvent.click(optionalSwitch());
    expect(notice()).toBeNull();
    expect(shownTotal()).toBe('$220.00');
  });
});
