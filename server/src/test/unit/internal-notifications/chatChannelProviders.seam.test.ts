import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatChannelProvidersForTest,
  listChatChannelProviders,
  registerChatChannelProvider,
  type ChatChannelProvider,
  type ChatTicketCardPayload,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';
import {
  MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
  microsoftTeamsChatChannelProvider,
} from '@alga-psa/ee-microsoft-teams/lib/notifications/teamsChatChannelProvider';
import * as ceStubViaAlias from '@alga-psa/ee-stubs/lib/notifications/chatChannelProviders';
import * as ceStubDirect from '../../../../../packages/ee/src/lib/notifications/chatChannelProviders';
import * as eeSeamDirect from '../../../../../ee/server/src/lib/notifications/chatChannelProviders';

function makePayload(provider = 'test_chat'): ChatTicketCardPayload {
  return {
    eventKind: 'unassigned_escalation',
    tenantId: 'tenant-1',
    ticket: {
      ticketId: 'ticket-42',
      ticketNumber: 'T-4242',
      title: 'Backup job failed',
      assignedTo: null,
    },
    escalation: {
      elapsedMinutes: 20,
      thresholdMinutes: 15,
      reminderCount: 1,
      maxReminders: 3,
      repeatIntervalMinutes: 15,
    },
    destination: {
      provider,
      channelId: 'chan-42',
      displayName: 'Operations / Escalations',
    },
    dedupeKey: 'rule-esc:ticket-42:1',
  };
}

describe('CE stub and EE seam real resolution (F006 / T002)', () => {
  beforeEach(() => {
    clearChatChannelProvidersForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearChatChannelProvidersForTest();
  });

  it('resolves @alga-psa/ee-stubs/lib/notifications/chatChannelProviders to the inert CE stub without mocks', async () => {
    await expect(ceStubViaAlias.ensureChatChannelProvidersRegistered()).resolves.toBeUndefined();
    expect(listChatChannelProviders()).toEqual([]);

    expect(await ceStubViaAlias.listChatChannelProvidersImpl('tenant-1')).toEqual([]);
    expect(await ceStubViaAlias.deliverChatTicketCardImpl(makePayload())).toEqual({
      status: 'skipped',
      reason: 'ce_unavailable',
    });

    // Direct import of packages/ee matches the aliased stub identically.
    expect(await ceStubDirect.listChatChannelProvidersImpl('tenant-1')).toEqual([]);
    expect(await ceStubDirect.deliverChatTicketCardImpl(makePayload())).toEqual({
      status: 'skipped',
      reason: 'ce_unavailable',
    });
  });

  it('keeps packages/ee/src/lib/notifications/chatChannelProviders.ts free of ee/, shared, and notifications imports', () => {
    const stubSource = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../../../packages/ee/src/lib/notifications/chatChannelProviders.ts'
      ),
      'utf8'
    );

    expect(stubSource).not.toContain('@alga-psa/shared');
    expect(stubSource).not.toContain('@alga-psa/notifications');
    expect(stubSource).not.toMatch(/from\s+['"][^'"]*(?:^|\/)ee\/|import\s*\(\s*['"][^'"]*(?:^|\/)ee\//);
    expect(stubSource).not.toContain('@alga-psa/ee-microsoft-teams');
  });

  it('registers microsoft_teams idempotently in ee/server/src/lib/notifications/chatChannelProviders.ts and skips unknown providers', async () => {
    await expect(eeSeamDirect.ensureChatChannelProvidersRegistered()).resolves.toBeUndefined();
    await expect(eeSeamDirect.ensureChatChannelProvidersRegistered()).resolves.toBeUndefined();

    expect(listChatChannelProviders().map((provider) => provider.id)).toEqual([
      MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
    ]);

    expect(await eeSeamDirect.deliverChatTicketCardImpl(makePayload('unknown_chat'))).toEqual({
      status: 'skipped',
      reason: 'provider_not_found',
    });
  });

  it('delegates through ee/server/src/lib/notifications/chatChannelProviders.ts alongside registered EE providers', async () => {
    vi.spyOn(microsoftTeamsChatChannelProvider, 'listChannels').mockResolvedValue({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      displayName: 'Microsoft Teams',
      configured: false,
      available: false,
      channels: [],
      remediationHint: {
        code: 'integration_inactive',
        message: 'Teams inactive',
        settingsPath: '/msp/settings/integrations',
      },
    });

    const provider: ChatChannelProvider = {
      id: 'test_chat',
      displayName: 'Test Chat',
      listChannels: vi.fn(async (tenantId: string) => ({
        provider: 'test_chat',
        displayName: 'Test Chat',
        configured: true,
        available: true,
        channels: [
          {
            provider: 'test_chat',
            channelId: 'chan-42',
            displayName: `Operations / Escalations (${tenantId})`,
            ready: true,
            readinessStatus: 'ready' as const,
          },
        ],
      })),
      sendTicketCard: vi.fn(async () => ({
        status: 'delivered' as const,
        providerMessageId: 'ee-msg-42',
      })),
    };

    registerChatChannelProvider(provider);

    const channels = await eeSeamDirect.listChatChannelProvidersImpl('tenant-1');
    expect(channels.map((entry) => entry.provider)).toEqual([
      'test_chat',
      MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
    ]);
    const testChatResult = channels.find((entry) => entry.provider === 'test_chat');
    expect(testChatResult?.channels[0].channelId).toBe('chan-42');

    const payload = makePayload('test_chat');
    const result = await eeSeamDirect.deliverChatTicketCardImpl(payload);
    expect(result).toEqual({ status: 'delivered', providerMessageId: 'ee-msg-42' });
    expect(provider.sendTicketCard).toHaveBeenCalledWith(payload);
  });

  it('isolates provider listing errors inside the EE seam without throwing', async () => {
    vi.spyOn(microsoftTeamsChatChannelProvider, 'listChannels').mockResolvedValue({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      displayName: 'Microsoft Teams',
      configured: true,
      available: true,
      channels: [],
      remediationHint: null,
    });

    const failingProvider: ChatChannelProvider = {
      id: 'broken_chat',
      displayName: 'Broken Chat',
      listChannels: vi.fn(async () => {
        throw new Error('upstream timeout');
      }),
      sendTicketCard: vi.fn(async () => ({
        status: 'failed' as const,
        errorCode: 'timeout',
        errorMessage: 'upstream timeout',
        retryable: true,
      })),
    };

    registerChatChannelProvider(failingProvider);

    const results = await eeSeamDirect.listChatChannelProvidersImpl('tenant-1');
    const brokenResult = results.find((entry) => entry.provider === 'broken_chat');
    expect(brokenResult).toEqual({
      provider: 'broken_chat',
      displayName: 'Broken Chat',
      configured: false,
      available: false,
      channels: [],
      remediationHint: {
        code: 'provider_error',
        message: 'upstream timeout',
      },
    });
    expect(results.find((entry) => entry.provider === MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID)).toMatchObject({
      provider: MICROSOFT_TEAMS_CHAT_CHANNEL_PROVIDER_ID,
      available: true,
    });
  });
});
