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
  placeYeastar: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast: hoisted.toast }) }));

vi.mock('@alga-psa/integrations/actions/integrations/telephonyActions', () => ({
  getTelephonyCallLinkState: hoisted.getState,
  createTelephonyCallIntent: hoisted.createIntent,
  placeYeastarCall: hoisted.placeYeastar,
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

  it('tells the technician when a call will not be filed on the ticket', async () => {
    let links!: ReturnType<typeof useCallLinkContext>;
    const Capture = () => { links = useCallLinkContext(); return null; };
    const titles = () => hoisted.toast.mock.calls.map(([{ title }]) => title);
    const show = async (teamsPhoneConnected: boolean) => {
      hoisted.toast.mockReset();
      hoisted.getState.mockResolvedValue({ success: true, teamsIntegrationActive: true, teamsPhoneConnected });
      const view = render(<MspCallLinkProvider><Capture /></MspCallLinkProvider>);
      await waitFor(() => expect(links.teamsCallEnabled).toBe(true));
      return view;
    };
    const target = { ticketId: 'ticket', phoneNumber: '+15551234567' };
    const notice = 'This call will not be added to the ticket';

    const view = await show(true);
    hoisted.createIntent.mockResolvedValue({ success: true });
    await links.recordCallIntent!(target);
    expect(titles()).toEqual([]);
    hoisted.createIntent.mockResolvedValue({ success: false, otherClient: true });
    await links.recordCallIntent!(target);
    expect(hoisted.toast).toHaveBeenLastCalledWith({ title: notice, description: 'The number belongs to another client.' });
    hoisted.createIntent.mockRejectedValue(new Error('offline'));
    await links.recordCallIntent!({ ...target, provider: 'zoom-phone' });
    expect(titles()).toEqual([notice, notice]);

    hoisted.toast.mockReset();
    hoisted.placeYeastar.mockResolvedValue({ success: true, notFiled: true });
    await links.placeYeastarCall!(target);
    expect(titles()).toEqual(['Dialing from your Yeastar extension', notice]);
    view.unmount();

    // Teams without Teams Phone never files calls, so there is nothing to warn about.
    await show(false);
    hoisted.createIntent.mockResolvedValue({ success: false });
    await links.recordCallIntent!(target);
    expect(titles()).toEqual([]);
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
