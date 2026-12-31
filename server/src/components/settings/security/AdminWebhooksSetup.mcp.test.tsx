/** @vitest-environment jsdom */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../../public/locales/en/msp/profile.json';

const nav = vi.hoisted(() => ({ query: '' }));
const actions = vi.hoisted(() => ({
  deleteWebhook: vi.fn(),
  getWebhookStatsSnapshot: vi.fn(),
  listMcpSubscriptionOwners: vi.fn(),
  listWebhookDeliveries: vi.fn(),
  listWebhookEvents: vi.fn(),
  listWebhooks: vi.fn(),
  retryFailedWebhookDeliveries: vi.fn(),
  retryWebhookDelivery: vi.fn(),
  rotateWebhookSecret: vi.fn(),
  sendWebhookTest: vi.fn(),
  setWebhookActiveState: vi.fn(),
  upsertWebhook: vi.fn(),
}));

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({ ...(await importOriginal<any>()), isEnterprise: true }));
vi.mock('@/lib/actions/webhookActions', () => actions);
vi.mock('@/lib/actions/inboundWebhookActions', () => ({}));
vi.mock('@alga-psa/ui/lib/i18n/client', async (importOriginal) => {
  const t = (key: string, options: Record<string, unknown> = {}) => {
    const text = key.split('.').reduce<any>((node, part) => node?.[part], en) ?? options.defaultValue ?? key;
    return String(text).replace(/{{(\w+)}}/g, (_match, name) => String(options[name]));
  };
  return { ...(await importOriginal<any>()), useTranslation: () => ({ t }) };
});

import { Form } from '@alga-psa/ui/components/Form';
import { InboundWebhookMappingFieldRow } from './inbound/InboundWebhookMappingFieldRow';
import AdminWebhooksSetup from './AdminWebhooksSetup';

const base = {
  method: 'POST', eventTypes: ['ticket.created'], customHeaders: {}, entityIds: [], payloadFields: null, retryConfig: null,
  verifySsl: true, rateLimitPerMin: 100, isActive: true, totalDeliveries: 1, successfulDeliveries: 1, failedDeliveries: 0,
  lastDeliveryAt: null, lastSuccessAt: null, lastFailureAt: null, autoDisabledAt: null, successRate: 1, healthStatus: 'healthy',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', accessPausedAt: null,
};
const ownWebhook = {
  ...base, webhookId: 'own', name: 'Ticket feed', url: 'https://own.example.org', isMcpManaged: false, ownerKind: 'tenant',
  ownerUserId: null, ownerName: null, connectionName: null, expiresAt: null, deliveryProfile: 'alga', subscriptionEvent: null,
};
const subscription = {
  ...base, webhookId: 'sub', name: 'MCP: ticket.created', url: 'https://client.example.org/callback', isMcpManaged: true,
  ownerKind: 'mcp_user', ownerUserId: 'ada', ownerName: 'Ada Lovelace', connectionName: 'Claude',
  expiresAt: '2999-01-01T00:00:00.000Z', deliveryProfile: 'mcp_events', subscriptionEvent: 'ticket.created',
};
const delivery = {
  deliveryId: 'd1', eventId: 'e1', eventType: 'ticket.created', attemptNumber: 1, responseStatusCode: null, responseBody: null,
  durationMs: null, nextRetryAt: null, attemptedAt: '2026-12-01T00:00:00.000Z', completedAt: null, isTest: false,
};
const byId = (id: string) => document.getElementById(id);

async function openDetail(id: string) {
  const user = userEvent.setup();
  await waitFor(() => expect(byId(`webhook-actions-${id}`)).toBeInTheDocument());
  await user.click(byId(`webhook-actions-${id}`)!);
  const menu = (await screen.findAllByRole('menuitem')).map((item) => item.textContent);
  await user.click(screen.getByRole('menuitem', { name: 'View' }));
  await waitFor(() => expect(byId('webhook-pause-resume')).toBeInTheDocument());
  return { user, menu };
}

