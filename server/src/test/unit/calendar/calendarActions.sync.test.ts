import { describe, expect, it, beforeEach, vi } from 'vitest';

const {
  mockCreateTenantKnex,
  mockRunWithTenant, mockRegisterWebhook, mockRenewWebhook
} = vi.hoisted(() => {
  return {
    mockRegisterWebhook: vi.fn(async () => undefined),
    mockRenewWebhook: vi.fn(async () => undefined),
    mockCreateTenantKnex: vi.fn(),
    mockRunWithTenant: vi.fn((_tenant: string, cb: () => Promise<any>) => cb()),
  };
});

// The concrete EE sync logic now lives in the ee-calendar package. The shared
// wrapper in @alga-psa/integrations only gates on edition and forwards to
// syncCalendarProviderImpl. Test the EE implementation directly with the
// service/adapter/db boundaries mocked so server-only deps stay out of jsdom.
vi.mock('@alga-psa/db', async () => ({
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
    scoped: (t: string) => conn(t),
    subquery: (t: string) => conn(t),
    parentScopedTable: (t: string) => conn(t),
    unscoped: (t: string) => conn(t),
    tenantJoin: (q: any, t: string, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(t) ?? q) : (q.join?.(t) ?? q),
    tenantJoinSubquery: (q: any, sub: any, _l?: any, _r?: any, o: any = {}) =>
      o?.type === 'left' ? (q.leftJoin?.(sub) ?? q) : (q.join?.(sub) ?? q),
    tenantWhereColumn: (q: any) => q,
  }),
  createTenantKnex: mockCreateTenantKnex,
  runWithTenant: mockRunWithTenant,
  withTransaction: async (knex: any, callback: (trx: any) => Promise<any>) => callback(knex),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: vi.fn(async () => undefined),
    getTenantSecret: vi.fn(async () => undefined),
  })),
}));

// Stub the heavy provider adapters (googleapis/axios/google-auth-library) so the
// EE actions module can be imported in jsdom without pulling server-only deps.
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/GoogleCalendarAdapter', () => ({
  GoogleCalendarAdapter: vi.fn().mockImplementation(function () { return ({
    connect: vi.fn(async () => undefined),
    registerWebhookSubscription: mockRegisterWebhook,
    renewWebhookSubscription: mockRenewWebhook,
  }); }),
}));

vi.mock('@alga-psa/ee-calendar/lib/services/calendar/providers/MicrosoftCalendarAdapter', () => ({
  MicrosoftCalendarAdapter: vi.fn().mockImplementation(function () { return ({
    connect: vi.fn(async () => undefined),
    registerWebhookSubscription: mockRegisterWebhook,
    renewWebhookSubscription: mockRenewWebhook,
  }); }),
}));

vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarWebhookMaintenanceService', () => ({
  CalendarWebhookMaintenanceService: vi.fn().mockImplementation(function () { return ({}); }),
}));

const mockGetProvider = vi.fn();
const mockUpdateProviderStatus = vi.fn();
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: vi.fn().mockImplementation(function () { return ({
    getProvider: mockGetProvider,
    updateProviderStatus: mockUpdateProviderStatus,
  }); })
}));

const mockSyncScheduleEntryToExternal = vi.fn();
const mockSyncExternalEventToSchedule = vi.fn();
vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService', () => ({
  CalendarSyncService: vi.fn().mockImplementation(function () { return ({
    syncScheduleEntryToExternal: mockSyncScheduleEntryToExternal,
    syncExternalEventToSchedule: mockSyncExternalEventToSchedule,
  }); })
}));

import {
  formatMicrosoftOAuthFailureForMailboxFlow,
  MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING,
  MicrosoftCalendarRefreshError,
  normalizeMicrosoftOAuthFailure,
} from '@alga-psa/shared/services/email/microsoftOAuthErrors';
import { syncCalendarProviderImpl } from '@alga-psa/ee-calendar/lib/actions/integrations/calendarActions';

const authUser = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' } as any;

