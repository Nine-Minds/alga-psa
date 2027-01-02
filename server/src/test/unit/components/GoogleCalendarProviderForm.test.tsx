/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { screen, waitFor, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom';
import { GoogleCalendarProviderForm } from '@alga-psa/ee-calendar/components/calendar/GoogleCalendarProviderForm';
import { renderWithProviders } from '../../utils/testWrapper';

vi.mock('@alga-psa/ee-calendar/actions', () => ({
  initiateCalendarOAuth: vi.fn(),
  createCalendarProvider: vi.fn(),
  updateCalendarProvider: vi.fn(),
}));
vi.mock('@alga-psa/ee-calendar/lib/actions/integrations/calendarSetupActions', () => ({
  getGoogleCalendarSetupStatus: vi.fn(),
}));

import { initiateCalendarOAuth, createCalendarProvider } from '@alga-psa/ee-calendar/actions';
import { getGoogleCalendarSetupStatus } from '@alga-psa/ee-calendar/lib/actions/integrations/calendarSetupActions';

const ORIGIN = 'http://localhost:3000';

describe('GoogleCalendarProviderForm callback messages', () => {
  const popup = { closed: false, close: vi.fn() } as unknown as Window;
  const onSuccess = vi.fn();
  const success = { type: 'oauth-callback', provider: 'google', resource: 'calendar', success: true, providerId: 'prov-from-callback' };

  function post(data: Record<string, unknown>, origin: string, source: unknown) {
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, origin, source: source as any }));
    });
  }

  async function connect() {
    renderWithProviders(<GoogleCalendarProviderForm tenant="t1" onSuccess={onSuccess} />);
    // The setup status loads asynchronously; Connect fails until it has.
    await waitFor(() => expect(getGoogleCalendarSetupStatus).toHaveBeenCalled());
    await act(async () => undefined);
    await userEvent.click(document.getElementById('google-authorize-button')!);
    await waitFor(() => expect(window.open).toHaveBeenCalled());
  }

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: ORIGIN, href: ORIGIN, assign: vi.fn() },
      writable: true,
    });
    vi.spyOn(window, 'open').mockReturnValue(popup);
    vi.mocked(getGoogleCalendarSetupStatus).mockResolvedValue({
      success: true,
      config: { calendarClientId: 'id', calendarClientSecretMasked: '****' },
    } as any);
    vi.mocked(createCalendarProvider).mockResolvedValue({ success: true, provider: { id: 'prov-1' } } as any);
    vi.mocked(initiateCalendarOAuth).mockResolvedValue({ success: true, authUrl: 'https://login.example/a', state: 's' } as any);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('ignores a message from the wrong origin or the wrong window', async () => {
    await connect();
    post(success, 'https://evil.example', popup);
    post(success, ORIGIN, window);
    post({ ...success, success: false, errorDescription: 'Spoofed' }, ORIGIN, window);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.queryByText('Spoofed')).toBeNull();
  });

  it('accepts a message from its popup and reuses the provider ID it carries', async () => {
    await connect();
    post(success, ORIGIN, popup);
    expect(onSuccess).toHaveBeenCalledTimes(1);

    await userEvent.click(document.getElementById('google-authorize-button')!);
    await waitFor(() => expect(initiateCalendarOAuth).toHaveBeenLastCalledWith(
      expect.objectContaining({ calendarProviderId: 'prov-from-callback' }),
    ));
  });
});
