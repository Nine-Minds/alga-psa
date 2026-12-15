// @vitest-environment jsdom
//
// The header's Billing Frequency stat states what the contract is BILLED on,
// derived from the lines' effective schedules. `contracts.billing_frequency` is
// not that: quick add records the client's cycle there because it authors
// client-cadence lines by default, so a quarterly 900.00 preset taken onto the
// contract's own schedule left the stat advertising Monthly for a contract that
// bills quarterly.

import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IContract } from '@alga-psa/types';

const translate = (key: string, options?: Record<string, unknown>) => {
  let value = String(options?.defaultValue ?? key);
  for (const [name, replacement] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    value = value.replaceAll(`{{${name}}}`, String(replacement));
  }
  return value;
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate }),
  useFormatters: () => ({
    locale: 'en-US',
    formatDate: (value: unknown) => String(value),
  }),
}));
vi.mock('@alga-psa/billing/hooks/useBillingEnumOptions', () => ({
  useFormatBillingFrequency: () => (value: string) => `frequency:${value}`,
}));
vi.mock('../src/components/billing-dashboard/contracts/ClientCadenceFrequencyNotice', () => ({
  useFormatClientBillingCycleLabel: () => (value: string) => `cycle:${value}`,
}));

const { default: ContractHeader } = await import(
  '../src/components/billing-dashboard/contracts/ContractHeader'
);

const contract = (billingFrequency: string | null): IContract =>
  ({
    contract_id: 'contract-1',
    contract_name: 'Wonderland Managed IT',
    billing_frequency: billingFrequency,
    currency_code: 'GBP',
    status: 'active',
    is_template: false,
  }) as unknown as IContract;

describe("the header's billed Billing Frequency stat", () => {
  afterEach(cleanup);

  it("states the client's cycle when every line follows the client schedule", () => {
    render(
      <ContractHeader
        contract={contract('monthly')}
        billedClientBillingCycle="bi-weekly"
      />,
    );
    expect(screen.getByText('cycle:bi-weekly')).toBeInTheDocument();
  });

  /** The reviewed defect: quarterly contract-cadence line, monthly header row. */
  it("states the line's own frequency, not the stored monthly header", () => {
    render(
      <ContractHeader
        contract={contract('monthly')}
        billedLineFrequency="quarterly"
      />,
    );
    expect(screen.getByText('frequency:quarterly')).toBeInTheDocument();
    expect(screen.queryByText('frequency:monthly')).toBeNull();
  });

  it('says Mixed when the lines bill on more than one cadence', () => {
    render(
      <ContractHeader
        contract={contract('monthly')}
        billedCadenceMixed
        billedLineFrequency="quarterly"
      />,
    );
    expect(screen.getByText('Mixed')).toBeInTheDocument();
    expect(screen.queryByText('frequency:quarterly')).toBeNull();
  });

  it('falls back to the stored header value with nothing to derive from', () => {
    render(<ContractHeader contract={contract('annually')} />);
    expect(screen.getByText('frequency:annually')).toBeInTheDocument();
  });

  it('names no frequency at all when there is nothing to name', () => {
    const { container } = render(<ContractHeader contract={contract(null)} />);
    expect(container.textContent).toContain('Billing Frequency');
    expect(container.textContent).not.toContain('frequency:');
    expect(container.textContent).not.toContain('cycle:');
  });
});