function buildQuery(data: any[]) {
  const query: any = {
    where: vi.fn().mockImplementation((arg: any) => {
      if (typeof arg === 'function') {
        arg.call(query);
      }
      return query;
    }),
    andWhere: vi.fn().mockImplementation((arg: any) => {
      if (typeof arg === 'function') {
        arg.call(query);
      }
      return query;
    }),
    join: vi.fn().mockReturnThis(),
    select: vi.fn().mockResolvedValue(data),
    modify: vi.fn().mockImplementation((cb) => {
      cb({ andWhere: vi.fn() });
      return query;
    }),
    leftJoin: vi.fn().mockReturnThis(),
    whereNull: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
  };
  return query;
}

function setupKnex(mappings: any[], recentEntries: any[] = []) {
  const mappingQuery = buildQuery(mappings.map((mapping) => ({
    alga_last_modified: '2026-01-01T00:00:00.000Z',
    schedule_entry_updated_at: '2026-01-02T00:00:00.000Z',
    ...mapping,
  })));
  const recentQuery = buildQuery(recentEntries);
  const knexFn = vi.fn().mockImplementation((table: string) => {
    if (table === 'calendar_event_mappings' || table === 'calendar_event_mappings as cem') {
      return mappingQuery;
    }
    if (table === 'schedule_entries' || table === 'schedule_entries as se') {
      return recentQuery;
    }
    throw new Error(`Unexpected table: ${table}`);
  });
  Object.assign(knexFn, { raw: vi.fn().mockReturnValue('provider-id-binding') });
  mockCreateTenantKnex.mockResolvedValue({ knex: knexFn, tenant: 'tenant-1' });
  return { knexFn };
}

