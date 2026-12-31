/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEditionGateResponseBody } from '@/lib/editionGating/types';

const getWebhookStatsSnapshot = vi.hoisted(() => vi.fn());
vi.mock('@/lib/actions/webhookActions', () => ({ getWebhookStatsSnapshot }));
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string, options: Record<string, unknown> = {}) => (options.total === undefined ? key : `${key}:${options.total}`);
  return { ...(await importOriginal<any>()), useTranslation: () => ({ t }) };
});

import McpEventsCard from './McpEventsCard';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const byId = (id: string) => document.getElementById(id);

describe('McpEventsCard', () => {
  let enabled: boolean;
  let writes: unknown[];

  beforeEach(() => {
    enabled = false;
    writes = [];
    getWebhookStatsSnapshot.mockReset().mockResolvedValue({ total: 5, active: 3, autoDisabled: 0 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        enabled = body.enabled;
      }
      return json({ data: { enabled } });
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const switchOf = async () => {
    await waitFor(() => expect(byId('mcp-events-switch')).toBeInTheDocument());
    return byId('mcp-events-switch')!;
  };

  it('is off by default and turns on at once, showing the count and the link', async () => {
    const onSubscriptionsChanged = vi.fn();
    render(<McpEventsCard onSubscriptionsChanged={onSubscriptionsChanged} />);
    const control = await switchOf();
    expect(control).toHaveAttribute('aria-checked', 'false');
    expect(await screen.findByText('mcpServer.events.active:3')).toBeInTheDocument();
    expect(getWebhookStatsSnapshot).toHaveBeenCalledWith('mcp');
    expect(byId('mcp-events-view-subscriptions')).toHaveAttribute('href', '/msp/security-settings?tab=webhooks&owner=mcp');

    await userEvent.setup().click(control);
    await waitFor(() => expect(control).toHaveAttribute('aria-checked', 'true'));
    expect(writes).toEqual([{ enabled: true }]);
    expect(onSubscriptionsChanged).toHaveBeenCalledTimes(1);
  });

  it('asks before it turns off, and writes nothing when cancelled', async () => {
    enabled = true;
    const user = userEvent.setup();
    render(<McpEventsCard />);
    const control = await switchOf();

    await user.click(control);
    expect((await screen.findAllByText('mcpServer.events.disableDialog.message')).length).toBeGreaterThan(0);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByText('mcpServer.events.disableDialog.message')).not.toBeInTheDocument());
    expect(writes).toEqual([]);
    expect(control).toHaveAttribute('aria-checked', 'true');

    await user.click(control);
    await user.click(await screen.findByRole('button', { name: 'mcpServer.events.disableDialog.confirm' }));
    await waitFor(() => expect(writes).toEqual([{ enabled: false }]));
    await waitFor(() => expect(control).toHaveAttribute('aria-checked', 'false'));
  });

  it('keeps the stored state when the write fails', async () => {
    render(<McpEventsCard />);
    const control = await switchOf();
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(json({}, 500));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await userEvent.setup().click(control);
    expect(await screen.findByText('mcpServer.events.errors.save')).toBeInTheDocument();
    expect(control).toHaveAttribute('aria-checked', 'false');
  });

  it('shows nothing to a user who is not an admin', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(json({ error: 'Unauthorized' }, 401));
    const { container } = render(<McpEventsCard />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    expect(getWebhookStatsSnapshot).not.toHaveBeenCalled();
  });

  it('hands an edition gate to the page', async () => {
    const gate = createEditionGateResponseBody('mcp');
    vi.mocked(globalThis.fetch).mockResolvedValue(json(gate, 403));
    const onEditionGate = vi.fn();
    render(<McpEventsCard onEditionGate={onEditionGate} />);
    await waitFor(() => expect(onEditionGate).toHaveBeenCalledWith(expect.objectContaining(gate)));
  });
});
