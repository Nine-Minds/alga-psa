/** @vitest-environment jsdom */

import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ServiceCatalogPicker } from '../src/components/billing-dashboard/contracts/ServiceCatalogPicker';

const searchServiceCatalogForPicker = vi.fn();

vi.mock('../src/actions/serviceActions', () => ({
  searchServiceCatalogForPicker: (...args: unknown[]) => searchServiceCatalogForPicker(...args),
  getServiceById: vi.fn(async () => null),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

if (!('ResizeObserver' in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

describe('ServiceCatalogPicker Label display', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    searchServiceCatalogForPicker.mockResolvedValue({
      items: [
        {
          service_id: 'product-1',
          service_name: 'Grandstream IP Phone',
          sku: 'RTR-1',
          item_kind: 'product',
          product_category: 'Grandstream GRP2614',
          billing_method: 'usage',
          unit_of_measure: 'each',
          default_rate: 100,
          description: null,
        },
      ],
      totalCount: 1,
    });
  });

  it('shows the product Label as secondary text in the option row', async () => {
    render(
      <ServiceCatalogPicker
        value=""
        onSelect={vi.fn()}
        itemKinds={['product']}
        debounceMs={0}
      />,
    );

    fireEvent.click(screen.getByRole('combobox'));

    expect(await screen.findByText('Grandstream IP Phone (RTR-1)')).toBeTruthy();
    expect(screen.getByText('Grandstream GRP2614')).toBeTruthy();
  });

  it('asks for and shows pictures only when told to, and leaves rows without one unchanged', async () => {
    const product = { item_kind: 'product', billing_method: 'usage', unit_of_measure: 'each', default_rate: 100 };
    searchServiceCatalogForPicker.mockResolvedValue({
      items: [
        { ...product, service_id: 'with-image', service_name: 'With image', image_document_id: 'doc-1' },
        { ...product, service_id: 'plain', service_name: 'Plain', image_document_id: null },
      ],
      totalCount: 2,
    });
    render(<ServiceCatalogPicker value="" onSelect={vi.fn()} currencyCode="EUR" showProductImages debounceMs={0} />);
    fireEvent.click(screen.getByRole('combobox'));

    const row = (await screen.findByText('With image')).closest('[cmdk-item]')!;
    expect(searchServiceCatalogForPicker).toHaveBeenCalledWith(expect.objectContaining({ include_images: true }));
    const image = row.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('/api/documents/doc-1/thumbnail');
    expect(screen.getByText('Plain').closest('[cmdk-item]')!.querySelector('img')).toBeNull();

    // A thumbnail the viewer may not open disappears; its slot stays, so the row does not move.
    const slot = image.parentElement!;
    fireEvent.error(image);
    expect(row.querySelector('img')).toBeNull();
    expect(row.contains(slot)).toBe(true);
  });

  it('does not ask for pictures by default', async () => {
    render(<ServiceCatalogPicker value="" onSelect={vi.fn()} currencyCode="SEK" debounceMs={0} />);
    fireEvent.click(screen.getByRole('combobox'));
    await screen.findByText('Grandstream IP Phone (RTR-1)');
    expect(searchServiceCatalogForPicker.mock.calls[0][0]).not.toHaveProperty('include_images');
  });
});
