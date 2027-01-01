// @vitest-environment jsdom

import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InventoryDashboardData } from '../actions/inventoryDashboardActions';
import { InventoryDashboard } from './InventoryDashboard';

vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  // Shared components also call t(key, { defaultValue }).
  const t = (key: string, fallback?: string | { defaultValue?: string }, values?: Record<string, unknown>) =>
    String((typeof fallback === 'string' ? fallback : fallback?.defaultValue) ?? key)
      .replace(/{{(\w+)}}/g, (_match, name) => String(values?.[name] ?? ''));
  return { useTranslation: () => ({ t, i18n: { language: 'en' } }), useOptionalI18n: () => undefined };
});

afterEach(cleanup);

/** A viewer who may see everything, with rows everywhere. */
const full: InventoryDashboardData = {
  currency_code: 'USD',
  header: { branch_count: 1, van_count: 1, tech_count: 1, attention_count: 1, urgent_count: 0, in_play_cents: 3000 },
  unbilled: {
    total: 3000,
    top_so: {
      so_id: 'so-1', so_number: 'SO-1', client_id: 'c-1', client_name: 'Client One', currency_code: 'USD',
      amount: 1000, shipped_days_ago: 2, line_count: 1, fully_shipped: true,
    },
    other_so: { count: 1, amount: 500 },
    dropship: { so_count: 1, amount: 700 },
    ghost: { count: 2, amount: 800 },
  },
  margin_mtd: {
    revenue: 1000, cogs: 400, margin: 600, margin_pct: 60, prev_month_pct: null,
    price_creep: { at_risk: 100, quote_count: 1, so_numbers: ['SO-2'] },
  },
  rma_receivables: { total: 0, oldest_days: null, rows: [], more_count: 0 },
  attention: [
    {
      id: 'van-1', kind: 'van_shortage', band: 'amber', category: 'field', name: 'Van 1', href: null,
      params: { service_name: 'Cable', available: 0, reorder_point: 3, jobs_today: 2, in_transit: 0 },
      amount_cents: null, age_days: null, action: { key: 'reorder', href: '/msp/inventory/stock' },
    },
  ],
  deployments: [
    {
      so_id: 'so-3', so_number: 'SO-3', client_id: 'c-1', client_name: 'Client One', ship_date: '2026-12-28T12:00:00.000Z',
      days_out: 2, ordered: 4, done: 0, staged: 1, provisioned: 0, backordered: 2, readiness_pct: 25,
      status: 'staging', top_line: { qty: 4, service_name: 'Phone' }, feeder: null,
    },
  ],
  pipeline: {
    quotes: { count: 1, amount: 100 },
    booked: { count: 2, draft_count: 0, amount: 200 },
    fulfilling: { count: 1, amount: 100, blocked_count: 1 },
    invoiced_week: 50,
  },
  receiving_today: { count: 0, amount: 0, more_week: 0, pos: [], flag: null },
  ghost_week: { href: '/msp/inventory/ghost-usage?closedFrom=2026-12-19', count: 0, est_total: null, techs: [] },
  footer: {
    value: 5000, value_by_currency: [{ currency_code: 'USD', amount: 5000 }], wow_delta: 0, wow_delta_by_currency: [],
    on_hand_units: 3, serialized_units: 1, dead_stock: null, week: { received: 0, deployed: 0, transfers: 0, rmas: 0 },
  },
};

/** An inventory:read-only viewer. */
const withheld: InventoryDashboardData = {
  ...full,
  unbilled: null,
  margin_mtd: null,
  deployments: null,
  pipeline: null,
  receiving_today: null,
  ghost_week: null,
  attention: [{ ...full.attention[0], params: { service_name: 'Cable', available: 0, reorder_point: 3, in_transit: 0 } }],
  footer: { ...full.footer, value: null, value_by_currency: null, wow_delta: null, wow_delta_by_currency: null },
};

const show = (data: InventoryDashboardData) => {
  const { container } = render(<InventoryDashboard data={data} />);
  const find = (id: string) => container.querySelector(`#inventory-dashboard-${id}`);
  return { find, text: (id: string) => find(id)?.textContent ?? '', all: container.textContent ?? '' };
};

const GATED_TILES = ['unbilled-tile', 'margin-tile', 'deployments', 'pipeline', 'receiving-today', 'ghost-week'];

describe('InventoryDashboard sections', () => {
  it('renders every tile and figure for full data', () => {
    const page = show(full);

    for (const id of [...GATED_TILES, 'rma-receivables-tile']) expect(page.find(id)).not.toBeNull();
    expect(page.find('money-band')?.className).toContain('lg:grid-cols-3');
    expect(page.text('margin-tile')).toContain('Margin MTD');
    expect(page.text('margin-tile')).toContain('1 quote(s) and SO-2 still at old cost');
    expect(page.text('deployments')).toContain('1 staged · 2 backordered');
    expect(page.text('pipeline')).toContain('1 backorder');
    expect(page.text('health-footer')).toContain('Inventory health');
    expect(page.all).toContain('shortage with 2 installs today');
  });

  it('renders no tile, figure or message for a withheld section', () => {
    const page = show(withheld);

    for (const id of GATED_TILES) expect(page.find(id)).toBeNull();
    expect(page.find('rma-receivables-tile')).not.toBeNull();
    expect(page.find('money-band')?.className).toContain('lg:grid-cols-1');
    expect(page.text('health-footer')).not.toContain('Inventory health');
    expect(page.text('health-footer')).toContain('On-hand units');
    expect(page.all).toContain('Cable shortage');
    expect(page.all).not.toContain('installs today');
    expect(page.all).not.toContain('jobs');
  });

  it('keeps the usual empty state for a readable section with no rows', () => {
    const page = show({
      ...full,
      unbilled: { total: 0, top_so: null, other_so: { count: 0, amount: 0 }, dropship: { so_count: 0, amount: 0 }, ghost: { count: 0, amount: null } },
    });

    expect(page.find('unbilled-empty-so')).not.toBeNull();
    expect(page.find('unbilled-dropship')).not.toBeNull();
    expect(page.find('receiving-empty')).not.toBeNull();
    expect(page.text('ghost-week')).toContain('No ghost usage candidates this week.');
  });

  it('shows only the readable rows of a part-withheld section', () => {
    const page = show({
      ...full,
      unbilled: { total: 800, top_so: null, other_so: null, dropship: null, ghost: { count: 2, amount: 800 } },
      margin_mtd: {
        revenue: null, cogs: null, margin: null, margin_pct: null, prev_month_pct: null,
        price_creep: { at_risk: 100, quote_count: 1, so_numbers: null },
      },
      pipeline: { quotes: { count: 1, amount: 100 }, booked: null, fulfilling: null, invoiced_week: 50 },
      deployments: [{ ...full.deployments![0], backordered: null }],
    });

    expect(page.find('unbilled-ghost')).not.toBeNull();
    expect(page.find('unbilled-empty-so')).toBeNull();
    expect(page.find('unbilled-dropship')).toBeNull();
    expect(page.text('margin-tile')).toContain('Margin at risk');
    expect(page.text('margin-tile')).toContain('1 quote(s) still at old cost');
    expect(page.text('margin-tile')).not.toContain('open SOs');
    expect(page.text('margin-tile')).not.toContain('COGS');
    expect(page.find('pipeline-quotes')).not.toBeNull();
    expect(page.find('pipeline-booked')).toBeNull();
    expect(page.find('all-sos-link')).toBeNull();
    expect(page.text('deployments')).toContain('1 staged');
    expect(page.text('deployments')).not.toContain('backordered');
  });
});
