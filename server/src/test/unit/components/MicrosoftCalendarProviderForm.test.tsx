/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { screen, waitFor, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom';
import { MicrosoftCalendarProviderForm } from '@alga-psa/ee-calendar/components/calendar/MicrosoftCalendarProviderForm';
import { MICROSOFT_CALENDAR_OAUTH_SCOPES } from '@alga-psa/shared/services/email/microsoftGraphEndpoints';
import { renderWithProviders } from '../../utils/testWrapper';

vi.mock('@alga-psa/ee-calendar/actions', () => ({
  initiateCalendarOAuth: vi.fn(),
  createCalendarProvider: vi.fn(),
  updateCalendarProvider: vi.fn(),
}));
vi.mock('@alga-psa/ee-calendar/lib/actions/integrations/calendarSetupActions', () => ({
  getMicrosoftCalendarSetupStatus: vi.fn(),
}));
// The host (integrations) injects the consent-link action as a prop.
const getMicrosoftEmailAdminConsentUrl = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/ui/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));

import { initiateCalendarOAuth, createCalendarProvider } from '@alga-psa/ee-calendar/actions';
import { PROVIDER_SETUP_ENTRY_PATH } from '@alga-psa/types';
import { getMicrosoftCalendarSetupStatus } from '@alga-psa/ee-calendar/lib/actions/integrations/calendarSetupActions';

const REDIRECT_URI = 'https://psa.example.test/api/auth/microsoft/calendar/callback';
const PROVIDERS_URL = '/msp/settings?tab=integrations&category=providers&provider=microsoft';

function setStatus(status: Record<string, unknown>) {
  vi.mocked(getMicrosoftCalendarSetupStatus).mockResolvedValue({ success: true, redirectUri: REDIRECT_URI, ...status } as any);
}

