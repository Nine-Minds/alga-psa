/** @vitest-environment jsdom */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import EventSubscriptions from '@/components/settings/mcp/EventSubscriptions';

afterEach(() => { vi.restoreAllMocks(); });

it('shows a delivery and lets the owner pause, resume and confirm stopping a subscription', async () => {
  const id = 'sub_' + 'a'.repeat(64);
  const subscription = {
    id, paused: false, name: 'ticket.created', owner_kind: 'api_key', connection_id: 'abc12345',
    filters: { board_id: 'board' }, expires_at: new Date(Date.now() + 3600000).toISOString(),
    recent: [{ updated_at: new Date().toISOString(), state: 'delivered', http_status: 200, attempts: 1 }],
  };
  const changes: unknown[] = [];
  let stopped = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('/api/v1/mcp/subscriptions');
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      changes.push(body);
      subscription.paused = body.action === 'pause';
      stopped = body.action === 'stop';
    }
    return new Response(JSON.stringify({ data: stopped ? [] : [subscription] }));
  });
  const user = userEvent.setup();
  render(<EventSubscriptions />);
  await user.click(await screen.findByText('mcpServer.events.history'));
  expect(screen.getByText(/mcpServer.events.delivered.*HTTP 200/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'mcpServer.events.pause' }));
  await user.click(await screen.findByRole('button', { name: 'mcpServer.events.resume' }));
  await screen.findByRole('button', { name: 'mcpServer.events.pause' });
  await user.click(screen.getByRole('button', { name: 'mcpServer.events.stop' }));
  expect(changes).toEqual([{ id, action: 'pause' }, { id, action: 'resume' }]);
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'mcpServer.events.stop' }));
  await screen.findByText('mcpServer.events.empty');
  expect(changes.at(-1)).toEqual({ id, action: 'stop' });
});
