/**
 * @vitest-environment jsdom
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TELEPHONY_CONNECTION_CHANGED, useCallLinkContext } from '@alga-psa/ui/components/CallLink';
import { MspCallLinkProvider } from '@/components/layout/MspCallLinkProvider';

const hoisted = vi.hoisted(() => ({
  getState: vi.fn(),
  createIntent: vi.fn(),
  isEnterprise: true,
}));

vi.mock('@alga-psa/integrations/actions/integrations/telephonyActions', () => ({
  getTelephonyCallLinkState: hoisted.getState,
  createTelephonyCallIntent: hoisted.createIntent,
}));

vi.mock('@alga-psa/core/features', () => ({
  get isEnterprise() {
    return hoisted.isEnterprise;
  },
}));

function StateProbe() {
  const state = useCallLinkContext();
  return (
    <div>
      <span>{state.zoomPhoneConnected ? 'zoom-connected' : 'zoom-disconnected'}</span>
      <span>{state.teamsCallEnabled ? 'teams-active' : 'teams-inactive'}</span>
      <span>{state.teamsPhoneConnected ? 'phone-connected' : 'phone-disconnected'}</span>
    </div>
  );
}

describe('MspCallLinkProvider', () => {
  beforeEach(() => {
    hoisted.getState.mockReset();
    hoisted.createIntent.mockReset();
    hoisted.isEnterprise = true;
  });

  it('uses active integration/provider state on Enterprise', async () => {
    hoisted.getState.mockResolvedValue({
      success: true,
      teamsIntegrationActive: true,
      teamsPhoneConnected: false,
    });

    render(
      <MspCallLinkProvider>
        <StateProbe />
      </MspCallLinkProvider>,
    );

    await waitFor(() => expect(screen.getByText('teams-active')).toBeTruthy());
    expect(screen.getByText('phone-disconnected')).toBeTruthy();
    expect(hoisted.getState).toHaveBeenCalledTimes(1);
  });

  it('refreshes Zoom links on connect and disconnect without remounting', async () => {
    hoisted.getState.mockResolvedValue({ success: true, zoomPhoneConnected: false });
    render(<MspCallLinkProvider><StateProbe /></MspCallLinkProvider>);
    for (const connected of [true, false]) {
      hoisted.getState.mockResolvedValue({ success: true, zoomPhoneConnected: connected });
      window.dispatchEvent(new Event(TELEPHONY_CONNECTION_CHANGED));
      expect(await screen.findByText(connected ? 'zoom-connected' : 'zoom-disconnected')).toBeTruthy();
    }
  });

  it('does not read integration state on CE', async () => {
    hoisted.isEnterprise = false;

    render(
      <MspCallLinkProvider>
        <StateProbe />
      </MspCallLinkProvider>,
    );

    expect(screen.getByText('teams-inactive')).toBeTruthy();
    expect(screen.getByText('phone-disconnected')).toBeTruthy();
    await Promise.resolve();
    expect(hoisted.getState).not.toHaveBeenCalled();
  });

  it('uses the shell seed without a browser call, and asks only when the seed is missing', async () => {
    const seed = Promise.resolve({ success: true as const, teamsIntegrationActive: true, teamsPhoneConnected: false });
    const { unmount } = render(
      <MspCallLinkProvider initialState={seed as never}>
        <StateProbe />
      </MspCallLinkProvider>,
    );
    await waitFor(() => expect(screen.getByText('teams-active')).toBeTruthy());
    expect(hoisted.getState).not.toHaveBeenCalled();
    unmount();

    hoisted.getState.mockResolvedValue({ success: true, teamsIntegrationActive: true, teamsPhoneConnected: true });
    render(
      <MspCallLinkProvider initialState={Promise.resolve(null)}>
        <StateProbe />
      </MspCallLinkProvider>,
    );
    await waitFor(() => expect(screen.getByText('phone-connected')).toBeTruthy());
    expect(hoisted.getState).toHaveBeenCalledTimes(1);
  });
});
