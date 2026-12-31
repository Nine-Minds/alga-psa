// @vitest-environment jsdom

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ContractLines from '../src/components/billing-dashboard/contracts/ContractLines';

const LOCATIONS = [
  { location_id: 'loc-1', location_name: 'Head office', address_line1: '1 Main St' },
  { location_id: 'loc-2', location_name: 'Warehouse', address_line1: null },
];

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: false, loading: false, error: null }),
}));
vi.mock('@alga-psa/billing/actions/billingCycleAnchorActions', () => ({
  getClientBillingCycleAnchor: vi.fn(async () => ({ billingCycle: 'monthly', anchor: null })),
}));
vi.mock('@alga-psa/billing/actions/contractLineSemanticsActions', () => ({ getNextContractServiceBoundary: vi.fn() }));
vi.mock('@alga-psa/billing/actions/contractLineUnitPricingActions', () => ({}));
vi.mock('@alga-psa/billing/actions/invoiceGeneration', () => ({}));
vi.mock('@alga-psa/billing/actions/rateReviewActions', () => ({}));
vi.mock('@alga-psa/billing/actions/serviceActions', () => ({
  getServices: vi.fn(async () => ({ services: [], totalCount: 0 })),
  getServiceCatalogRatesForCurrency: vi.fn(async () => ({})),
  getServiceCatalogCostInfo: vi.fn(async () => ({ canViewCost: false, costs: {} })),
}));
vi.mock('@alga-psa/billing/actions/contractLineServiceActions', () => ({}));
vi.mock('@alga-psa/billing/actions/contractLineSaveAction', () => ({}));
vi.mock('@alga-psa/billing/actions/contractLineAction', () => ({}));
vi.mock('@alga-psa/billing/actions/contractLineMappingActions', () => ({ getDetailedContractLines: vi.fn(async () => []) }));
vi.mock('@alga-psa/billing/actions/contractActions', () => ({ checkContractHasInvoices: vi.fn(async () => false) }));
vi.mock('@alga-psa/billing/actions/contractLineServiceConfigurationActions', () => ({}));
vi.mock('@alga-psa/billing/actions/billingClientLocationActions', () => ({
  getActiveClientLocationsForBilling: vi.fn(async () => LOCATIONS),
}));
vi.mock('@alga-psa/billing/actions/bucketOverlayActions', () => ({}));
vi.mock('@alga-psa/billing/actions/bucketPoolActions', () => ({}));

vi.mock('../src/components/billing-dashboard/contracts/AddContractLinesDialog', () => ({ AddContractLinesDialog: () => null }));
vi.mock('../src/components/billing-dashboard/contracts/CreateCustomContractLineDialog', () => ({ CreateCustomContractLineDialog: () => null }));
vi.mock('../src/components/billing-dashboard/contracts/BucketPoolEditor', () => ({ BucketPoolEditor: () => null }));

const translate = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: translate }),
  useOptionalI18n: () => ({ locale: 'en' }),
  useFormatters: () => ({ formatCurrency: String, formatDate: String }),
}));

const choose = async (name: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Add location' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};

describe('ContractLines "Add location"', () => {
  it('is a create button that offers each location once', async () => {
    render(
      <ContractLines
        clientId="client-1"
        contract={{ contract_id: 'contract-1', contract_name: 'Managed Services', currency_code: 'USD', is_template: false } as any}
      />,
    );

    const button = await screen.findByRole('button', { name: 'Add location' });
    expect(button.querySelector('svg.lucide-plus')).toBeTruthy();

    await choose('Head office — 1 Main St');
    expect(await screen.findByText(/No contract lines yet for this location/)).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Add location' }), { key: 'Enter' });
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['Warehouse']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Warehouse' }));

    await waitFor(() => expect((screen.getByRole('button', { name: 'Add location' }) as HTMLButtonElement).disabled).toBe(true));
  });
});
