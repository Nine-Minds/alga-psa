import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  matchesBoardNotificationRuleFilters,
  type BoardNotificationRuleFilterFields,
} from '@alga-psa/shared/lib/tickets/boardNotificationRules';
import {
  clearChatChannelProvidersForTest,
  registerChatChannelProvider,
} from '@alga-psa/shared/lib/notifications/chatChannelProvider';

const BASE_FILTERS: BoardNotificationRuleFilterFields = {
  only_when_unassigned: false,
  exclude_automated_alerts: false,
  filter_priority_ids: [],
  filter_category_ids: [],
  filter_ticket_origins: [],
};

describe('matchesBoardNotificationRuleFilters (unit)', () => {
  it('returns true for unfiltered rules even when ticketContext is omitted or null', () => {
    expect(matchesBoardNotificationRuleFilters(BASE_FILTERS)).toBe(true);
    expect(matchesBoardNotificationRuleFilters(BASE_FILTERS, null)).toBe(true);
    expect(matchesBoardNotificationRuleFilters(BASE_FILTERS, { assignedTo: 'u-1' })).toBe(true);
  });

  it('requires ticketContext and an empty/null assignedTo when only_when_unassigned is true', () => {
    const rule: BoardNotificationRuleFilterFields = { ...BASE_FILTERS, only_when_unassigned: true };
    expect(matchesBoardNotificationRuleFilters(rule)).toBe(false);
    expect(matchesBoardNotificationRuleFilters(rule, null)).toBe(false);
    expect(matchesBoardNotificationRuleFilters(rule, {})).toBe(true);
    expect(matchesBoardNotificationRuleFilters(rule, { assignedTo: null })).toBe(true);
    expect(matchesBoardNotificationRuleFilters(rule, { assignedTo: '' })).toBe(true);
    expect(matchesBoardNotificationRuleFilters(rule, { assignedTo: '   ' })).toBe(true);
    expect(matchesBoardNotificationRuleFilters(rule, { assignedTo: 'user-123' })).toBe(false);
  });

  it('excludes RMM sources, recurring origin, and automated email metadata when exclude_automated_alerts is true', () => {
    const rule: BoardNotificationRuleFilterFields = { ...BASE_FILTERS, exclude_automated_alerts: true };
    expect(matchesBoardNotificationRuleFilters(rule)).toBe(true);
    expect(matchesBoardNotificationRuleFilters(rule, { source: 'ninjaone' })).toBe(false);
    expect(matchesBoardNotificationRuleFilters(rule, { source: 'Huntress' })).toBe(false);
    expect(matchesBoardNotificationRuleFilters(rule, { ticketOrigin: 'recurring' })).toBe(false);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        ticketOrigin: 'inbound_email',
        emailMetadata: { automated: { isAutomated: true } },
      })
    ).toBe(false);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        source: 'email',
        ticketOrigin: 'inbound_email',
        emailMetadata: { automated: { isAutomated: false } },
      })
    ).toBe(true);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        source: 'portal',
        ticketOrigin: 'client_portal',
      })
    ).toBe(true);
  });

  it('evaluates priority, category, and case-insensitive ticket origin filters', () => {
    const rule: BoardNotificationRuleFilterFields = {
      ...BASE_FILTERS,
      filter_priority_ids: ['p-high', 'p-crit'],
      filter_category_ids: ['c-net'],
      filter_ticket_origins: ['inbound_email', 'client_portal'],
    };
    expect(matchesBoardNotificationRuleFilters(rule)).toBe(false);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        priorityId: 'p-high',
        categoryId: 'c-net',
        ticketOrigin: '  CLIENT_PORTAL ',
      })
    ).toBe(true);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        priorityId: 'p-low',
        categoryId: 'c-net',
        ticketOrigin: 'client_portal',
      })
    ).toBe(false);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        priorityId: 'p-high',
        categoryId: null,
        ticketOrigin: 'client_portal',
      })
    ).toBe(false);
    expect(
      matchesBoardNotificationRuleFilters(rule, {
        priorityId: 'p-high',
        categoryId: 'c-net',
        ticketOrigin: 'api',
      })
    ).toBe(false);
  });
});

