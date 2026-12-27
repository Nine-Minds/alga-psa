// @vitest-environment jsdom

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TicketStatsStrip } from '@alga-psa/tickets/components/TicketStatsStrip';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ formatNumber: (value: number) => String(value) }),
  useTranslation: () => ({
    t: (_key: string, fallback: string, vars?: Record<string, string>) =>
      fallback.replace(/{{(\w+)}}/g, (_, name) => vars?.[name] ?? ''),
  }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const stats = {
  asOf: '2026-10-25T12:00:00.000Z',
  counts: { open: 12, unassigned: 3, slaAtRisk: 1, slaBreached: 2, awaitingCustomer: 0 },
};

it('selects and clears stats and retains a way to clear a collapsed selection', () => {
  const onSelect = vi.fn();
  const renderStrip = (active?: 'slaAtRisk') =>
    <TicketStatsStrip stats={stats} allowSla loading={false} active={active} onSelect={onSelect} />;
  const view = render(renderStrip());
  fireEvent.click(screen.getByRole('button', { name: 'SLA at risk 1' }));
  expect(onSelect).toHaveBeenLastCalledWith('slaAtRisk');
  view.rerender(renderStrip('slaAtRisk'));
  expect(screen.getByRole('button', { name: 'SLA at risk 1' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Ticket stats' }));
  expect(screen.queryByRole('button', { name: 'Open 12' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear SLA at risk filter' }));
  expect(onSelect).toHaveBeenLastCalledWith(undefined);

  view.unmount();
  render(renderStrip());
  expect(screen.getByRole('button', { name: 'Ticket stats' }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: 'Ticket stats' }));
  expect(screen.getByRole('button', { name: 'Awaiting customer 0' })).toBeTruthy();
});

it('only offers SLA shortcuts on products with SLA filters', () => {
  render(<TicketStatsStrip stats={stats} allowSla={false} loading={false} onSelect={vi.fn()} />);
  expect(screen.queryByRole('button', { name: /SLA/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Unassigned 3' })).toBeTruthy();
});
