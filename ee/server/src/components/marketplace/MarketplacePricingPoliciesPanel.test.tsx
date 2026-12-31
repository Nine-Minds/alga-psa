// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import MarketplacePricingPoliciesPanel from './MarketplacePricingPoliciesPanel';
import { createPricingPolicyAction } from '../../lib/actions/marketplace/marketplaceCatalogActions';

vi.mock('../../lib/actions/marketplace/marketplaceCatalogActions', () => ({
  listPricingPoliciesWithVersionsAction: async () => [],
  createPricingPolicyAction: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@alga-psa/ui/hooks/useListController', () => ({
  useListController: () => ({ query: { values: { includeArchived: false } } }),
}));
vi.mock('@alga-psa/ui/components/ListFilterToolbar', () => ({ ListFilterToolbar: () => null }));
vi.mock('@alga-psa/ui/components/DataTable', () => ({ DataTable: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: React.PropsWithChildren<{ isOpen: boolean; footer: React.ReactNode }>) => isOpen ? <>{children}{footer}</> : null,
  DialogContent: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/CurrencyPicker', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/SwitchWithLabel', () => ({ SwitchWithLabel: () => null }));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({ DatePicker: () => null }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: {
    id: string; value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[];
  }) => (
    <select id={id} value={value} onChange={event => onValueChange(event.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));

afterEach(cleanup);

it('only links the invalid rate that is on the form and omits it for catalogue pricing', async () => {
  render(<MarketplacePricingPoliciesPanel />);
  const control = (suffix: string) => {
    const element = document.getElementById('marketplace-policy-' + suffix);
    if (!element) throw new Error('Missing policy control ' + suffix);
    return element;
  };
  const change = (suffix: string, value: string) => fireEvent.change(control(suffix), { target: { value } });
  const submit = () => fireEvent.submit(control('form'));
  const create = document.getElementById('marketplace-policies-create');
  if (!create) throw new Error('Missing create button');
  fireEvent.click(create);
  change('name', 'Standard');
  change('rate-percent', '');
  submit();
  expect(document.querySelector('[data-field-link]')?.textContent).toMatch(/markup/i);
  change('mode', 'target_margin');
  change('rate-percent', '100');
  submit();
  expect(document.querySelector('[data-field-link]')?.textContent).toMatch(/margin/i);
  change('mode', 'fixed_rate');
  submit();
  expect(document.querySelector('[data-field-link]')?.textContent).toMatch(/fixed/i);
  expect(createPricingPolicyAction).not.toHaveBeenCalled();
  change('mode', 'catalog_price');
  await waitFor(() => expect(document.querySelector('[data-field-link]')).toBeNull());
  submit();
  expect(createPricingPolicyAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    pricingMode: 'catalog_price', rateDecimal: null, fixedUnitPrice: null,
  }));
});