describe('boardNotificationActions CE chat channel provider guard (unit)', () => {
  beforeEach(() => {
    vi.resetModules();
    clearChatChannelProvidersForTest();
  });

  afterEach(() => {
    clearChatChannelProvidersForTest();
    vi.doUnmock('@alga-psa/core/features');
    vi.doUnmock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders');
    vi.doUnmock('@alga-psa/db');
    vi.doUnmock('@alga-psa/auth');
  });

  it('does not import the EE seam in CE (!isEnterprise) and rejects unregistered chat providers cleanly', async () => {
    const ensureSpy = vi.fn(async () => {
      registerChatChannelProvider({
        id: 'teams',
        displayName: 'Microsoft Teams',
        listChannels: async () => ({
          provider: 'teams',
          displayName: 'Microsoft Teams',
          configured: true,
          available: true,
          channels: [],
        }),
        sendTicketCard: async () => ({ status: 'delivered', providerMessageId: 'm-1' }),
      });
    });

    vi.doMock('@alga-psa/core/features', () => ({ isEnterprise: false }));
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({
      ensureChatChannelProvidersRegistered: ensureSpy,
    }));
    vi.doMock('@alga-psa/db', () => ({
      auditLog: vi.fn(),
      createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: 't-1' })),
      tenantDb: vi.fn(),
      withTransaction: vi.fn(),
    }));
    vi.doMock('@alga-psa/auth', () => ({
      withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u-1' }, { tenant: 't-1' }, ...args),
      hasPermission: vi.fn(async () => true),
    }));

    const { saveBoardNotificationSettings } = await import(
      '../../../../packages/tickets/src/actions/board-actions/boardNotificationActions'
    );
    const { isActionMessageError, getErrorMessage } = await import('@alga-psa/ui/lib/errorHandling');

    const result = await saveBoardNotificationSettings('board-1', {
      rules: [
        {
          notify_on_create: true,
          chat_channels: [{ provider: 'teams', channelId: 'ch-1' }],
        },
      ],
    });

    expect(ensureSpy).not.toHaveBeenCalled();
    expect(isActionMessageError(result)).toBe(true);
    expect(getErrorMessage(result as any)).toContain('unavailable or unknown chat channel provider');
  });

  it('invokes ensureChatChannelProvidersRegistered in EE (isEnterprise) before validating providers', async () => {
    const ensureSpy = vi.fn(async () => {
      registerChatChannelProvider({
        id: 'teams',
        displayName: 'Microsoft Teams',
        listChannels: async () => ({
          provider: 'teams',
          displayName: 'Microsoft Teams',
          configured: true,
          available: true,
          channels: [],
        }),
        sendTicketCard: async () => ({ status: 'delivered', providerMessageId: 'm-1' }),
      });
    });

    const withTransactionMock = vi.fn(async () => {
      throw new Error('Board not found');
    });

    vi.doMock('@alga-psa/core/features', () => ({ isEnterprise: true }));
    vi.doMock('@alga-psa/ee-stubs/lib/notifications/chatChannelProviders', () => ({
      ensureChatChannelProvidersRegistered: ensureSpy,
    }));
    vi.doMock('@alga-psa/db', () => ({
      auditLog: vi.fn(),
      createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: 't-1' })),
      tenantDb: vi.fn(),
      withTransaction: withTransactionMock,
    }));
    vi.doMock('@alga-psa/auth', () => ({
      withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'u-1' }, { tenant: 't-1' }, ...args),
      hasPermission: vi.fn(async () => true),
    }));

    const { saveBoardNotificationSettings } = await import(
      '../../../../packages/tickets/src/actions/board-actions/boardNotificationActions'
    );
    const { isActionMessageError, getErrorMessage } = await import('@alga-psa/ui/lib/errorHandling');

    const result = await saveBoardNotificationSettings('board-1', {
      rules: [
        {
          notify_on_create: true,
          chat_channels: [{ provider: 'teams', channelId: 'ch-1' }],
        },
      ],
    });

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(withTransactionMock).toHaveBeenCalledTimes(1);
    expect(isActionMessageError(result)).toBe(true);
    expect(getErrorMessage(result as any)).toContain('Board not found');
  });
});