describe('MicrosoftCalendarProviderForm', () => {
  const assign = vi.fn();

  /** Clicks Connect with a fake popup so callback messages can come from it. */
  async function connectWithPopup() {
    const popup = { closed: false, close: vi.fn() } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);
    vi.mocked(createCalendarProvider).mockResolvedValue({ success: true, provider: { id: 'prov-1' } } as any);
    vi.mocked(initiateCalendarOAuth).mockResolvedValue({ success: true, authUrl: 'https://login.example/authorize', state: 's' } as any);
    await userEvent.click(document.getElementById('microsoft-authorize-button')!);
    await waitFor(() => expect(window.open).toHaveBeenCalled());
    return popup;
  }

  function postFromPopup(popup: Window, data: Record<string, unknown>, origin = 'http://localhost:3000') {
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, origin, source: popup as any }));
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: 'http://localhost:3000', href: 'http://localhost:3000', assign },
      writable: true,
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the redirect URI before Connect and copies it', async () => {
    setStatus({ ready: true, state: 'ready' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);

    await waitFor(() => expect(screen.getByText(REDIRECT_URI)).toBeInTheDocument());
    await userEvent.click(document.getElementById('microsoft-calendar-redirect-uri-copy')!);
    expect(writeText).toHaveBeenCalledWith(REDIRECT_URI);
    expect(document.getElementById('microsoft-authorize-button')).toBeEnabled();
  });

  it('lists exactly the Calendar scopes, with no Mail.Read, and notes tenancy', async () => {
    setStatus({ ready: true, state: 'ready' });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);

    const list = await waitFor(() => {
      const el = document.getElementById('microsoft-calendar-scopes');
      expect(el).not.toBeNull();
      return el!;
    });
    const shown = Array.from(list.querySelectorAll('li')).map((li) => li.textContent);
    expect(shown).toEqual(MICROSOFT_CALENDAR_OAUTH_SCOPES.map((s) => s.replace('https://graph.microsoft.com/', '')));
    expect(shown).toContain('Calendars.ReadWrite');
    expect(list.textContent).not.toContain('Mail.Read');
    expect(screen.getByText(/single-tenant or multitenant/i)).toBeInTheDocument();
  });

  it('links to the Microsoft profile section of Providers, not the Providers root', async () => {
    setStatus({ ready: true, state: 'ready' });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);

    await waitFor(() => expect(document.getElementById('microsoft-calendar-setup-providers-link')).not.toBeNull());
    await userEvent.click(document.getElementById('microsoft-calendar-setup-providers-link')!);
    expect(assign).toHaveBeenCalledWith(PROVIDERS_URL);
  });

  it('shows the admin-consent-pending state when the callback reports it, and keeps Connect available', async () => {
    setStatus({ ready: true, state: 'ready', canManageProviderSettings: true });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    expect(screen.queryByText('Administrator approval is pending.')).toBeNull();

    const popup = await connectWithPopup();
    postFromPopup(popup, {
      type: 'oauth-callback', provider: 'microsoft', resource: 'calendar', success: false,
      error: 'pending_admin_consent', errorDescription: 'Microsoft needs a Microsoft 365 administrator to approve this app',
    });

    await waitFor(() => expect(screen.getByText('Administrator approval is pending.')).toBeInTheDocument());
    // Distinct from the generic callback failure and the not-configured alert.
    expect(screen.queryByText(/needs a Microsoft 365 administrator/)).toBeNull();
    expect(screen.queryByText('Microsoft provider settings are not configured.')).toBeNull();
    // The user can retry once an admin approves.
    expect(document.getElementById('microsoft-authorize-button')).toBeEnabled();
    await userEvent.click(document.getElementById('microsoft-calendar-admin-consent-providers-link')!);
    expect(assign).toHaveBeenCalledWith(PROVIDERS_URL);
  });

  it('shows other callback failures as a plain error, not the pending state', async () => {
    setStatus({ ready: true, state: 'ready' });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    const popup = await connectWithPopup();
    postFromPopup(popup, { type: 'oauth-callback', provider: 'microsoft', resource: 'calendar', success: false, error: 'token_exchange_failed', errorDescription: 'Boom' });
    await waitFor(() => expect(screen.getByText('Boom')).toBeInTheDocument());
    expect(screen.queryByText('Administrator approval is pending.')).toBeNull();
  });

  it('ignores callback messages that did not come from the popup it opened or from another origin', async () => {
    setStatus({ ready: true, state: 'ready' });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    const popup = await connectWithPopup();
    const data = { type: 'oauth-callback', provider: 'microsoft', resource: 'calendar', success: false, error: 'x', errorDescription: 'Spoofed' };
    // Another window (no/foreign source) on the right origin.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, origin: 'http://localhost:3000', source: window as any }));
    });
    // The popup itself, but from the wrong origin.
    postFromPopup(popup, data, 'https://evil.example');
    expect(screen.queryByText('Spoofed')).toBeNull();
  });

  it('accepts a success message from its popup and reuses the provider ID it carries', async () => {
    setStatus({ ready: true, state: 'ready' });
    const onSuccess = vi.fn();
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" onSuccess={onSuccess} />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    const popup = await connectWithPopup();
    const data = { type: 'oauth-callback', provider: 'microsoft', resource: 'calendar', success: true, providerId: 'prov-from-callback' };

    postFromPopup(popup, data, 'https://evil.example');
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data, origin: 'http://localhost:3000', source: window as any }));
    });
    expect(onSuccess).not.toHaveBeenCalled();

    postFromPopup(popup, data);
    expect(onSuccess).toHaveBeenCalledTimes(1);

    await userEvent.click(document.getElementById('microsoft-authorize-button')!);
    await waitFor(() => expect(initiateCalendarOAuth).toHaveBeenLastCalledWith(
      expect.objectContaining({ calendarProviderId: 'prov-from-callback' }),
    ));
  });

  it('keeps the not-configured alert, pointing at the Microsoft section', async () => {
    setStatus({ ready: false, state: 'not_configured', reasonCode: 'binding_not_configured' });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);

    await waitFor(() => expect(screen.getByText('Microsoft provider settings are not configured.')).toBeInTheDocument());
    await userEvent.click(document.getElementById('configure-microsoft-calendar-providers-link')!);
    expect(assign).toHaveBeenCalledWith(PROVIDER_SETUP_ENTRY_PATH);
    expect(document.getElementById('microsoft-authorize-button')).toBeDisabled();
    // No supplied-app offer unless the deployment offers it.
    expect(document.getElementById('microsoft-calendar-supplied-app-offer')).toBeNull();
  });

  it('T007: not-configured state describes the supplied-app path when it is offered', async () => {
    setStatus({ ready: false, state: 'not_configured', reasonCode: 'binding_not_configured', platformOffered: true });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(document.getElementById('microsoft-calendar-supplied-app-offer')).not.toBeNull());
    expect(document.getElementById('microsoft-calendar-supplied-app-offer')!.textContent).toMatch(/application AlgaPSA supplies/);
    expect(document.getElementById('microsoft-calendar-redirect-uri')).toBeNull();
    expect(document.getElementById('microsoft-calendar-scopes')).toBeNull();
    expect(screen.queryByText(/In your Microsoft Entra app registration/)).toBeNull();
  });

  it('T007: not-configured without the supplied app offered still shows the Entra instructions', async () => {
    setStatus({ ready: false, state: 'not_configured', reasonCode: 'binding_not_configured', platformOffered: false });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(screen.getByText(/In your Microsoft Entra app registration/)).toBeInTheDocument());
    expect(document.getElementById('microsoft-calendar-redirect-uri')).not.toBeNull();
    expect(document.getElementById('microsoft-calendar-supplied-app-offer')).toBeNull();
  });

  it('T007: supplied-app ready state hides the Entra instructions and shows supplied-app copy', async () => {
    setStatus({ ready: true, state: 'ready', source: 'platform', platformOffered: true, profileId: 'p1' });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(screen.getByText(/Microsoft application supplied by AlgaPSA/)).toBeInTheDocument());
    expect(screen.getByText(/asked to sign in/)).toBeInTheDocument();
    expect(screen.getByText('Before you connect')).toBeInTheDocument();
    expect(screen.queryByText(/Entra app registration/)).toBeNull();
    expect(document.getElementById('microsoft-calendar-redirect-uri')).toBeNull();
    expect(document.getElementById('microsoft-calendar-scopes')).toBeNull();
    expect(document.getElementById('microsoft-authorize-button')).toBeEnabled();
  });

  it('T007: tenant-owned ready state still shows the Entra instructions', async () => {
    setStatus({ ready: true, state: 'ready', source: 'tenant_app', platformOffered: true });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(screen.getByText(/In your Microsoft Entra app registration/)).toBeInTheDocument());
    expect(document.getElementById('microsoft-calendar-scopes')).not.toBeNull();
  });

  /** The callback's admin-consent result, sent by the popup Connect opened. */
  async function consentFailure() {
    const popup = await connectWithPopup();
    postFromPopup(popup, {
      type: 'oauth-callback', provider: 'microsoft', resource: 'calendar', success: false,
      error: 'pending_admin_consent', errorDescription: 'x',
    });
  }

  it('T010: admin-approval error shows the message and the consent link to a user who can manage provider settings', async () => {
    setStatus({ ready: true, state: 'ready', source: 'platform', profileId: 'p1', canManageProviderSettings: true });
    getMicrosoftEmailAdminConsentUrl.mockResolvedValue({ success: true, url: 'https://login.microsoftonline.com/x/adminconsent' } as any);
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" getAdminConsentUrl={getMicrosoftEmailAdminConsentUrl} />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    await consentFailure();
    const open = vi.fn().mockReturnValue({ focus: vi.fn() });
    Object.defineProperty(window, 'open', { configurable: true, value: open });

    await waitFor(() => expect(screen.getByText(/administrator for your organization must approve calendar access/)).toBeInTheDocument());
    await userEvent.click(document.getElementById('microsoft-calendar-admin-consent-approve')!);
    expect(getMicrosoftEmailAdminConsentUrl).toHaveBeenCalledWith({ profileId: 'p1' });
    expect(open).toHaveBeenCalledWith('https://login.microsoftonline.com/x/adminconsent', expect.any(String), expect.any(String));
  });

  it('T010: shows the link error and opens nothing when the approval link cannot be created', async () => {
    setStatus({ ready: true, state: 'ready', source: 'platform', profileId: 'p1', canManageProviderSettings: true });
    getMicrosoftEmailAdminConsentUrl.mockResolvedValue({ success: false } as any);
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" getAdminConsentUrl={getMicrosoftEmailAdminConsentUrl} />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    await consentFailure();
    const open = vi.fn();
    Object.defineProperty(window, 'open', { configurable: true, value: open });

    await waitFor(() => expect(screen.getByText(/administrator for your organization must approve calendar access/)).toBeInTheDocument());
    await userEvent.click(document.getElementById('microsoft-calendar-admin-consent-approve')!);
    expect(getMicrosoftEmailAdminConsentUrl).toHaveBeenCalledWith({ profileId: 'p1' });
    await waitFor(() => {
      const alert = document.getElementById('microsoft-calendar-admin-consent-link-error');
      expect(alert).not.toBeNull();
      expect(alert!.textContent).toContain('Could not create the Microsoft approval link.');
    });
    expect(open).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it('T010: a user without provider settings permission sees the message but no consent link', async () => {
    setStatus({ ready: true, state: 'ready', source: 'platform', profileId: 'p1', canManageProviderSettings: false });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" getAdminConsentUrl={getMicrosoftEmailAdminConsentUrl} />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    await consentFailure();

    await waitFor(() => expect(screen.getByText(/administrator for your organization must approve calendar access/)).toBeInTheDocument());
    expect(document.getElementById('microsoft-calendar-admin-consent-approve')).toBeNull();
    expect(document.getElementById('microsoft-calendar-admin-consent-providers-link')).toBeNull();
    expect(getMicrosoftEmailAdminConsentUrl).not.toHaveBeenCalled();
  });

  it('hides the consent link, without crashing, when the host supplies no consent action', async () => {
    setStatus({ ready: true, state: 'ready', source: 'platform', profileId: 'p1', canManageProviderSettings: true });
    renderWithProviders(<MicrosoftCalendarProviderForm tenant="t1" />);
    await waitFor(() => expect(document.getElementById('microsoft-authorize-button')).toBeEnabled());
    await consentFailure();

    await waitFor(() => expect(screen.getByText(/administrator for your organization must approve calendar access/)).toBeInTheDocument());
    expect(document.getElementById('microsoft-calendar-admin-consent-approve')).toBeNull();
  });
});