describe('syncCalendarProvider manual flows', () => {
  beforeEach(() => {
    process.env.EDITION = 'enterprise';
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';

    mockRegisterWebhook.mockReset();
    mockRenewWebhook.mockReset();
    mockCreateTenantKnex.mockReset();
    mockRunWithTenant.mockReset();
    mockGetProvider.mockReset();
    mockUpdateProviderStatus.mockReset();
    mockSyncScheduleEntryToExternal.mockReset();
    mockSyncExternalEventToSchedule.mockReset();
    mockRunWithTenant.mockImplementation((_tenant: string, cb: () => Promise<any>) => cb());
  });

  it('T363/T364: EE-owned sync flows continue to operate against existing calendar provider rows after the ownership move', async () => {
    setupKnex([{ schedule_entry_id: 'entry-1', external_event_id: 'ext-1' }]);

    mockGetProvider.mockResolvedValue({
      id: 'provider-1',
      tenant: 'tenant-1',
      user_id: 'user-1',
      provider_type: 'google',
      sync_direction: 'bidirectional',
      last_sync_at: null,
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });

    mockSyncScheduleEntryToExternal.mockResolvedValue({ success: true, externalEventId: 'ext-1' });
    mockSyncExternalEventToSchedule.mockResolvedValue({ success: true, scheduleEntryId: 'entry-1' });

    const result = await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-1');

    expect(result).toEqual({ success: true, started: true });
    await vi.waitFor(() => {
      expect(mockSyncScheduleEntryToExternal).toHaveBeenCalledWith('entry-1', 'provider-1', true);
      expect(mockSyncExternalEventToSchedule).toHaveBeenCalledWith('ext-1', 'provider-1', false);
      expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
        'provider-1',
        expect.objectContaining({ status: 'connected' })
      );
    });
  });

  it.each(['google', 'microsoft'] as const)(
    'reconciles %s provider-authored notes before any write and preserves mapping identity', async (providerType) => {
      setupKnex([{
        schedule_entry_id: 'stable-entry',
        external_event_id: 'stable-event',
        alga_last_modified: '2026-09-28T10:00:00.000Z',
        schedule_entry_updated_at: '2026-09-28T10:00:00.000Z',
      }]);
      mockGetProvider.mockResolvedValue({
        id: `provider-${providerType}`, tenant: 'tenant-1', user_id: 'user-1', provider_type: providerType,
        sync_direction: 'bidirectional',
        provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      });
      mockSyncExternalEventToSchedule.mockImplementation(async () => ({
        success: true, scheduleEntryId: 'stable-entry',
      }));

      expect(await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, `provider-${providerType}`))
        .toEqual({ success: true, started: true });
      await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalled());

      expect(mockSyncExternalEventToSchedule).toHaveBeenCalledWith('stable-event', `provider-${providerType}`, false);
      expect(mockSyncScheduleEntryToExternal).not.toHaveBeenCalled();
      expect(mockSyncExternalEventToSchedule.mock.invocationCallOrder[0])
        .toBeLessThan(mockSyncScheduleEntryToExternal.mock.invocationCallOrder[0] ?? Infinity);
      // Provider-authored note content and marker provenance are consumed by
      // CalendarSyncService's mapper; a stable pull result must not cause a
      // redundant write that can erase those notes.
    }
  );

  it.each(['google', 'microsoft'] as const)(
    'does not re-push a %s marker/category-only echo on repeated manual sync', async (providerType) => {
      setupKnex([{
        schedule_entry_id: 'stable-entry', external_event_id: 'stable-event',
        alga_last_modified: '2026-09-28T10:00:00.000Z',
        schedule_entry_updated_at: '2026-09-28T10:00:00.000Z',
      }]);
      mockGetProvider.mockResolvedValue({
        id: `provider-${providerType}`, tenant: 'tenant-1', user_id: 'user-1', provider_type: providerType,
        sync_direction: 'bidirectional',
        provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      });
      mockSyncExternalEventToSchedule.mockResolvedValue({
        success: true, skipped: true, reason: 'Only Alga calendar metadata changed',
      });

      for (let index = 0; index < 2; index++) {
        await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, `provider-${providerType}`);
        await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledTimes(index + 1));
      }

      expect(mockSyncExternalEventToSchedule).toHaveBeenCalledTimes(2);
      expect(mockSyncScheduleEntryToExternal).not.toHaveBeenCalled();
    }
  );

  it('pushes local-only edits only after checking the provider version', async () => {
    setupKnex([{
      schedule_entry_id: 'local-edit', external_event_id: 'external-edit',
      alga_last_modified: '2026-09-27T10:00:00.000Z',
      schedule_entry_updated_at: '2026-09-28T10:00:00.000Z',
    }]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-google', tenant: 'tenant-1', user_id: 'user-1', provider_type: 'google',
      sync_direction: 'bidirectional',
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
    mockSyncExternalEventToSchedule.mockResolvedValue({ success: true, skipped: true, reason: 'External version already synchronized' });
    mockSyncScheduleEntryToExternal.mockResolvedValue({ success: true, externalEventId: 'external-edit' });

    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-google');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalled());
    expect(mockSyncExternalEventToSchedule).toHaveBeenCalledWith('external-edit', 'provider-google', false);
    expect(mockSyncScheduleEntryToExternal).toHaveBeenCalledWith('local-edit', 'provider-google', true);
    expect(mockSyncExternalEventToSchedule.mock.invocationCallOrder[0])
      .toBeLessThan(mockSyncScheduleEntryToExternal.mock.invocationCallOrder[0]);
  });

  it.each(['google', 'microsoft'] as const)(
    'preserves a pending local edit and performs no write when %s inbound reconciliation fails', async (providerType) => {
      setupKnex([{
        schedule_entry_id: 'pending-local-edit', external_event_id: 'failed-pull',
        alga_last_modified: '2026-09-27T10:00:00.000Z',
        schedule_entry_updated_at: '2026-09-28T10:00:00.000Z',
      }]);
      mockGetProvider.mockResolvedValue({
        id: `provider-${providerType}`, tenant: 'tenant-1', user_id: 'user-1', provider_type: providerType,
        sync_direction: 'bidirectional',
        provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      });
      mockSyncExternalEventToSchedule.mockResolvedValue({
        success: false, error: 'Provider read failed before reconciliation',
      });

      await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, `provider-${providerType}`);
      await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
        `provider-${providerType}`, expect.objectContaining({ status: 'error', errorMessage: expect.stringContaining('Provider read failed') })
      ));
      expect(mockSyncExternalEventToSchedule).toHaveBeenCalledWith('failed-pull', `provider-${providerType}`, false);
      expect(mockSyncScheduleEntryToExternal).not.toHaveBeenCalled();
    }
  );

  it.each(['google', 'microsoft'] as const)(
    'does not issue a second access-rejection push for %s', async (providerType) => {
      setupKnex([{
        schedule_entry_id: 'read-only', external_event_id: 'read-only-event',
        alga_last_modified: '2026-09-28T10:00:00.000Z',
        schedule_entry_updated_at: '2026-09-28T10:00:00.000Z',
      }]);
      mockGetProvider.mockResolvedValue({
        id: `provider-${providerType}`, tenant: 'tenant-1', user_id: 'user-1', provider_type: providerType,
        sync_direction: 'bidirectional',
        provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      });
      mockSyncExternalEventToSchedule.mockResolvedValue({
        success: true, skipped: true, reason: 'Provider user cannot edit this entry',
      });

      await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, `provider-${providerType}`);
      await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalled());
      expect(mockSyncScheduleEntryToExternal).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['7000215', 'invalid_client_secret'],
    ['7000222', 'expired_client_secret'],
  ] as const)('stores the mapped AADSTS%s message verbatim when the sync throws', async (_code, kind) => {
    const mapped = formatMicrosoftOAuthFailureForMailboxFlow(kind);
    setupKnex([{ schedule_entry_id: 'entry-1', external_event_id: 'ext-1' }]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-1', tenant: 'tenant-1', user_id: 'user-1', provider_type: 'microsoft',
      sync_direction: 'bidirectional',
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
    mockSyncExternalEventToSchedule.mockRejectedValue(
      Object.assign(new Error(mapped), { microsoftOAuthFailureKind: kind })
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-1');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-1', { status: 'error', errorMessage: mapped }
    ));
  });

  it('recognises a mapped message by its code prefix even without the kind property', async () => {
    setupKnex([{ schedule_entry_id: 'entry-1', external_event_id: 'ext-1' }]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-1', tenant: 'tenant-1', user_id: 'user-1', provider_type: 'microsoft',
      sync_direction: 'bidirectional',
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
    const mapped = 'aadsts_7000222_expired_secret: Microsoft rejected the client secret.';
    mockSyncExternalEventToSchedule.mockRejectedValue(new Error(mapped));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-1');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-1', { status: 'error', errorMessage: mapped }
    ));
  });

  it('keeps retry guidance and references when a pull returns a normalized refresh error', async () => {
    setupKnex([{ schedule_entry_id: 'entry-1', external_event_id: 'ext-1' }]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-1', tenant: 'tenant-1', user_id: 'user-1', provider_type: 'microsoft',
      sync_direction: 'bidirectional',
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
    const failure = new MicrosoftCalendarRefreshError(normalizeMicrosoftOAuthFailure('refresh', {
      trace_id: 'a26b337d-3d2c-4e83-b169-676a8d087663',
    }, { status: 503 }), true);
    mockSyncExternalEventToSchedule.mockResolvedValue({ success: false, error: failure.message });

    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-1');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-1', { status: 'error', errorMessage: failure.message }
    ));
  });

  it('clears the refresh failure after sync while retaining the independent category warning', async () => {
    setupKnex([]);
    const warning = MICROSOFT_CALENDAR_CATEGORY_CONSENT_WARNING;
    mockGetProvider.mockResolvedValue({
      id: 'provider-1', tenant: 'tenant-1', user_id: 'user-1', provider_type: 'microsoft',
      sync_direction: 'from_external',
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
      error_message: new MicrosoftCalendarRefreshError(normalizeMicrosoftOAuthFailure('refresh', null, {
        status: 503,
      }), true).message,
    });

    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-1');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-1', { status: 'connected', lastSyncAt: expect.any(String), errorMessage: warning }
    ));
  });

  it('still falls back to the generic message for an unrecognised error', async () => {
    setupKnex([{ schedule_entry_id: 'entry-1', external_event_id: 'ext-1' }]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-1', tenant: 'tenant-1', user_id: 'user-1', provider_type: 'microsoft',
      sync_direction: 'bidirectional',
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });
    mockSyncExternalEventToSchedule.mockRejectedValue(new Error('aadsts_unknown_code: something odd'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-1');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-1', { status: 'error', errorMessage: 'Failed to sync calendar provider.' }
    ));
  });

  it('only pulls external events when provider direction is from_external', async () => {
    setupKnex([{ schedule_entry_id: 'entry-2', external_event_id: 'ext-2' }]);

    mockGetProvider.mockResolvedValue({
      id: 'provider-2',
      tenant: 'tenant-1',
      user_id: 'user-1',
      provider_type: 'microsoft',
      sync_direction: 'from_external',
      last_sync_at: null,
      provider_config: { accessToken: 'access-token', refreshToken: 'refresh-token' },
    });

    mockSyncScheduleEntryToExternal.mockResolvedValue({ success: true });
    mockSyncExternalEventToSchedule.mockResolvedValue({ success: true });

    const result = await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-2');

    expect(result).toEqual({ success: true, started: true });
    await vi.waitFor(() => {
      expect(mockSyncScheduleEntryToExternal).not.toHaveBeenCalled();
      expect(mockSyncExternalEventToSchedule).toHaveBeenCalledWith('ext-2', 'provider-2', false);
    });
  });

  it('refuses to sync a provider that never completed OAuth authorization', async () => {
    setupKnex([{ schedule_entry_id: 'entry-3', external_event_id: 'ext-3' }]);

    mockGetProvider.mockResolvedValue({
      id: 'provider-3',
      tenant: 'tenant-1',
      user_id: 'user-1',
      provider_type: 'microsoft',
      sync_direction: 'bidirectional',
      last_sync_at: null,
      provider_config: {},
    });

    const result = await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-3');

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/OAuth authorization/i);
    expect(mockSyncScheduleEntryToExternal).not.toHaveBeenCalled();
    // The guard must not stamp an error status either — the provider simply
    // isn't ready yet, and onboarding renders status messages verbatim.
    expect(mockUpdateProviderStatus).not.toHaveBeenCalled();
  });
  it.each([true, false])('preserves an existing Microsoft subscription during manual sync (existing=%s)', async existing => {
    setupKnex([]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-subscription', tenant: 'tenant-1', user_id: 'user-1',
      provider_type: 'microsoft', sync_direction: 'from_external',
      provider_config: { clientId: 'client', accessToken: 'access', refreshToken: 'refresh',
        ...(existing ? { webhookSubscriptionId: 'original-subscription' } : {}) },
    });
    expect(await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-subscription'))
      .toEqual({ success: true, started: true });
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-subscription', expect.objectContaining({ status: 'connected' })));
    expect(mockRenewWebhook).toHaveBeenCalledTimes(existing ? 1 : 0);
    expect(mockRegisterWebhook).toHaveBeenCalledTimes(existing ? 0 : 1);
  });

  it('reports a failed Microsoft renewal without replacing the live subscription', async () => {
    setupKnex([]);
    mockGetProvider.mockResolvedValue({
      id: 'provider-subscription', tenant: 'tenant-1', user_id: 'user-1',
      provider_type: 'microsoft', sync_direction: 'from_external',
      provider_config: { clientId: 'client', accessToken: 'access', refreshToken: 'refresh',
        webhookSubscriptionId: 'original-subscription' },
    });
    mockRenewWebhook.mockRejectedValueOnce(new Error('Temporary provider outage'));
    await syncCalendarProviderImpl(authUser, { tenant: 'tenant-1' }, 'provider-subscription');
    await vi.waitFor(() => expect(mockUpdateProviderStatus).toHaveBeenCalledWith(
      'provider-subscription', expect.objectContaining({ status: 'error' })));
    expect(mockRegisterWebhook).not.toHaveBeenCalled();
  });

});
