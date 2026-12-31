/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  listOwnMcpSubscriptions: vi.fn(),
  pauseOwnMcpSubscription: vi.fn(),
  deleteOwnMcpSubscription: vi.fn(),
}));
vi.mock('@/lib/actions/mcpSubscriptionActions', () => actions);
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string) => key;
  return { ...(await importOriginal<any>()), useTranslation: () => ({ t }) };
});

import McpOwnSubscriptions from './McpOwnSubscriptions';

const row = (webhookId: string, over = {}) => ({
  webhookId, eventName: 'ticket.created', url: `https://client.example.org/${webhookId}`, connectionName: 'Claude',
  expiresAt: '2999-01-01T00:00:00.000Z', isActive: true, ...over,
});
const byId = (id: string) => document.getElementById(id);

describe('McpOwnSubscriptions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actions.pauseOwnMcpSubscription.mockResolvedValue({ paused: true });
    actions.deleteOwnMcpSubscription.mockResolvedValue({ deleted: true });
  });

  it('shows nothing without subscriptions', async () => {
    actions.listOwnMcpSubscriptions.mockResolvedValue([]);
    const { container } = render(<McpOwnSubscriptions />);
    await waitFor(() => expect(actions.listOwnMcpSubscriptions).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each subscription with its state and offers pause only while it is active', async () => {
    actions.listOwnMcpSubscriptions.mockResolvedValue([
      row('a'), row('b', { isActive: false }), row('c', { expiresAt: '2020-01-01T00:00:00.000Z' }),
    ]);
    render(<McpOwnSubscriptions />);
    expect(await screen.findByText('https://client.example.org/a')).toBeInTheDocument();
    for (const status of ['active', 'paused', 'expired']) {
      expect(screen.getByText(`mcpServer.subscriptions.status.${status}`)).toBeInTheDocument();
    }
    expect(byId('mcp-subscription-pause-a')).toBeInTheDocument();
    expect(byId('mcp-subscription-pause-b')).not.toBeInTheDocument();
    expect(byId('mcp-subscription-pause-c')).not.toBeInTheDocument();
    for (const id of ['a', 'b', 'c']) expect(byId(`mcp-subscription-stop-${id}`)).toBeInTheDocument();
  });

  it('pauses at once and stops only after a confirmation', async () => {
    actions.listOwnMcpSubscriptions.mockResolvedValue([row('a')]);
    const onChanged = vi.fn();
    const user = userEvent.setup();
    render(<McpOwnSubscriptions onChanged={onChanged} />);
    await waitFor(() => expect(byId('mcp-subscription-pause-a')).toBeInTheDocument());

    await user.click(byId('mcp-subscription-pause-a')!);
    expect(actions.pauseOwnMcpSubscription).toHaveBeenCalledWith('a');
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

    await user.click(byId('mcp-subscription-stop-a')!);
    expect(actions.deleteOwnMcpSubscription).not.toHaveBeenCalled();
    actions.listOwnMcpSubscriptions.mockResolvedValue([]);
    await user.click(await screen.findByRole('button', { name: 'mcpServer.subscriptions.stopDialog.confirm' }));
    expect(actions.deleteOwnMcpSubscription).toHaveBeenCalledWith('a');
    await waitFor(() => expect(byId('mcp-own-subscriptions')).not.toBeInTheDocument());
  });
});
