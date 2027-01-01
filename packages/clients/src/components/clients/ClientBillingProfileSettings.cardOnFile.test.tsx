/* @vitest-environment jsdom */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const actions = vi.hoisted(() => ({
  getInvoiceCopyRecipients: vi.fn(),
  listClientContactGroups: vi.fn(async () => []),
  saveInvoiceCopyRecipients: vi.fn(),
  getClientBillingProfileSettings: vi.fn(),
  getClientBillingProfileCardOnFile: vi.fn(),
  previewClientBillingProfileCadenceChange: vi.fn(),
  updateClientBillingProfileSettings: vi.fn(),
}));

vi.mock('@alga-psa/clients/actions', () => actions);
vi.mock('../../actions/clientBillingProfileActions', () => actions);
vi.mock('../../actions/invoiceCopyRecipientActions', () => actions);
vi.mock('../../lib/billingHelpers', () => ({ getTaxRatesAsync: vi.fn(async () => []) }));
vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: string | Record<string, unknown>) => {
    if (typeof options !== 'object') return options ?? key;
    return String(options.defaultValue ?? key).replace(/{{(\w+)}}/g, (_match, name) => String(options[name]));
  };
  return {
    useTranslation: () => ({ t }),
    useFormatters: () => ({ formatNumber: (value: number) => value.toFixed(2) }),
  };
});
vi.mock('@alga-psa/ui/lib/i18n/useFormatYmd', () => ({ useFormatYmd: () => (day: string) => day }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, options, onValueChange }: any) => (
    <select data-testid={id} value={value ?? ''} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('./BillingProfileContacts', () => ({ default: () => null }));

import ClientBillingProfileSettings from './ClientBillingProfileSettings';

const warning = "This card can't be charged. The client must add this card again or use another one in the client portal.";
const card = { payment_method_id: 'card-a', type: 'credit_card', last4: '0341', exp_month: '12', exp_year: '2030', status: 'active' };

beforeEach(() => {
  vi.clearAllMocks();
  actions.getInvoiceCopyRecipients.mockResolvedValue({ recipients: [], candidates: [] });
  actions.getClientBillingProfileSettings.mockResolvedValue({
    stored: {}, effective: {},
    clientValues: { terms: [], paymentTerms: null, preferredPaymentMethod: null, tenantDefaultPaymentTerms: 'net_30' },
  });
});
afterEach(cleanup);

const open = async (cardOnFile: typeof card | null) => {
  actions.getClientBillingProfileCardOnFile.mockResolvedValue(cardOnFile);
  render(<ClientBillingProfileSettings clientId="client-1" billingProfileId="p1" />);
  await screen.findByText('Saved card on file');
};

describe('saved card on file', () => {
  it('warns when the default card is stopped and keeps its details', async () => {
    await open({ ...card, status: 'requires_update' });

    expect(screen.getByText('Card ending in 0341, exp 12/30')).toBeInTheDocument();
    expect(screen.getByText(warning)).toBeInTheDocument();
  });

  it('does not warn for a working card', async () => {
    await open(card);

    expect(screen.getByText('Card ending in 0341, exp 12/30')).toBeInTheDocument();
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });

  it('says there is no card when none is on file', async () => {
    await open(null);

    expect(screen.getByText('No card on file')).toBeInTheDocument();
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });
});
