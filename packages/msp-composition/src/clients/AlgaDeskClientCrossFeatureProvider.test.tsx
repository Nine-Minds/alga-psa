// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useClientCrossFeature } from '@alga-psa/clients/context/ClientCrossFeatureContext';

const hoisted = vi.hoisted(() => ({
  quickAddProps: [] as Array<Record<string, unknown>>,
  hourBlocksProps: [] as Array<Record<string, unknown>>,
  clientTicketsProps: [] as Array<Record<string, unknown>>,
  contactTicketsProps: [] as Array<Record<string, unknown>>,
  recurringTicketsProps: [] as Array<Record<string, unknown>>,
  openTicketDetails: vi.fn(),
  getTicketFormOptions: vi.fn(),
}));

vi.mock('@alga-psa/projects/actions/projectActions', () => ({
  getProjectClientQuickViewTags: vi.fn(async () => []),
  getProjectClientQuickView: vi.fn(),
  getProjectClientLocationsQuickView: vi.fn(),
  updateProjectClientQuickView: vi.fn(),
  updateProjectClientLocationQuickView: vi.fn(),
  mutateProjectClientLocationQuickView: vi.fn(),
}));

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  getTicketFormOptions: hoisted.getTicketFormOptions,
}));

vi.mock('./useTicketDetailsDrawer', () => ({
  useTicketDetailsDrawer: () => hoisted.openTicketDetails,
}));

vi.mock('@alga-psa/tickets/components/QuickAddTicket', () => ({
  QuickAddTicket: (props: Record<string, unknown>) => {
    hoisted.quickAddProps.push(props);
    return <div data-testid="algadesk-quick-add-ticket">QuickAdd: {String(props.id)}</div>;
  },
}));

vi.mock('@alga-psa/billing/components/hour-blocks/HourBlocksSection', () => ({
  default: (props: Record<string, unknown>) => {
    hoisted.hourBlocksProps.push(props);
    return <div data-testid="algadesk-hour-blocks">HourBlocks: {String(props.clientId)}</div>;
  },
}));

vi.mock('./MspClientTickets', () => ({
  default: (props: Record<string, unknown>) => {
    hoisted.clientTicketsProps.push(props);
    return <div data-testid="algadesk-client-tickets">ClientTickets: {String(props.clientId)}</div>;
  },
}));

vi.mock('./MspContactTickets', () => ({
  default: (props: Record<string, unknown>) => {
    hoisted.contactTicketsProps.push(props);
    return <div data-testid="algadesk-contact-tickets">ContactTickets: {String(props.contactId)}</div>;
  },
}));

vi.mock('../tickets/MspRecurringTickets', () => ({
  MspRecurringTicketsClientSection: (props: Record<string, unknown>) => {
    hoisted.recurringTicketsProps.push(props);
    return <div data-testid="algadesk-recurring-tickets">Recurring: {String(props.clientId)}</div>;
  },
}));

import { AlgaDeskClientCrossFeatureProvider } from './AlgaDeskClientCrossFeatureProvider';

function Consumer() {
  const ctx = useClientCrossFeature();
  return (
    <div>
      {ctx.renderQuickAddTicket({
        id: 'qa-1',
        open: true,
        onOpenChange: () => {},
        onTicketAdded: () => {},
        prefilledClient: { id: 'client-1', name: 'Acme' },
      })}
      {ctx.renderHourBlocks?.({ clientId: 'client-1', currencyCode: 'USD' })}
      {ctx.renderClientTickets({ clientId: 'client-1', clientName: 'Acme' })}
      {ctx.renderContactTickets({ contactId: 'contact-1', contactName: 'Ada', clientId: 'client-1' })}
      {ctx.renderClientRecurringTickets?.({ clientId: 'client-1' })}
      <div data-testid="noop-survey">{ctx.renderSurveySummaryCard({ summary: null })}</div>
      <div data-testid="noop-assets">{ctx.renderClientAssets({ clientId: 'client-1' })}</div>
      <div data-testid="noop-wizard">{ctx.renderContractWizard?.({ open: true, onOpenChange: () => {}, onComplete: () => {}, clientId: 'client-1' })}</div>
      <div data-testid="noop-quick-contract">{ctx.renderContractQuickAdd?.({ open: true, onOpenChange: () => {}, onSaved: () => {}, clientId: 'client-1' })}</div>
    </div>
  );
}

describe('AlgaDeskClientCrossFeatureProvider', () => {
  beforeEach(() => {
    hoisted.quickAddProps.length = 0;
    hoisted.hourBlocksProps.length = 0;
    hoisted.clientTicketsProps.length = 0;
    hoisted.contactTicketsProps.length = 0;
    hoisted.recurringTicketsProps.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('lazily resolves AlgaDesk slots with forwarded props and keeps non-AlgaDesk slots inert', async () => {
    render(
      <AlgaDeskClientCrossFeatureProvider>
        <Consumer />
      </AlgaDeskClientCrossFeatureProvider>,
    );

    expect(await screen.findByTestId('algadesk-quick-add-ticket')).toHaveTextContent('QuickAdd: qa-1');
    expect(await screen.findByTestId('algadesk-hour-blocks')).toHaveTextContent('HourBlocks: client-1');
    expect(await screen.findByTestId('algadesk-client-tickets')).toHaveTextContent('ClientTickets: client-1');
    expect(await screen.findByTestId('algadesk-contact-tickets')).toHaveTextContent('ContactTickets: contact-1');
    expect(await screen.findByTestId('algadesk-recurring-tickets')).toHaveTextContent('Recurring: client-1');

    expect(hoisted.quickAddProps[0]).toMatchObject({
      id: 'qa-1',
      open: true,
      prefilledClient: { id: 'client-1', name: 'Acme' },
      isAlgaDeskMode: true,
    });
    expect(hoisted.hourBlocksProps[0]).toMatchObject({ clientId: 'client-1', currencyCode: 'USD' });
    expect(hoisted.clientTicketsProps[0]).toMatchObject({ clientId: 'client-1', clientName: 'Acme' });
    expect(hoisted.contactTicketsProps[0]).toMatchObject({ contactId: 'contact-1', contactName: 'Ada', clientId: 'client-1' });
    expect(hoisted.recurringTicketsProps[0]).toMatchObject({ clientId: 'client-1', isAlgaDeskMode: true });

    expect(screen.getByTestId('noop-survey')).toBeEmptyDOMElement();
    expect(screen.getByTestId('noop-assets')).toBeEmptyDOMElement();
    expect(screen.getByTestId('noop-wizard')).toBeEmptyDOMElement();
    expect(screen.getByTestId('noop-quick-contract')).toBeEmptyDOMElement();
  });
});
