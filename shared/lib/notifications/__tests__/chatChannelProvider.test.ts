import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatChannelProvidersForTest,
  getChatChannelProvider,
  listChatChannelProviders,
  registerChatChannelProvider,
  unregisterChatChannelProvider,
  type ChatChannelDeliveryResult,
  type ChatChannelProvider,
  type ChatChannelProviderListResult,
} from '../chatChannelProvider';

function makeProvider(id: string, displayName = `Provider ${id}`): ChatChannelProvider {
  return {
    id,
    displayName,
    listChannels: vi.fn(
      async (tenantId: string): Promise<ChatChannelProviderListResult> => ({
        provider: id,
        displayName,
        configured: true,
        available: true,
        channels: [
          {
            provider: id,
            channelId: `${id}-chan-1`,
            containerId: `${id}-workspace-1`,
            displayName: `Support / Triage (${tenantId})`,
            containerName: 'Support',
            channelName: 'Triage',
            ready: true,
            readinessStatus: 'ready',
          },
        ],
      })
    ),
    sendTicketCard: vi.fn(
      async (): Promise<ChatChannelDeliveryResult> => ({
        status: 'delivered',
        providerMessageId: `${id}-msg-1`,
      })
    ),
  };
}

describe('chatChannelProvider registry & vendor-neutral contract (F005 / T002)', () => {
  beforeEach(() => {
    clearChatChannelProvidersForTest();
  });

  afterEach(() => {
    clearChatChannelProvidersForTest();
  });

  it('starts empty and returns undefined for unknown providers', () => {
    expect(listChatChannelProviders()).toEqual([]);
    expect(getChatChannelProvider('nonexistent')).toBeUndefined();
    expect(getChatChannelProvider('   ')).toBeUndefined();
  });

  it('registers, retrieves, lists, and unregisters providers cleanly', () => {
    const providerA = makeProvider('chat_alpha', 'Chat Alpha');
    const providerB = makeProvider('chat_beta', 'Chat Beta');

    registerChatChannelProvider(providerA);
    registerChatChannelProvider(providerB);

    expect(getChatChannelProvider('chat_alpha')).toBe(providerA);
    expect(getChatChannelProvider('  chat_beta  ')).toBe(providerB);
    expect(listChatChannelProviders()).toEqual([providerA, providerB]);

    // Returned list must be a copy so external mutations cannot corrupt registry state.
    const listed = listChatChannelProviders();
    listed.pop();
    expect(listChatChannelProviders()).toHaveLength(2);

    expect(unregisterChatChannelProvider('chat_alpha')).toBe(true);
    expect(unregisterChatChannelProvider('chat_alpha')).toBe(false);
    expect(unregisterChatChannelProvider('   ')).toBe(false);
    expect(getChatChannelProvider('chat_alpha')).toBeUndefined();
    expect(listChatChannelProviders()).toEqual([providerB]);
  });

  it('replaces an existing registration with the same provider id and rejects blank ids', () => {
    const first = makeProvider('chat_alpha', 'Alpha v1');
    const second = makeProvider('chat_alpha', 'Alpha v2');

    registerChatChannelProvider(first);
    registerChatChannelProvider(second);

    expect(getChatChannelProvider('chat_alpha')).toBe(second);
    expect(listChatChannelProviders()).toEqual([second]);

    expect(() => registerChatChannelProvider(makeProvider('   '))).toThrow(
      'ChatChannelProvider.id must be a non-empty string'
    );
  });

  it('keeps chatChannelProvider.ts and chatChannelDelivery.ts vendor-neutral and free of ee/ imports', () => {
    const contractSource = fs.readFileSync(
      path.resolve(__dirname, '../chatChannelProvider.ts'),
      'utf8'
    );
    const deliverySource = fs.readFileSync(
      path.resolve(__dirname, '../../../../packages/notifications/src/realtime/chatChannelDelivery.ts'),
      'utf8'
    );

    for (const [label, source] of [
      ['chatChannelProvider.ts', contractSource],
      ['chatChannelDelivery.ts', deliverySource],
    ] as const) {
      expect(source, `${label} must not reference Teams`).not.toMatch(/\bteams\b/i);
      expect(source, `${label} must not reference Adaptive Cards`).not.toMatch(/adaptive/i);
      expect(source, `${label} must not reference Microsoft Graph`).not.toMatch(
        /graph\.microsoft/i
      );
      expect(source, `${label} must not reference Teams-specific fields`).not.toMatch(
        /\b(aadObjectId|serviceUrl|channel_bot|botFramework|msteams)\b/i
      );
      expect(source, `${label} must not import directly from ee/`).not.toMatch(
        /from\s+['"][^'"]*(?:^|\/)ee\/|import\s*\(\s*['"][^'"]*(?:^|\/)ee\//
      );
      expect(source, `${label} must not import @alga-psa/ee-microsoft-teams`).not.toContain(
        '@alga-psa/ee-microsoft-teams'
      );
    }
  });
});
