/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CallLinkProvider } from '@alga-psa/ui/components/CallLink';
import { getTicketBillingRollup } from '../../../actions/ticketBentoActions';
import { BillingSummary, CallsEmailsTile } from './dataTiles';

const interactions = [
  {
    interactionId: 'interaction-1',
    title: 'Discussed the outage',
    typeName: 'Call',
    interactionDate: '2026-08-26T14:00:00.000Z',
    durationMinutes: 10,
    actorDisplayName: 'Agent Smith',
  },
];

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useFormatters: () => ({ locale: 'en-US' }),
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('../../../actions/ticketBentoActions', () => ({
  getTicketInteractions: vi.fn(async () => interactions),
  getTicketScheduleEntries: vi.fn(async () => []),
  getTicketBillingRollup: vi.fn(async () => null),
  getTicketAppointmentRequests: vi.fn(async () => []),
}));

describe('CallsEmailsTile ticket actions', () => {
  it('offers Zoom Phone alone and records the originating ticket', async () => {
    const record = vi.fn();
    render(
      <CallLinkProvider teamsCallEnabled={false} zoomPhoneConnected recordCallIntent={record}>
        <CallsEmailsTile id="zoom-tile" ticketId="ticket-1" callPhoneNumber="+1 555 123 4567" />
      </CallLinkProvider>,
    );
    await screen.findByText('Discussed the outage');
    const link = document.getElementById('zoom-tile-call-zoom-phone')!;
    expect(link).toHaveAttribute('href', 'zoomphonecall://+15551234567');
    link.addEventListener('click', event => event.preventDefault());
    fireEvent.click(link);
    expect(record).toHaveBeenCalledWith({ provider: 'zoom-phone', ticketId: 'ticket-1', phoneNumber: '+15551234567' });
  });

  it('shows Call for connected Teams Phone and opens an interaction row', async () => {
    const onInteractionClick = vi.fn();
    const { rerender } = render(
      <CallLinkProvider teamsCallEnabled teamsPhoneConnected={false}>
        <CallsEmailsTile
          id="calls-emails"
          ticketId="ticket-1"
          callPhoneNumber="+15551234567"
          onInteractionClick={onInteractionClick}
        />
      </CallLinkProvider>,
    );

    await screen.findByText('Discussed the outage');
    expect(screen.queryByText('Call')).toBeNull();

    rerender(
      <CallLinkProvider teamsCallEnabled teamsPhoneConnected>
        <CallsEmailsTile
          id="calls-emails"
          ticketId="ticket-1"
          callPhoneNumber="+15551234567"
          onInteractionClick={onInteractionClick}
        />
      </CallLinkProvider>,
    );

    const call = await screen.findByText('Call');
    expect(call.closest('a')).toHaveAttribute('href', expect.stringContaining('teams.microsoft.com/l/call'));

    const interactionButton = document.getElementById('calls-emails-row-interaction-1-open');
    expect(interactionButton).not.toBeNull();
    if (interactionButton) fireEvent.click(interactionButton);
    await waitFor(() => expect(onInteractionClick).toHaveBeenCalledWith('interaction-1'));
  });

});

describe('BillingSummary time coverage', () => {
  it.each([
    { contractName: 'Fixed services', hasTimeCoverage: false },
    { contractName: null, hasTimeCoverage: true },
  ])('renders coverage independently of the contract name ($hasTimeCoverage)', async ({ contractName, hasTimeCoverage }) => {
    vi.mocked(getTicketBillingRollup).mockResolvedValueOnce({
      entryCount: 1,
      totalMinutes: 30,
      billableMinutes: 30,
      uninvoicedBillableMinutes: 30,
      contractName,
      hasTimeCoverage,
    });
    render(<BillingSummary id="ticket-billing" ticketId="ticket-1" />);

    await screen.findByText('Billable');
    if (contractName) expect(screen.getByText(contractName)).toBeInTheDocument();
    else expect(screen.queryByText('Contract')).not.toBeInTheDocument();
    expect(Boolean(screen.queryByText('Covered by contract'))).toBe(hasTimeCoverage);
  });
});
