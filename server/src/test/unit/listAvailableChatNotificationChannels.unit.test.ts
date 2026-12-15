import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatChannelProvidersForTest,
  registerChatChannelProvider,
  type ChatChannelProvider,
  type ChatChannelProviderListResult,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

const BOARD_NOTIFICATION_ACTIONS_MODULE = path.resolve(
  __dirname,
  '../../../../packages/tickets/src/actions/board-actions/boardNotificationActions'
);

const hoisted = vi.hoisted(() => ({
  isEnterprise: { value: true },
  hasPermissionMock: vi.fn(async () => true),
  loggerWarnMock: vi.fn(),
}));

describe('listAvailableChatNotificationChannelsAction (F020 / T011)', () => {
  beforeEach(() => {
    vi.resetModules();
    clearChatChannelProvidersForTest();
    hoisted.isEnterprise.value = true;
    hoisted.hasPermissionMock.mockReset();
    hoisted.hasPermissionMock.mockResolvedValue(true);
    hoisted.loggerWarnMock.mockReset();

    vi.doMock('@alga-psa/core/features', () => ({
      get isEnterprise() {
        return hoisted.isEnterprise.value;
      },
    }));
    vi.doMock('@alga-psa/core/logger', () => ({
      default: {
        warn: hoisted.loggerWarnMock,
        info: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
      },
    }));
    vi.doMock('@alga-psa/db', () => ({
      auditLog: vi.fn(),
      createTenantKnex: vi.fn(async () => ({ knex: { __mockDb: true }, tenant: 'tenant-1' })),
      tenantDb: vi.fn(),
      withTransaction: vi.fn(),
    }));
    vi.doMock('@alga-psa/auth', () => ({
      withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
      hasPermission: hoisted.hasPermissionMock,
    }));
  });

  afterEach(() => {
    clearChatChannelProvidersForTest();
    vi.doUnmock('@alga-psa/core/features');
    vi.doUnmock('@alga-psa/core/logger');
    vi.doUnmock('@alga-psa/db');
    vi.doUnmock('@alga-psa/auth');
    vi.doUnmock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders');
  });

  it('enforces ticket_settings:read permission and returns a permission error when denied', async () => {
    hoisted.hasPermissionMock.mockResolvedValue(false);
    let seamImportCount = 0;
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => {
      seamImportCount += 1;
      return {
        listChatChannelProvidersImpl: vi.fn(async () => []),
      };
    });

    const { listAvailableChatNotificationChannelsAction } = await import(BOARD_NOTIFICATION_ACTIONS_MODULE);
    const { isActionPermissionError, getErrorMessage } = await import('@alga-psa/ui/lib/errorHandling');

    const result = await listAvailableChatNotificationChannelsAction();

    expect(hoisted.hasPermissionMock).toHaveBeenCalledWith(
      { user_id: 'user-1' },
      'ticket_settings',
      'read',
      { __mockDb: true }
    );
    expect(isActionPermissionError(result)).toBe(true);
    expect(getErrorMessage(result as any)).toContain('Permission denied');
    expect(seamImportCount).toBe(0);
  });

  it('short-circuits to [] in CE (!isEnterprise) without importing the EE seam', async () => {
    hoisted.isEnterprise.value = false;
    let seamImportCount = 0;
    const listImpl = vi.fn();

    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => {
      seamImportCount += 1;
      return {
        ensureChatChannelProvidersRegistered: vi.fn(),
        listChatChannelProvidersImpl: listImpl,
      };
    });

    const { listAvailableChatNotificationChannelsAction } = await import(BOARD_NOTIFICATION_ACTIONS_MODULE);

    const result = await listAvailableChatNotificationChannelsAction();

    expect(result).toEqual([]);
    expect(hoisted.hasPermissionMock).toHaveBeenCalledWith(
      { user_id: 'user-1' },
      'ticket_settings',
      'read',
      { __mockDb: true }
    );
    expect(seamImportCount).toBe(0);
    expect(listImpl).not.toHaveBeenCalled();
  });

  it('delegates to listChatChannelProvidersImpl in EE and returns channels and remediation hints', async () => {
    const providerResults: ChatChannelProviderListResult[] = [
      {
        provider: 'mock_teams',
        displayName: 'Microsoft Teams',
        configured: true,
        available: true,
        channels: [
          {
            provider: 'mock_teams',
            channelId: 'chan-triage',
            containerId: 'team-sd',
            displayName: 'Service Desk / Triage',
            ready: true,
            readinessStatus: 'ready',
          },
        ],
        remediationHint: null,
      },
      {
        provider: 'mock_slack',
        displayName: 'Slack',
        configured: false,
        available: false,
        channels: [],
        remediationHint: {
          code: 'not_configured',
          message: 'Connect Slack in Integrations settings.',
          settingsPath: '/msp/settings/integrations',
        },
      },
    ];
    const listImpl = vi.fn(async (_tenantId: string) => providerResults);

    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({
      ensureChatChannelProvidersRegistered: vi.fn(),
      listChatChannelProvidersImpl: listImpl,
    }));

    const { listAvailableChatNotificationChannelsAction } = await import(BOARD_NOTIFICATION_ACTIONS_MODULE);

    const result = await listAvailableChatNotificationChannelsAction();

    expect(listImpl).toHaveBeenCalledWith('tenant-1');
    expect(result).toEqual(providerResults);
  });

  it('falls back to ensureChatChannelProvidersRegistered + registry and isolates throwing providers with provider_error', async () => {
    const healthyProvider: ChatChannelProvider = {
      id: 'healthy_chat',
      displayName: 'Healthy Chat',
      listChannels: vi.fn(async (tenantId: string) => ({
        provider: 'healthy_chat',
        displayName: 'Healthy Chat',
        configured: true,
        available: true,
        channels: [
          {
            provider: 'healthy_chat',
            channelId: `chan-${tenantId}`,
            displayName: 'Ops / Triage',
            ready: true,
            readinessStatus: 'ready' as const,
          },
        ],
      })),
      sendTicketCard: vi.fn(async () => ({ status: 'delivered' as const, providerMessageId: 'm-1' })),
    };

    const brokenProvider: ChatChannelProvider = {
      id: 'broken_chat',
      displayName: 'Broken Chat',
      listChannels: vi.fn(async () => {
        throw new Error('Graph API 403 forbidden');
      }),
      sendTicketCard: vi.fn(async () => ({ status: 'delivered' as const, providerMessageId: 'm-2' })),
    };

    const ensureSpy = vi.fn(async () => {
      registerChatChannelProvider(healthyProvider);
      registerChatChannelProvider(brokenProvider);
    });

    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({
      ensureChatChannelProvidersRegistered: ensureSpy,
      listChatChannelProvidersImpl: undefined,
    }));

    const { listAvailableChatNotificationChannelsAction } = await import(BOARD_NOTIFICATION_ACTIONS_MODULE);

    const result = await listAvailableChatNotificationChannelsAction();

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual([
      {
        provider: 'healthy_chat',
        displayName: 'Healthy Chat',
        configured: true,
        available: true,
        channels: [
          {
            provider: 'healthy_chat',
            channelId: 'chan-tenant-1',
            displayName: 'Ops / Triage',
            ready: true,
            readinessStatus: 'ready',
          },
        ],
      },
      {
        provider: 'broken_chat',
        displayName: 'Broken Chat',
        configured: false,
        available: false,
        channels: [],
        remediationHint: {
          code: 'provider_error',
          message: 'Graph API 403 forbidden',
        },
      },
    ]);
    expect(hoisted.loggerWarnMock).toHaveBeenCalledTimes(1);
  });

  it('returns [] cleanly when the seam module fails to load', async () => {
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => {
      throw new Error('seam unavailable');
    });

    const { listAvailableChatNotificationChannelsAction } = await import(BOARD_NOTIFICATION_ACTIONS_MODULE);

    const result = await listAvailableChatNotificationChannelsAction();

    expect(result).toEqual([]);
    expect(hoisted.loggerWarnMock).toHaveBeenCalledTimes(1);
  });

  it('keeps S11 CE files free of direct ee/ imports', () => {
    const filesToCheck = [
      path.resolve(__dirname, '../../../../packages/tickets/src/actions/board-actions/boardNotificationActions.ts'),
      path.resolve(__dirname, '../../lib/eventBus/subscribers/internalNotificationSubscriber.ts'),
      path.resolve(__dirname, '../../lib/eventBus/subscribers/ticketEmailSubscriber.ts'),
    ];

    for (const filePath of filesToCheck) {
      const source = fs.readFileSync(filePath, 'utf8');
      expect(source, `${path.basename(filePath)} must not directly import ee/`).not.toMatch(
        /from\s+['"][^'"]*(?:^|\/)ee\/|import\(\s*['"][^'"]*(?:^|\/)ee\//
      );
      expect(source, `${path.basename(filePath)} must not directly import @alga-psa/ee-microsoft-teams`).not.toContain(
        '@alga-psa/ee-microsoft-teams'
      );
    }
  });
});
