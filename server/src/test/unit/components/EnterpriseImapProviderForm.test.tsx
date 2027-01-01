/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom';
import { ImapProviderForm } from '../../../../../ee/server/src/components/ImapProviderForm';

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? ({
    'imapForm.oauth.connected': 'Connected',
    'imapForm.oauth.notConnected': 'Not connected',
  } as Record<string, string>)[key] ?? key }),
}));
const updateEmailProvider = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/integrations/actions/email-actions/emailProviderActions', () => ({
  createEmailProvider: vi.fn(), updateEmailProvider,
}));
vi.mock('@alga-psa/integrations/actions/email-actions/inboundTicketDefaultsActions', () => ({
  getInboundTicketDefaults: vi.fn().mockResolvedValue({ defaults: [] }),
}));
afterEach(cleanup);

describe('Enterprise IMAP OAuth status with redacted credentials', () => {
  it.each([
    ['connected', 'Connected'],
    ['reauthorization_required', 'Reauthorization required'],
    ['not_connected', 'Not connected'],
  ])('renders %s from safe server metadata', (status, label) => {
    render(<ImapProviderForm tenant="tenant" onSuccess={vi.fn()} onCancel={vi.fn()} provider={{
      id: 'provider', tenant: 'tenant', providerType: 'imap', providerName: 'Review mailbox',
      mailbox: 'review@example.test', isActive: false,
      imapConfig: { host: 'imap.example.test', port: 993, secure: true, username: 'review',
        auth_type: 'oauth2', oauth_authorization_status: status, folder_filters: [] },
    } as any} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });
});

const submitButton = () => document.querySelector('button[type="submit"]') as HTMLButtonElement;

describe('Enterprise IMAP trusted authserv-ids', () => {
  const provider = (ids: string[]) => ({
    id: 'provider', tenant: 'tenant', providerType: 'imap', providerName: 'Review mailbox',
    mailbox: 'review@example.test', isActive: true,
    imapConfig: { host: 'imap.example.test', port: 993, secure: true, allow_starttls: false, username: 'review',
      auth_type: 'password', folder_filters: [], trusted_authserv_ids: ids },
  } as any);

  it('loads the saved list, shows the help, submits it, and submits [] once cleared', async () => {
    updateEmailProvider.mockResolvedValue({ provider: provider([]) });
    const user = userEvent.setup();
    render(<ImapProviderForm tenant="tenant" onSuccess={vi.fn()} onCancel={vi.fn()} provider={provider(['mx.corp.example'])} />);
    const field = screen.getByLabelText(/Trusted Authentication-Results servers/i);
    expect(field).toHaveValue('mx.corp.example');
    expect(screen.getByText(/Leave empty and Authentication-Results headers on this mailbox are not trusted/)).toBeInTheDocument();

    await user.click(submitButton());
    await waitFor(() => expect(updateEmailProvider).toHaveBeenCalledTimes(1));
    expect(updateEmailProvider.mock.calls[0][1].imapConfig.trusted_authserv_ids).toEqual(['mx.corp.example']);

    await user.clear(field);
    await user.click(submitButton());
    await waitFor(() => expect(updateEmailProvider).toHaveBeenCalledTimes(2));
    expect(updateEmailProvider.mock.calls[1][1].imapConfig.trusted_authserv_ids).toEqual([]);
  });
});
