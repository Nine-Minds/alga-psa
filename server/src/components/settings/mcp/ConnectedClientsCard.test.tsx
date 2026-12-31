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
  return { ...(await importOriginal<any>()), useTranslation: () => ({ t }) };
});

import ConnectedClientsCard from './ConnectedClientsCard';

const serverUrl = 'https://psa.example.com/api/mcp';

describe('ConnectedClientsCard server address', () => {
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

  it('shows the error and no address when loading fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ error: 'nope' }, { status: 500 }));
    render(<ConnectedClientsCard />);
    expect(await screen.findByText('Failed to load connections.')).toBeInTheDocument();
    expect(document.getElementById('mcp-server-url-copy')).toBeNull();
  });
});
