/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../public/locales/en/msp/profile.json';

const actions = vi.hoisted(() => ({
  adminListMcpConnections: vi.fn(),
  adminDisconnectMcpConnection: vi.fn(),
}));

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/lib/actions/mcpConnectionActions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string, options: Record<string, unknown> = {}) => {
    const text = key.split('.').reduce<any>((node, part) => node?.[part], en) ?? options.defaultValue ?? key;
    return String(text).replace(/{{(\w+)}}/g, (_match, name) => String(options[name]));
  };
  return { ...(await importOriginal<any>()), useTranslation: () => ({ t }) };
});

import { actionError, permissionError } from '@alga-psa/ui/lib/errorHandling';
import AdminMcpConnections from './AdminMcpConnections';

const ada = {
  grantId: 'grant-ada', ownerUserId: 'ada', ownerName: 'Ada Lovelace', ownerEmail: 'ada@example.com', ownerInactive: false,
  clientId: 'https://claude.example.org/client.json', clientName: 'Claude', clientHost: 'claude.example.org',
  connectedAt: '2026-04-03T12:00:00.000Z', lastActiveAt: '2026-05-06T12:00:00.000Z',
};
const grace = {
  ...ada, grantId: 'grant-grace', ownerUserId: 'grace', ownerName: 'Grace Hopper', ownerEmail: 'grace@example.com', ownerInactive: true,
  clientId: 'https://unnamed.example.net/client.json', clientName: null, clientHost: 'unnamed.example.net', lastActiveAt: null,
};
const orphan = { ...ada, grantId: 'grant-orphan', ownerName: null, ownerEmail: null };

const rowOf = (grantId: string) => document.getElementById(`admin-mcp-disconnect-${grantId}`)?.closest('tr') ?? null;

async function show(connections: unknown) {
  actions.adminListMcpConnections.mockResolvedValue(connections);
  render(<AdminMcpConnections />);
  await waitFor(() => expect(actions.adminListMcpConnections).toHaveBeenCalled());
  return userEvent.setup();
}

async function openConfirmation(user: ReturnType<typeof userEvent.setup>, grantId: string) {
  await waitFor(() => expect(rowOf(grantId)).not.toBeNull());
  await user.click(within(rowOf(grantId)!).getByRole('button', { name: 'Disconnect' }));
  return screen.findByRole('dialog');
}

describe('AdminMcpConnections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('shows whose app it is, its host and its dates', async () => {
    await show([ada, grace, orphan]);
    await waitFor(() => expect(rowOf('grant-ada')).not.toBeNull());

    const adaRow = within(rowOf('grant-ada')!);
    for (const text of ['Ada Lovelace', 'ada@example.com', 'Claude', 'claude.example.org']) {
      expect(adaRow.getByText(text)).toBeInTheDocument();
    }
    expect(rowOf('grant-ada')).toHaveTextContent(/2026/);
    expect(adaRow.queryByText('Inactive')).toBeNull();

    const graceRow = within(rowOf('grant-grace')!);
    expect(graceRow.getByText('Inactive')).toBeInTheDocument();
    expect(graceRow.getAllByText('unnamed.example.net')).toHaveLength(2); // the host stands in for the missing app name
    expect(graceRow.getByText('Never')).toBeInTheDocument();

    expect(within(rowOf('grant-orphan')!).getByText('Unknown owner')).toBeInTheDocument();
    expect(screen.getByText('Last active (approx.)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View MCP subscriptions' }))
      .toHaveAttribute('href', '/msp/security-settings?tab=webhooks&owner=mcp');
  });

  it.each([
    ['grace hop', 'grant-grace'],
    ['ADA@', 'grant-ada'],
    ['claude', 'grant-ada'],
    ['unnamed.example', 'grant-grace'],
  ])('finds "%s" by owner or app', async (term, found) => {
    const user = await show([ada, grace]);
    await waitFor(() => expect(rowOf('grant-ada')).not.toBeNull());
    await user.type(screen.getByPlaceholderText('Search by owner or app'), term);
    await waitFor(() => expect([ada, grace].map((c) => c.grantId).filter(rowOf)).toEqual([found]));
  });

  it('disconnects only after a confirmation that names the owner, then loads the list again', async () => {
    const user = await show([ada, grace]);
    const dialog = await openConfirmation(user, 'grant-ada');
    expect(dialog).toHaveTextContent(/"Claude".*Ada Lovelace.*event subscriptions are deleted too/);
    expect(actions.adminDisconnectMcpConnection).not.toHaveBeenCalled();

    actions.adminDisconnectMcpConnection.mockResolvedValue({ disconnected: true });
    actions.adminListMcpConnections.mockResolvedValue([grace]);
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(rowOf('grant-ada')).toBeNull());
    expect(actions.adminDisconnectMcpConnection.mock.calls).toEqual([['grant-ada']]);
    expect(rowOf('grant-grace')).not.toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says so when someone else disconnected the app first, and drops the row', async () => {
    const user = await show([ada, grace]);
    const dialog = await openConfirmation(user, 'grant-ada');
    actions.adminDisconnectMcpConnection.mockResolvedValue(actionError('Connection not found.'));
    actions.adminListMcpConnections.mockResolvedValue([grace]);
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByText('Connection not found.')).toBeInTheDocument();
    expect(rowOf('grant-ada')).toBeNull();
  });

  it('shows a refusal instead of a list', async () => {
    await show(permissionError('Permission denied: Admin access required'));
    expect(await screen.findByText('Permission denied: Admin access required')).toBeInTheDocument();
    expect(screen.queryByText('No connected clients.')).toBeNull();
  });

  it('says when nobody has connected an app', async () => {
    await show([]);
    expect(await screen.findByText('No connected clients.')).toBeInTheDocument();
  });
});
