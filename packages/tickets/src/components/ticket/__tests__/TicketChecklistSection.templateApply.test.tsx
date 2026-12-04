/* @vitest-environment jsdom */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string | Record<string, unknown>) => (typeof fallback === 'string' ? fallback : _key),
  }),
}));

const checklist = {
  addChecklistItem: vi.fn(),
  applyChecklistTemplate: vi.fn(),
  deleteChecklistItem: vi.fn(),
  getChecklistTemplatesForTicket: vi.fn(async () => []),
  getTicketChecklistItems: vi.fn(async () => []),
  reorderChecklistItems: vi.fn(),
  setChecklistItemCompleted: vi.fn(),
  updateChecklistItem: vi.fn(),
};
vi.mock('../TicketDataSourceContext', () => ({
  useTicketDataSource: () => ({ checklist }),
  useTicketScreenReadOnly: () => false,
}));

import TicketChecklistSection from '../TicketChecklistSection';

function renderSection(canApplyTemplates?: boolean) {
  render(
    <TicketChecklistSection
      id="checklist"
      ticketId="ticket-1"
      initialItems={[{
        checklist_item_id: 'item-1', ticket_id: 'ticket-1', item_name: 'Reboot', completed: false,
        is_required: false, order_number: 1,
      } as never]}
      {...(canApplyTemplates === undefined ? {} : { canApplyTemplates })}
    />,
  );
}

describe('TicketChecklistSection template apply gate', () => {
  it('offers the Apply template picker by default', () => {
    renderSection();
    expect(document.getElementById('checklist-apply-template-btn')).not.toBeNull();
  });

  it('omits the Apply template picker for a viewer who may not apply templates, and still lets them add items', () => {
    renderSection(false);
    expect(document.getElementById('checklist-apply-template-btn')).toBeNull();
    expect(screen.getByText('Reboot')).toBeTruthy();
    expect(document.getElementById('checklist-add-item-input')).not.toBeNull();
  });
});