describe('MCP subscriptions on the Webhooks screen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // jsdom lacks what the owner select needs to open.
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.scrollIntoView = () => undefined;
    nav.query = '';
    window.history.replaceState(null, '', '/');
    actions.listWebhooks.mockImplementation(async ({ scope }) => (scope === 'mcp' ? [subscription] : [ownWebhook]));
    actions.listWebhookEvents.mockResolvedValue(['ticket.created']);
    actions.getWebhookStatsSnapshot.mockResolvedValue({ total: 1, active: 1, autoDisabled: 0 });
    actions.listMcpSubscriptionOwners.mockResolvedValue([{ ownerUserId: 'ada', ownerName: 'Ada Lovelace' }]);
    actions.listWebhookDeliveries.mockResolvedValue({
      data: [{ ...delivery, status: 'skipped_access', errorMessage: 'ticket_refused' }], page: 1, limit: 10, total: 1,
    });
  });

  it('keeps incomplete JSON editable and links the required inbound mapping', async () => {
    const save = vi.fn();
    function MappingForm() {
      const [value, setValue] = React.useState('');
      return (
        <Form onSubmit={save}>
          <InboundWebhookMappingFieldRow
            field={{ name: 'payload', type: 'json', description: 'Payload', required: true }}
            value={value} onChange={setValue} samplePayload={null}
          />
        </Form>
      );
    }
    const { container } = render(<MappingForm />);
    const field = byId('inbound-webhook-static-payload')!;
    const form = container.querySelector('form')!;
    fireEvent.submit(form);
    expect(container.querySelector('[data-field-link]')).toHaveTextContent('payload');
    fireEvent.change(field, { target: { value: '{' } });
    expect(field).toHaveValue('{');
    fireEvent.submit(form);
    expect(screen.getByText('Value must be valid JSON.')).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: '{}' } });
    fireEvent.submit(form);
    expect(save).toHaveBeenCalledOnce();
  });

  it('links outbound validation and shows a refused save inside the dialog', async () => {
    const user = userEvent.setup();
    actions.upsertWebhook.mockResolvedValueOnce({ actionError: 'Webhook refused' });
    render(<AdminWebhooksSetup />);
    await screen.findByText('Ticket feed');
    await user.click(byId('admin-webhooks-new')!);
    const form = byId('admin-webhooks-setup-5-form')!;
    fireEvent.change(byId('webhook-custom-headers')!, { target: { value: 'bad header' } });
    fireEvent.change(byId('webhook-retry-config')!, { target: { value: '[]' } });
    fireEvent.submit(form);
    expect(actions.upsertWebhook).not.toHaveBeenCalled();
    expect(Array.from(document.querySelectorAll('[data-field-link]'), link => link.textContent))
      .toEqual(['Name', 'URL', 'Events', 'Custom headers', 'Retry config JSON']);
    fireEvent.change(byId('webhook-name')!, { target: { value: 'Service' } });
    fireEvent.change(byId('webhook-url')!, { target: { value: 'https://service.example.org' } });
    fireEvent.change(byId('webhook-custom-headers')!, { target: { value: '' } });
    fireEvent.change(byId('webhook-retry-config')!, { target: { value: '{}' } });
    await user.click(byId('webhook-event-ticket.created')!);
    fireEvent.submit(form);
    await screen.findByText('Webhook refused');
    expect(form.closest('[role="dialog"]')?.querySelector('[data-form-error-summary]')).toHaveTextContent('Webhook refused');
  });

  it('switches between the two lists, reloading rows and totals together', async () => {
    const user = userEvent.setup();
    render(<AdminWebhooksSetup />);
    expect(await screen.findByText('Ticket feed')).toBeInTheDocument();
    expect(actions.listWebhooks).toHaveBeenLastCalledWith({ scope: 'tenant', ownerUserId: undefined });
    expect(byId('admin-webhooks-new')).toBeInTheDocument();

    await user.click(byId('webhooks-owner-scope-mcp')!);
    const row = (await screen.findByText('https://client.example.org/callback')).closest('tr')!;
    for (const text of ['Ada Lovelace', 'User', 'Claude']) expect(within(row).getByText(text)).toBeInTheDocument();
    expect(actions.listWebhooks).toHaveBeenLastCalledWith({ scope: 'mcp', ownerUserId: undefined });
    expect(actions.getWebhookStatsSnapshot).toHaveBeenLastCalledWith('mcp', undefined);
    expect(screen.queryByText('Ticket feed')).not.toBeInTheDocument();
    expect(byId('admin-webhooks-new')).not.toBeInTheDocument();
  });

  it('says that the subscriptions are loading, also while the table is still empty', async () => {
    let answer: (rows: unknown[]) => void = () => undefined;
    actions.listWebhooks.mockImplementation(({ scope }) => (
      scope === 'mcp' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve([ownWebhook])
    ));
    const user = userEvent.setup();
    render(<AdminWebhooksSetup />);
    await screen.findByText('Ticket feed');

    await user.click(byId('webhooks-owner-scope-mcp')!);
    expect(await screen.findByText(en.security.webhooks.list.loading)).toBeInTheDocument();
    answer([subscription]);
    await screen.findByText('https://client.example.org/callback');
    expect(screen.queryByText(en.security.webhooks.list.loading)).not.toBeInTheDocument();
  });

  it('opens on the subscriptions from the settings link and filters them by owner', async () => {
    nav.query = 'tab=webhooks&owner=mcp';
    const user = userEvent.setup();
    render(<AdminWebhooksSetup />);
    await screen.findByText('https://client.example.org/callback');
    expect(actions.listWebhooks.mock.calls.every(([filters]) => filters.scope === 'mcp')).toBe(true);

    await user.click(byId('webhooks-filter-owner-user')!);
    await user.click(await screen.findByRole('option', { name: 'Ada Lovelace' }));
    await waitFor(() => expect(actions.listWebhooks).toHaveBeenLastCalledWith({ scope: 'mcp', ownerUserId: 'ada' }));
    expect(actions.getWebhookStatsSnapshot).toHaveBeenLastCalledWith('mcp', 'ada');
  });

  it('opens on the subscriptions of the same owner after a reload', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<AdminWebhooksSetup />);
    await screen.findByText('Ticket feed');
    await user.click(byId('webhooks-owner-scope-mcp')!);
    await screen.findByText('https://client.example.org/callback');
    await user.click(byId('webhooks-filter-owner-user')!);
    await user.click(await screen.findByRole('option', { name: 'Ada Lovelace' }));
    await waitFor(() => expect(window.location.search).toBe('?owner=mcp&hooks.ownerUser=ada'));
    unmount();

    actions.listWebhooks.mockClear();
    nav.query = window.location.search;
    render(<AdminWebhooksSetup />);
    await waitFor(() => expect(byId('webhooks-filter-owner-user')).toHaveTextContent('Ada Lovelace'));
    expect(actions.listWebhooks.mock.calls).toEqual([[{ scope: 'mcp', ownerUserId: 'ada' }]]);

    nav.query = '';
    await user.click(byId('webhooks-owner-scope-tenant')!);
    await screen.findByText('Ticket feed');
    expect(window.location.search).toBe('');
  });

  it('offers only pause and delete on a subscription and says why a delivery was skipped', async () => {
    nav.query = 'owner=mcp';
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    actions.deleteWebhook.mockResolvedValue({ deleted: true, webhookId: 'sub' });
    render(<AdminWebhooksSetup />);
    const { user, menu } = await openDetail('sub');

    expect(menu).toEqual(['View', 'Pause', 'Delete']);
    for (const id of ['webhook-test', 'webhook-retry-failed', 'webhook-rotate-secret', 'retry-delivery-d1']) {
      expect(byId(id), id).not.toBeInTheDocument();
    }
    expect(within(byId('mcp-subscription-summary')!).getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('skipped, no access')).toBeInTheDocument();
    expect(await screen.findByText('The owner cannot read this ticket.')).toBeInTheDocument();
    expect(screen.queryByText('ticket_refused')).not.toBeInTheDocument();

    await user.click(byId('webhook-delete')!);
    expect(actions.deleteWebhook).toHaveBeenCalledWith('sub');
    await waitFor(() => expect(byId('admin-webhooks-table') ?? byId('webhooks-owner-scope')).toBeInTheDocument());
  });

  it('keeps every control on an ordinary webhook', async () => {
    render(<AdminWebhooksSetup />);
    const { menu } = await openDetail('own');
    expect(menu).toEqual(['View', 'Edit', 'Pause', 'Delete']);
    for (const id of ['webhook-test', 'webhook-retry-failed', 'webhook-rotate-secret']) expect(byId(id), id).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(byId('mcp-subscription-summary')).not.toBeInTheDocument();
  });

  it('offers a retry for a delivery that waited too long and says why it was not sent', async () => {
    actions.listWebhookDeliveries.mockResolvedValue({
      data: [{ ...delivery, status: 'wait_expired', errorMessage: 'rate_limited' }], page: 1, limit: 10, total: 1,
    });
    render(<AdminWebhooksSetup />);
    await openDetail('own');

    expect(await screen.findByText('not sent, waited too long')).toBeInTheDocument();
    expect(screen.getByText(en.security.webhooks.deliveries.waitReasons.rate_limited)).toBeInTheDocument();
    expect(byId('retry-delivery-d1')).toBeInTheDocument();
    expect(byId('webhook-retry-failed')).toBeEnabled();
  });

  it('has a plain text for every reason a delivery can be skipped for', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync('src/lib/webhooks/ownerAccess.ts', 'utf8');
    const codes = [...source.split('DENIAL_SCOPES = {')[1].split('}')[0].matchAll(/^\s+(\w+):/gm)].map((match) => match[1]);
    expect(codes.length).toBeGreaterThan(10);
    expect(Object.keys(en.security.webhooks.deliveries.skipReasons).sort()).toEqual([...codes, 'subscription_expired'].sort());
  });
});
