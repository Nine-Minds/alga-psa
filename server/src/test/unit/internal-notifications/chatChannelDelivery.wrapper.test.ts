import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatChannelProvidersForTest,
  registerChatChannelProvider,
  type ChatChannelDeliveryResult,
  type ChatChannelProvider,
  type ChatChannelProviderListResult,
  type ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

const CHAT_CHANNEL_DELIVERY_MODULE = path.resolve(
  __dirname,
  '../../../../../packages/notifications/src/realtime/chatChannelDelivery'
);

const hoisted = vi.hoisted(() => ({
  isEnterprise: { value: true },
  loggerWarnMock: vi.fn(),
  suspended: { value: false },
}));

vi.mock('@alga-psa/db', () => ({
  getConnection: async () => ({}),
  isTenantSuspended: async () => hoisted.suspended.value,
}));

vi.mock('@alga-psa/core/features', () => ({
  get isEnterprise() {
    return hoisted.isEnterprise.value;
  },
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: {
    warn: hoisted.loggerWarnMock,
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

function makePayload(overrides: Partial<ChatTicketCardPayload> = {}): ChatTicketCardPayload {
  return {
    eventKind: 'ticket_created',
    tenantId: 'tenant-1',
    ticket: {
      ticketId: 'ticket-1',
      ticketNumber: 'T-1001',
      title: 'VPN gateway unreachable',
      boardId: 'board-1',
      boardName: 'Customer Support',
      statusId: 'status-open',
      statusName: 'New',
      priorityName: 'High',
      clientName: 'Acme Corp',
      contactName: 'Jane Doe',
      assignedTo: null,
    },
    acknowledgmentHint: 'Assign this ticket to acknowledge it and stop unassigned reminders.',
    destination: {
      provider: 'mock_chat',
      channelId: 'chan-1',
      containerId: 'workspace-1',
      displayName: 'Service Desk / Triage',
    },
    dedupeKey: 'rule-1:ticket-1:ticket_created',
    ...overrides,
  };
}

describe('chatChannelDelivery CE-safe delegator (F006 / T002)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders');
    clearChatChannelProvidersForTest();
    hoisted.isEnterprise.value = true;
    hoisted.suspended.value = false;
    hoisted.loggerWarnMock.mockReset();
  });

  afterEach(() => {
    vi.doUnmock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders');
    clearChatChannelProvidersForTest();
  });

  it('short-circuits in CE (!isEnterprise) without ever importing the seam module', async () => {
    hoisted.isEnterprise.value = false;
    let seamImportCount = 0;
    const listProvidersImpl = vi.fn();
    const deliverCardImpl = vi.fn();

    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => {
      seamImportCount += 1;
      return {
        ensureChatChannelProvidersRegistered: vi.fn(),
        listChatChannelProvidersImpl: listProvidersImpl,
        deliverChatTicketCardImpl: deliverCardImpl,
      };
    });

    const { listChatChannels, deliverChatTicketCard } = await import(CHAT_CHANNEL_DELIVERY_MODULE);

    const channels = await listChatChannels('tenant-1');
    const delivery = await deliverChatTicketCard(makePayload());

    expect(channels).toEqual([]);
    expect(delivery).toEqual({ status: 'skipped', reason: 'ce_unavailable' });
    expect(seamImportCount).toBe(0);
    expect(listProvidersImpl).not.toHaveBeenCalled();
    expect(deliverCardImpl).not.toHaveBeenCalled();
  });

  it('posts no ticket card while the tenant is suspended', async () => {
    hoisted.suspended.value = true;
    const deliverCardImpl = vi.fn();
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({ deliverChatTicketCardImpl: deliverCardImpl }));

    const { deliverChatTicketCard } = await import(CHAT_CHANNEL_DELIVERY_MODULE);
    expect(await deliverChatTicketCard(makePayload())).toEqual({ status: 'skipped', reason: 'tenant_suspended' });
    expect(deliverCardImpl).not.toHaveBeenCalled();
  });

  it('lazily loads the EE seam once and caches the module promise across repeated calls', async () => {
    let seamImportCount = 0;
    const providerResult: ChatChannelProviderListResult[] = [
      {
        provider: 'mock_chat',
        displayName: 'Mock Chat',
        configured: true,
        available: true,
        channels: [
          {
            provider: 'mock_chat',
            channelId: 'chan-1',
            displayName: 'Service Desk / Triage',
            ready: true,
            readinessStatus: 'ready',
          },
        ],
      },
    ];
    const deliveryResult: ChatChannelDeliveryResult = {
      status: 'delivered',
      providerMessageId: 'msg-123',
    };

    const listProvidersImpl = vi.fn().mockResolvedValue(providerResult);
    const deliverCardImpl = vi.fn().mockResolvedValue(deliveryResult);

    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => {
      seamImportCount += 1;
      return {
        ensureChatChannelProvidersRegistered: vi.fn(),
        listChatChannelProvidersImpl: listProvidersImpl,
        deliverChatTicketCardImpl: deliverCardImpl,
      };
    });

    const { listChatChannels, deliverChatTicketCard } = await import(CHAT_CHANNEL_DELIVERY_MODULE);
    const payload = makePayload();

    expect(await listChatChannels('tenant-1')).toEqual(providerResult);
    expect(await deliverChatTicketCard(payload)).toEqual(deliveryResult);
    expect(await listChatChannels('tenant-1')).toEqual(providerResult);

    expect(seamImportCount).toBe(1);
    expect(listProvidersImpl).toHaveBeenCalledTimes(2);
    expect(deliverCardImpl).toHaveBeenCalledWith(payload);
  });

  it('falls back to the CE provider registry when the seam exposes only registration', async () => {
    const provider: ChatChannelProvider = {
      id: 'mock_chat',
      displayName: 'Mock Chat',
      listChannels: vi.fn(async () => ({
        provider: 'mock_chat',
        displayName: 'Mock Chat',
        configured: true,
        available: true,
        channels: [],
      })),
      sendTicketCard: vi.fn(async () => ({
        status: 'delivered' as const,
        providerMessageId: 'reg-msg-1',
      })),
    };

    const ensureRegistered = vi.fn(() => {
      registerChatChannelProvider(provider);
    });

    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({
      ensureChatChannelProvidersRegistered: ensureRegistered,
      listChatChannelProvidersImpl: undefined,
      deliverChatTicketCardImpl: undefined,
    }));

    const { listChatChannels, deliverChatTicketCard } = await import(CHAT_CHANNEL_DELIVERY_MODULE);

    const listed = await listChatChannels('tenant-1');
    expect(listed).toEqual([
      {
        provider: 'mock_chat',
        displayName: 'Mock Chat',
        configured: true,
        available: true,
        channels: [],
      },
    ]);

    const delivered = await deliverChatTicketCard(makePayload());
    expect(delivered).toEqual({ status: 'delivered', providerMessageId: 'reg-msg-1' });

    const unknownProviderResult = await deliverChatTicketCard(
      makePayload({
        destination: {
          provider: 'unregistered_chat',
          channelId: 'chan-9',
        },
      })
    );
    expect(unknownProviderResult).toEqual({ status: 'skipped', reason: 'provider_not_found' });
  });

  it('degrades gracefully when the seam module lacks handlers', async () => {
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({
      ensureChatChannelProvidersRegistered: undefined,
      listChatChannelProvidersImpl: undefined,
      deliverChatTicketCardImpl: undefined,
    }));

    const mod = await import(CHAT_CHANNEL_DELIVERY_MODULE);
    expect(await mod.listChatChannels('tenant-1')).toEqual([]);
    expect(await mod.deliverChatTicketCard(makePayload())).toEqual({
      status: 'skipped',
      reason: 'delivery_unavailable',
    });
  });

  it('logs a warning and degrades gracefully when the seam module fails to load', async () => {
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => {
      throw new Error('simulated seam load failure');
    });

    const mod = await import(CHAT_CHANNEL_DELIVERY_MODULE);
    expect(await mod.listChatChannels('tenant-1')).toEqual([]);
    expect(await mod.deliverChatTicketCard(makePayload())).toEqual({
      status: 'skipped',
      reason: 'delivery_unavailable',
    });
    expect(hoisted.loggerWarnMock).toHaveBeenCalledTimes(1);
  });
});
