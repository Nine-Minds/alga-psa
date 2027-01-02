/**
 * @vitest-environment jsdom
 *
 * Brand-new Gmail provider connected through the popup (CE form).
 *
 * The Google email callback stores tokens only when the signed state carries a
 * provider record id, and the form no longer sends tokens in its save payload.
 * This pins the sequence that makes that safe for a provider that does not
 * exist yet: the form saves the provider first, starts OAuth with that id, and
 * after the status-only popup message re-saves the same mailbox without tokens
 * (the server keeps the callback's tokens; see persistGoogleConfig COALESCE).
 */
import React from 'react';
import { screen, waitFor, cleanup, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom';
import { GmailProviderForm } from '@alga-psa/integrations/components';
import { renderWithProviders } from '../../utils/testWrapper';

vi.mock('@alga-psa/integrations/actions', () => ({
  createEmailProvider: vi.fn(),
  updateEmailProvider: vi.fn(),
  upsertEmailProvider: vi.fn(),
  getInboundTicketDefaults: vi.fn().mockResolvedValue({ defaults: [] }),
  initiateEmailOAuth: vi.fn(),
  getGoogleIntegrationStatus: vi.fn().mockResolvedValue({
    success: true,
    config: {
      gmailClientId: 'client-id',
      gmailClientSecretMasked: '****',
      projectId: 'test-project',
      hasServiceAccountKey: true,
    },
  }),
}));

import * as actions from '@alga-psa/integrations/actions';

const ORIGIN = 'http://localhost:3000';
const PROVIDER_ID = 'prov-new-1';

function providerResult(id: string, mailbox: string) {
  return {
    provider: {
      id,
      tenant: 'tenant-1',
      providerType: 'google',
      providerName: 'New Gmail',
      mailbox,
      isActive: true,
      status: 'connected',
      googleConfig: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  } as any;
}

describe('GmailProviderForm (CE): connecting a brand-new provider through the popup', () => {
  let popup: { closed: boolean; close: ReturnType<typeof vi.fn> };
  const onSuccess = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { origin: ORIGIN, href: `${ORIGIN}/msp/settings/email` },
    });
    popup = { closed: false, close: vi.fn(() => { popup.closed = true; }) };
    vi.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('saves the provider before OAuth, binds its id into the OAuth request, and re-saves the same mailbox without tokens', async () => {
    const mailbox = 'new.mailbox@example.com';
    vi.mocked(actions.upsertEmailProvider).mockResolvedValueOnce(providerResult(PROVIDER_ID, mailbox));
    vi.mocked(actions.initiateEmailOAuth).mockResolvedValueOnce({
      success: true,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=signed',
    } as any);
    vi.mocked(actions.createEmailProvider).mockResolvedValueOnce(providerResult(PROVIDER_ID, mailbox));

    const user = userEvent.setup();
    renderWithProviders(<GmailProviderForm tenant="tenant-1" onSuccess={onSuccess} onCancel={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('e.g., Support Gmail (internal)'), 'New Gmail');
    await user.type(screen.getByPlaceholderText('support@client.com'), mailbox);
    await waitFor(() => expect(document.querySelector('#gmail-oauth-btn')).not.toBeDisabled());
    await user.click(document.querySelector('#gmail-oauth-btn') as HTMLElement);

    await waitFor(() => expect(window.open).toHaveBeenCalledTimes(1));

    // 1. The provider row exists before OAuth starts ...
    expect(actions.upsertEmailProvider).toHaveBeenCalledTimes(1);
    const prePayload = vi.mocked(actions.upsertEmailProvider).mock.calls[0][0] as any;
    expect(prePayload.mailbox).toBe(mailbox);
    expect(prePayload.googleConfig).not.toHaveProperty('access_token');
    // 2. ... and its id is what the signed state is minted for.
    expect(actions.initiateEmailOAuth).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'google', providerId: PROVIDER_ID })
    );
    const upsertOrder = vi.mocked(actions.upsertEmailProvider).mock.invocationCallOrder[0];
    const initiateOrder = vi.mocked(actions.initiateEmailOAuth).mock.invocationCallOrder[0];
    expect(upsertOrder).toBeLessThan(initiateOrder);

    // 3. The callback posts a status-only message from the popup to the exact origin.
    await act(async () => {
      const evt = new MessageEvent('message', {
        origin: ORIGIN,
        data: { type: 'oauth-callback', provider: 'google', success: true, providerId: PROVIDER_ID },
      });
      Object.defineProperty(evt, 'source', { value: popup });
      window.dispatchEvent(evt);
    });

    // 4. The follow-up save targets the same mailbox and carries no tokens,
    //    so it can only keep (never overwrite) what the callback stored.
    await waitFor(() => expect(actions.createEmailProvider).toHaveBeenCalledTimes(1));
    const finalPayload = vi.mocked(actions.createEmailProvider).mock.calls[0][0] as any;
    expect(finalPayload.mailbox).toBe(mailbox);
    expect(finalPayload.googleConfig).not.toHaveProperty('access_token');
    expect(finalPayload.googleConfig).not.toHaveProperty('refresh_token');
    expect(finalPayload.googleConfig).not.toHaveProperty('token_expires_at');
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  });

  it('ignores a success message that does not come from its popup (no save, provider stays unconnected)', async () => {
    const mailbox = 'other.mailbox@example.com';
    vi.mocked(actions.upsertEmailProvider).mockResolvedValueOnce(providerResult(PROVIDER_ID, mailbox));
    vi.mocked(actions.initiateEmailOAuth).mockResolvedValueOnce({
      success: true,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=signed',
    } as any);

    const user = userEvent.setup();
    renderWithProviders(<GmailProviderForm tenant="tenant-1" onSuccess={onSuccess} onCancel={vi.fn()} />);
    await user.type(screen.getByPlaceholderText('e.g., Support Gmail (internal)'), 'New Gmail');
    await user.type(screen.getByPlaceholderText('support@client.com'), mailbox);
    await waitFor(() => expect(document.querySelector('#gmail-oauth-btn')).not.toBeDisabled());
    await user.click(document.querySelector('#gmail-oauth-btn') as HTMLElement);
    await waitFor(() => expect(window.open).toHaveBeenCalledTimes(1));

    await act(async () => {
      const evt = new MessageEvent('message', {
        origin: 'https://attacker.example',
        data: { type: 'oauth-callback', provider: 'google', success: true, providerId: PROVIDER_ID },
      });
      Object.defineProperty(evt, 'source', { value: popup });
      window.dispatchEvent(evt);
    });

    await new Promise((r) => setTimeout(r, 50));
    expect(actions.createEmailProvider).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('shows the reason the server refused to start OAuth, and opens no popup', async () => {
    const reason = 'Gmail can only be connected from https://psa.example.com. Open the application at that address and try again.';
    vi.mocked(actions.upsertEmailProvider).mockResolvedValueOnce(providerResult(PROVIDER_ID, 'a@example.com'));
    vi.mocked(actions.initiateEmailOAuth).mockResolvedValueOnce({ success: false, error: reason } as any);

    const user = userEvent.setup();
    renderWithProviders(<GmailProviderForm tenant="tenant-1" onSuccess={onSuccess} onCancel={vi.fn()} />);
    await user.type(screen.getByPlaceholderText('e.g., Support Gmail (internal)'), 'New Gmail');
    await user.type(screen.getByPlaceholderText('support@client.com'), 'a@example.com');
    await waitFor(() => expect(document.querySelector('#gmail-oauth-btn')).not.toBeDisabled());
    await user.click(document.querySelector('#gmail-oauth-btn') as HTMLElement);

    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(window.open).not.toHaveBeenCalled();
  });
});
