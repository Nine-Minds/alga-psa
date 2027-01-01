// @vitest-environment jsdom

import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InventoryDashboardData } from '../../actions/inventoryDashboardActions';
import { FooterStrip } from './FooterStrip';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, fallback?: string) => fallback ?? key;
  return { useTranslation: () => ({ t }), useOptionalI18n: () => undefined };
});

afterEach(cleanup);

const footer: InventoryDashboardData['footer'] = {
  value: 186925,
  value_by_currency: [{ currency_code: 'USD', amount: 186925 }],
  wow_delta: 0,
  wow_delta_by_currency: [],
  on_hand_units: 0,
  serialized_units: 0,
  dead_stock: null,
  week: { received: 0, deployed: 0, transfers: 0, rmas: 0 },
};

describe('FooterStrip valuation report link', () => {
  it('opens the Inventory Value report', () => {
    const { container } = render(<FooterStrip footer={footer} canOpenValueReport />);
    expect(container.querySelector('#inventory-dashboard-valuation-report-link')?.getAttribute('href'))
      .toBe('/msp/inventory/value');
  });

  it('is hidden from a viewer who cannot open that report', () => {
    const { container } = render(<FooterStrip footer={footer} canOpenValueReport={false} />);
    expect(container.querySelector('#inventory-dashboard-valuation-report-link')).toBeNull();
  });
});
