// @vitest-environment jsdom

import React from 'react';
import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { IHourBlockAllocation } from '@alga-psa/types';

const mocks = vi.hoisted(() => ({ getHourBlockDetail: vi.fn() }));

vi.mock('@alga-psa/billing/actions/hourBlockActions', () => ({ getHourBlockDetail: mocks.getHourBlockDetail }));
vi.mock('@alga-psa/ui/components/Drawer', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? React.createElement('div', null, children) : null,
  DrawerHeader: ({ title }: { title: React.ReactNode }) => React.createElement('h3', null, title),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => String(opts?.defaultValue ?? key) }),
  useFormatters: () => ({ locale: 'en', formatNumber: String }),
}));
vi.mock('@alga-psa/ui/lib/dateFormat/useDateFormat', () => ({ useDateFormat: () => ({ datePattern: 'yyyy-MM-dd' }) }));

import HourBlockDetailDrawer, { burnLinkLabel } from '@alga-psa/billing/components/hour-blocks/HourBlockDetailDrawer';

// burnLinkLabel builds the burn-history row label from the allocation joins.
// The translation stub returns the key plus the interpolation values so the
// tests assert the exact branching (number vs title vs fallback) without an
// i18n runtime.

const t = vi.fn((key: string, opts: Record<string, unknown> = {}) =>
  JSON.stringify({ key, number: opts.number, title: opts.title }),
) as unknown as ReturnType<typeof import('@alga-psa/ui/lib/i18n/client').useTranslation>['t'];

function allocation(overrides: Partial<IHourBlockAllocation>): IHourBlockAllocation {
  return {
    tenant: 'tenant-1',
    allocation_id: 'alloc-1',
    block_id: 'block-1',
    time_entry_id: 'entry-1',
    minutes: 180,
    created_at: '2026-06-22T16:27:00Z',
    ...overrides,
  };
}

describe('burnLinkLabel', () => {
  it('labels ticket burns with number and title', () => {
    expect(
      burnLinkLabel(t, allocation({ work_item_type: 'ticket', work_item_id: 't-1', ticket_number: 'TIC32036', work_item_title: 'Email not arriving' })),
    ).toBe(JSON.stringify({ key: 'detail.burnTicketLinkWithTitle', number: 'TIC32036', title: 'Email not arriving' }));
  });

  it('uses the ticket number when its title join is missing', () => {
    expect(
      burnLinkLabel(t, allocation({ work_item_type: 'ticket', work_item_id: 't-1', ticket_number: 'TIC1' })),
    ).toBe(JSON.stringify({ key: 'detail.burnTicketLink', number: 'TIC1' }));
  });

  it('uses the ticket number when its title is blank', () => {
    expect(
      burnLinkLabel(t, allocation({ work_item_type: 'ticket', work_item_id: 't-1', ticket_number: 'TIC1', work_item_title: '  ' })),
    ).toBe(JSON.stringify({ key: 'detail.burnTicketLink', number: 'TIC1' }));
  });

  it('falls back to a plain ticket label when the number join is missing', () => {
    expect(
      burnLinkLabel(t, allocation({ work_item_type: 'ticket', work_item_id: 't-1', ticket_number: null })),
    ).toBe(JSON.stringify({ key: 'detail.burnTicketLinkUntitled' }));
  });

  it('labels project task burns from the task name', () => {
    expect(
      burnLinkLabel(t, allocation({ work_item_type: 'project_task', work_item_id: 'pt-1', work_item_title: 'Swap switch' })),
    ).toBe(JSON.stringify({ key: 'detail.burnTaskLink', title: 'Swap switch' }));
  });

  it('falls back to a generic task label when the name join is missing', () => {
    expect(
      burnLinkLabel(t, allocation({ work_item_type: 'project_task', work_item_id: 'pt-1' })),
    ).toBe(JSON.stringify({ key: 'detail.burnTaskLinkUntitled' }));
  });

  it('returns null for other work item types so the row keeps the hours-only display', () => {
    expect(burnLinkLabel(t, allocation({ work_item_type: 'ad_hoc', work_item_id: 'x' }))).toBeNull();
    expect(burnLinkLabel(t, allocation({}))).toBeNull();
  });
});

describe('HourBlockDetailDrawer burn history links', () => {
  it('gives each ticket link its own id keyed by the allocation', async () => {
    mocks.getHourBlockDetail.mockResolvedValue({
      block: { block_id: 'block-1', status: 'active', service_id: 'svc-1', total_minutes: 600, remaining_minutes: 240 },
      scopes: [],
      allocations: [
        allocation({ allocation_id: 'alloc-1', work_item_type: 'ticket', work_item_id: 'ticket-1', ticket_number: 'TIC1' }),
        allocation({ allocation_id: 'alloc-2', work_item_type: 'ticket', work_item_id: 'ticket-2', ticket_number: 'TIC2' }),
      ],
      audit: [],
    });

    const { container } = render(
      React.createElement(HourBlockDetailDrawer, { block: { block_id: 'block-1' } as never, onClose: () => {} }),
    );

    await waitFor(() => expect(container.querySelectorAll('a[href^="/msp/tickets/"]')).toHaveLength(2));
    const ids = Array.from(container.querySelectorAll('a[href^="/msp/tickets/"]'), (link) => link.id);
    expect(ids).toEqual(['hour-block-burn-ticket-link-alloc-1', 'hour-block-burn-ticket-link-alloc-2']);
  });
});