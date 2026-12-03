import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IContactGroup } from '@alga-psa/types';
import { ContactGroupTicketInfo } from './ContactGroupTicketInfo';

vi.mock('@alga-psa/ui/components/CallLink', () => ({
  CallLink: ({ id, phoneNumber }: { id: string; phoneNumber: string }) => <a id={id}>{phoneNumber}</a>,
}));

vi.mock('@alga-psa/ui/components/ContactGroupAvatar', () => ({
  default: ({ groupName }: { groupName: string }) => <span aria-hidden="true">{groupName}</span>,
}));

const group: IContactGroup = {
  tenant: 'tenant-1',
  group_id: 'group-1',
  client_id: 'client-1',
  name: 'Support Team',
  description: null,
  created_by: null,
  is_inactive: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  members: [
    {
      contact_name_id: 'contact-1',
      full_name: 'Dorothy Gale',
      email: 'dorothy@example.com',
      phone_numbers: [
        {
          contact_phone_number_id: 'phone-1',
          phone_number: '555-0101',
          normalized_phone_number: '5550101',
          canonical_type: null,
          custom_type: null,
          is_default: false,
          display_order: 0,
        },
        {
          contact_phone_number_id: 'phone-2',
          phone_number: '555-0102',
          normalized_phone_number: '5550102',
          canonical_type: null,
          custom_type: null,
          is_default: true,
          display_order: 1,
        },
      ],
      is_inactive: false,
      added_at: '2026-01-01T00:00:00Z',
    },
    {
      contact_name_id: 'contact-2',
      full_name: 'Glinda Good',
      email: 'glinda@example.com',
      phone_numbers: [],
      is_inactive: true,
      added_at: '2026-01-02T00:00:00Z',
    },
  ],
};

describe('ContactGroupTicketInfo', () => {
  it('shows each member email and primary phone, and opens the group quick view', () => {
    const onOpen = vi.fn();
    render(
      <ContactGroupTicketInfo
        id="ticket-customer-group"
        groupId="group-1"
        group={group}
        ticketId="ticket-1"
        onOpen={onOpen}
        fallbackName="Group assigned"
      />,
    );

    expect(screen.getByText('dorothy@example.com')).toBeInTheDocument();
    expect(screen.getByText('555-0102')).toBeInTheDocument();
    expect(screen.queryByText('555-0101')).toBeNull();
    expect(screen.getByText('glinda@example.com')).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Support Team' }));
    expect(onOpen).toHaveBeenCalledWith('group-1');
  });
});
