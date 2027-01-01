/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import '@testing-library/jest-dom';
import { ImapProviderForm } from '@alga-psa/integrations/components';
import { renderWithProviders } from '../../utils/testWrapper';

// Mock server actions (single factory: repeated vi.mock calls for the same
// module override each other, so all exports must live in one mock).
vi.mock('@alga-psa/integrations/actions', () => ({
  createEmailProvider: vi.fn(),
  updateEmailProvider: vi.fn(),
  upsertEmailProvider: vi.fn(),
  getInboundTicketDefaults: vi.fn().mockResolvedValue({ defaults: [] }),
  initiateEmailOAuth: vi.fn().mockResolvedValue({ success: false, error: 'not used in unit tests' }),
}));

import * as emailProviderActions from '@alga-psa/integrations/actions';

const pausedImapProvider = {
  id: 'paused-imap-1',
  tenant: 'test-tenant-123',
  providerType: 'imap' as const,
  providerName: 'Paused IMAP',
  mailbox: 'paused@example.com',
  isActive: true,
  status: 'error' as const,
  inboundPausedAt: '2026-08-16T00:00:00.000Z',
  inboundPauseReason: 'auth_failure' as const,
  imapConfig: {
    email_provider_id: 'paused-imap-1',
    tenant: 'test-tenant-123',
    host: 'imap.example.com',
    port: 993,
    secure: true,
    allow_starttls: false,
    auth_type: 'password' as const,
    username: 'paused',
    folder_filters: ['INBOX'],
    auto_process_emails: true,
    max_emails_per_sync: 5,
    created_at: '2026-08-15T00:00:00.000Z',
    updated_at: '2026-08-15T00:00:00.000Z',
  },
  createdAt: '2026-08-15T00:00:00.000Z',
  updatedAt: '2026-08-15T00:00:00.000Z',
};

