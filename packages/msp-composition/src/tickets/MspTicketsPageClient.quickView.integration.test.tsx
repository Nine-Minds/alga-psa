// @vitest-environment jsdom
import React, { useEffect } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  loadClient: vi.fn(),
  updateClient: vi.fn(),
  loadLocations: vi.fn(),
  mutateLocation: vi.fn(),
}));

vi.mock('@alga-psa/projects/actions', () => ({
  getProjectClientQuickView: (...args: any[]) => actions.loadClient(...args),
  getProjectClientLocationsQuickView: (...args: any[]) => actions.loadLocations(...args),
  updateProjectClientQuickView: (...args: any[]) => actions.updateClient(...args),
  updateProjectClientLocationQuickView: vi.fn(),
  mutateProjectClientLocationQuickView: (...args: any[]) => actions.mutateLocation(...args),
}));
vi.mock('@alga-psa/sla/actions/slaActions', () => ({ getSlaPolicies: vi.fn(async () => []) }));
vi.mock('@alga-psa/tickets/components/TicketingDashboardContainer', () => ({
  default: function TicketDashboardHarness(props: any) {
    const [drawer, setDrawer] = React.useState<React.ReactNode>(null);
    return <><button onClick={() => setDrawer(props.renderClientDetails({ id: 'reflection-client-details', clientId: 'client-selected-by-ticket' }))}>Open ticket client</button>{drawer}</>;
  },
}));
vi.mock('@alga-psa/clients/components/clients/ClientQuickView', async () => {
  const context = await import('@alga-psa/clients/context/ClientCrossFeatureContext');
  return {
    default: function QuickViewProbe({ id, clientId }: { id: string; clientId: string }) {
      const callbacks = context.useClientCrossFeature();
      const [access, setAccess] = React.useState<any>(null);
      useEffect(() => {
        void callbacks.loadClientQuickView?.(clientId, undefined).then((client: any) => setAccess(client?.quickViewAccess));
      }, [callbacks.loadClientQuickView, clientId]);
      return <section data-testid="quick-view" data-reflection-id={id} data-client-id={clientId}>
        <output>{JSON.stringify(access)}</output>
        <button onClick={() => callbacks.updateClientQuickView?.(clientId, { client_name: 'Authorized edit' }, undefined)}>Save client</button>
        <button onClick={() => callbacks.loadClientQuickViewLocations?.(clientId, undefined)}>Load locations</button>
        <button onClick={() => callbacks.mutateClientQuickViewLocation?.(clientId, { kind: 'setDefault', locationId: 'loc-1' }, undefined)}>Set default location</button>
      </section>;
    },
  };
});
vi.mock('@alga-psa/clients/components/contacts/ContactDetailsView', () => ({ default: () => null }));

import MspTicketsPageClient from './MspTicketsPageClient';

describe('MSP tickets client drawer integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.loadClient.mockResolvedValue({ client_id: 'client-selected-by-ticket', client_name: 'Authorized client', quickViewAccess: {
      redactedFields: [], canUpdate: true, canDelete: true, canManageLocations: true, canCreateTicket: true,
    } });
    actions.updateClient.mockResolvedValue({ client_id: 'client-selected-by-ticket' });
    actions.loadLocations.mockResolvedValue([]);
    actions.mutateLocation.mockResolvedValue(undefined);
  });
  afterEach(() => cleanup());

  it('forwards the clicked client ID to secure hydration and keeps authorized workflows wired', async () => {
    render(<MspTicketsPageClient {...({} as any)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open ticket client' }));

    const quickView = await screen.findByTestId('quick-view');
    expect(quickView.getAttribute('data-reflection-id')).toBe('reflection-client-details');
    expect(quickView.getAttribute('data-client-id')).toBe('client-selected-by-ticket');
    await waitFor(() => expect(actions.loadClient).toHaveBeenCalledWith('client-selected-by-ticket', undefined));
    expect(screen.getByText(/"canUpdate":true/)).toBeTruthy();
    expect(screen.getByText(/"canManageLocations":true/)).toBeTruthy();
    expect(screen.getByText(/"canCreateTicket":true/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save client' }));
    fireEvent.click(screen.getByRole('button', { name: 'Load locations' }));
    fireEvent.click(screen.getByRole('button', { name: 'Set default location' }));
    await waitFor(() => {
      expect(actions.updateClient).toHaveBeenCalledWith('client-selected-by-ticket', { client_name: 'Authorized edit' }, undefined);
      expect(actions.loadLocations).toHaveBeenCalledWith('client-selected-by-ticket', undefined);
      expect(actions.mutateLocation).toHaveBeenCalledWith('client-selected-by-ticket', { kind: 'setDefault', locationId: 'loc-1' }, undefined);
    });
  });
});
