/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const copyTextToClipboard = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const listOwnMcpSubscriptions = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/ui/lib/clipboard', () => ({ copyTextToClipboard }));
vi.mock('react-hot-toast', () => ({ toast }));
vi.mock('@/lib/actions/mcpSubscriptionActions', () => ({ listOwnMcpSubscriptions }));
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  const actual = await importOriginal<any>();
  // English defaults, or the real locale strings inside an I18nProvider.
  return {
    ...actual,
    useTranslation: (namespace: string) => (actual.useOptionalI18n() ? actual.useTranslation(namespace) : { t }),
  };
});

import { DateFormatProvider } from '@alga-psa/ui/lib/dateFormat/useDateFormat';
import { I18nProvider } from '@alga-psa/ui/lib/i18n/client';
import deCommon from '../../../../public/locales/de/common.json';
import deSettings from '../../../../public/locales/de/msp/settings.json';
import ConnectedClientsCard from './ConnectedClientsCard';

const serverUrl = 'https://psa.example.com/api/mcp';

describe('ConnectedClientsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listOwnMcpSubscriptions.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the address without connected clients and asks only the personal endpoint for it', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [], serverUrl }));
    render(<ConnectedClientsCard />);
    expect(await screen.findByText(serverUrl)).toBeInTheDocument();
    expect(screen.getByText('Add this address in your AI app to connect it.')).toBeInTheDocument();
    expect(screen.getByText('No connected clients.')).toBeInTheDocument();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/mcp/connections']);
  });

  it.each([
    [true, 'success', 'Address copied'],
    [false, 'error', 'The address could not be copied.'],
  ] as const)('copies the address and says how it went (%s)', async (copied, kind, message) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [], serverUrl }));
    copyTextToClipboard.mockResolvedValue(copied);
    render(<ConnectedClientsCard />);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Copy' }));
    expect(copyTextToClipboard).toHaveBeenCalledWith(serverUrl);
    await waitFor(() => expect(toast[kind]).toHaveBeenCalledWith(message));
  });

  it("writes the connection date in the app's language and date format, not the browser's", async () => {
    const connection = {
      grantId: 'grant-1',
      clientName: 'My client',
      clientId: 'https://client.example.org/id',
      consentedAt: '2026-04-03T12:00:00.000Z',
    };
    // The provider also asks for locale files; the strings here come from the preloaded ones.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      url === '/api/v1/mcp/connections'
        ? Response.json({ data: [connection], serverUrl })
        : new Response(null, { status: 404 }));
    render(
      <I18nProvider
        initialLocale="de"
        portal="msp"
        namespaces={['common', 'msp/settings']}
        preloadedResources={{ common: deCommon, 'msp/settings': deSettings }}
        renderFromSeed
      >
        <DateFormatProvider countryCode="DE">
          <ConnectedClientsCard />
        </DateFormatProvider>
      </I18nProvider>,
    );
    expect(await screen.findByText('client.example.org · verbunden am 03.04.2026')).toBeInTheDocument();
  });

  it('shows the error and no address when loading fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'nope' }, { status: 500 }));
    render(<ConnectedClientsCard />);
    expect(await screen.findByText('Failed to load connections.')).toBeInTheDocument();
    expect(document.getElementById('mcp-server-url-copy')).toBeNull();
  });
});