describe('ImapProviderForm', () => {
  const mockOnSuccess = vi.fn();
  const mockOnCancel = vi.fn();

  const defaultProps = {
    tenant: 'test-tenant-123',
    onSuccess: mockOnSuccess,
    onCancel: mockOnCancel,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Mock window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: 'http://localhost:3000',
        href: 'http://localhost:3000',
      },
      writable: true,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('should render form fields in edit mode', () => {
    renderWithProviders(<ImapProviderForm {...defaultProps} provider={pausedImapProvider as any} />);

    expect(screen.getByDisplayValue('Paused IMAP')).toBeInTheDocument();
    expect(screen.getByDisplayValue('paused@example.com')).toBeInTheDocument();
    expect(screen.getByDisplayValue('imap.example.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /update provider/i })).toBeInTheDocument();
  });

  it.each([
    ['connected', 'Connected'],
    ['reauthorization_required', 'Reauthorization required'],
  ] as const)('shows the safe OAuth status %s without token fields', (status, label) => {
    const provider = {
      ...pausedImapProvider,
      imapConfig: {
        ...pausedImapProvider.imapConfig,
        auth_type: 'oauth2' as const,
        oauth_authorization_status: status,
      },
    };

    renderWithProviders(<ImapProviderForm {...defaultProps} provider={provider as any} />);

    expect(screen.getByText(label)).toBeInTheDocument();
    expect(provider.imapConfig).not.toHaveProperty('refresh_token');
    expect(provider.imapConfig).not.toHaveProperty('access_token');
    expect(provider.imapConfig).not.toHaveProperty('oauth_client_secret');
  });

  it('should pass the fresh provider through on a successful reconnect save', async () => {
    vi.mocked(emailProviderActions.updateEmailProvider).mockResolvedValueOnce({
      provider: {
        ...pausedImapProvider,
        status: 'connected',
        inboundPausedAt: null,
        inboundPauseReason: null,
      },
    } as any);

    const user = userEvent.setup();
    renderWithProviders(<ImapProviderForm {...defaultProps} provider={pausedImapProvider as any} />);

    await user.click(screen.getByRole('button', { name: /update provider/i }));

    await waitFor(() => {
      expect(emailProviderActions.updateEmailProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockOnSuccess).toHaveBeenCalledTimes(1);
    expect(mockOnSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'paused-imap-1', inboundPausedAt: null })
    );
  });

  it('surfaces setupError in the form and does not report success when reconnect recovery fails', async () => {
    // The Reconnect drawer's save (skipAutomation=true) on an auth-paused
    // provider: the credentials were persisted but recovery refused them, so
    // the action returns setupError AND the still-paused provider. The form
    // must keep the drawer open with the error shown and never call
    // onSuccess — the parent only re-renders the pause banner from the
    // provider delivered on success.
    vi.mocked(emailProviderActions.updateEmailProvider).mockResolvedValueOnce({
      provider: { ...pausedImapProvider },
      setupError: 'Authentication failed',
    } as any);

    const user = userEvent.setup();
    renderWithProviders(<ImapProviderForm {...defaultProps} provider={pausedImapProvider as any} />);

    await user.click(screen.getByRole('button', { name: /update provider/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Provider saved but setup incomplete: Authentication failed/)
      ).toBeInTheDocument();
    });

    expect(mockOnSuccess).not.toHaveBeenCalled();
  });

  describe('trusted authserv-ids', () => {
    const withTrusted = (ids: string[]) => ({
      ...pausedImapProvider,
      imapConfig: { ...pausedImapProvider.imapConfig, trusted_authserv_ids: ids },
    });

    it('loads the saved list and explains what empty means', () => {
      renderWithProviders(<ImapProviderForm {...defaultProps} provider={withTrusted(['mx.corp.example', 'mx2.corp.example']) as any} />);
      expect(screen.getByLabelText(/Trusted Authentication-Results servers/i)).toHaveValue('mx.corp.example, mx2.corp.example');
      expect(screen.getByText(/Leave empty and Authentication-Results headers on this mailbox are not trusted/)).toBeInTheDocument();
      expect(screen.getByText(/only DKIM-verified contact replies are credited, and internal-user attribution stays off/)).toBeInTheDocument();
      expect(screen.getByText(/strips or overrides inbound Authentication-Results headers/)).toBeInTheDocument();
    });

    it('submits the saved list unchanged when the field is not touched', async () => {
      vi.mocked(emailProviderActions.updateEmailProvider).mockResolvedValueOnce({ provider: pausedImapProvider } as any);
      const user = userEvent.setup();
      renderWithProviders(<ImapProviderForm {...defaultProps} provider={withTrusted(['mx.corp.example']) as any} />);
      await user.click(screen.getByRole('button', { name: /update provider/i }));
      await waitFor(() => expect(emailProviderActions.updateEmailProvider).toHaveBeenCalledTimes(1));
      expect(vi.mocked(emailProviderActions.updateEmailProvider).mock.calls[0][1].imapConfig.trusted_authserv_ids).toEqual(['mx.corp.example']);
    });

    it('submits an edited list and an explicitly cleared list', async () => {
      vi.mocked(emailProviderActions.updateEmailProvider).mockResolvedValue({ provider: pausedImapProvider } as any);
      const user = userEvent.setup();
      renderWithProviders(<ImapProviderForm {...defaultProps} provider={withTrusted(['mx.corp.example']) as any} />);
      const field = screen.getByLabelText(/Trusted Authentication-Results servers/i);
      await user.clear(field);
      await user.type(field, 'MX.New.Example, mail.new.example');
      await user.click(screen.getByRole('button', { name: /update provider/i }));
      await waitFor(() => expect(emailProviderActions.updateEmailProvider).toHaveBeenCalledTimes(1));
      expect(vi.mocked(emailProviderActions.updateEmailProvider).mock.calls[0][1].imapConfig.trusted_authserv_ids)
        .toEqual(['MX.New.Example', 'mail.new.example']);

      await user.clear(field);
      await user.click(screen.getByRole('button', { name: /update provider/i }));
      await waitFor(() => expect(emailProviderActions.updateEmailProvider).toHaveBeenCalledTimes(2));
      expect(vi.mocked(emailProviderActions.updateEmailProvider).mock.calls[1][1].imapConfig.trusted_authserv_ids).toEqual([]);
    });

    it('blocks submit on an implausible authserv-id', async () => {
      const user = userEvent.setup();
      renderWithProviders(<ImapProviderForm {...defaultProps} provider={withTrusted([]) as any} />);
      await user.type(screen.getByLabelText(/Trusted Authentication-Results servers/i), 'mx.example; dkim=pass');
      await user.click(screen.getByRole('button', { name: /update provider/i }));
      expect(await screen.findByText(/single token with no spaces/)).toBeInTheDocument();
      expect(emailProviderActions.updateEmailProvider).not.toHaveBeenCalled();
    });
  });
});
