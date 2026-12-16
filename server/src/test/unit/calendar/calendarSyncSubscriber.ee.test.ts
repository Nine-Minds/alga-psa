import { beforeEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({
  providers: [] as any[],
  providerErrors: [] as Error[],
  storedEntryId: null as string | null,
  syncCalls: [] as Array<{ entryId: string; providerId: string }>,
  removedCopies: [] as Array<{ entryId: string; providerId: string }>,
}));

const eventHandlers = vi.hoisted(() => new Map<string, Set<(event: any) => Promise<void>>>());

vi.mock('@alga-psa/event-bus', () => ({
  getEventBus: () => ({
    subscribe: async (eventType: string, handler: (event: any) => Promise<void>) => {
      const handlers = eventHandlers.get(eventType) ?? new Set();
      handlers.add(handler);
      eventHandlers.set(eventType, handlers);
    },
  }),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({
    knex: vi.fn(),
    tenant: 'tenant-1',
  }),
  runWithTenant: async (_tenant: string, callback: () => Promise<any>) => callback(),
  tenantDb: () => ({
    table: () => ({
      where: (_column: string, entryId: string) => ({
        first: async () => entryId === shared.storedEntryId ? { entry_id: entryId } : undefined,
      }),
    }),
  }),
}));

vi.mock('@alga-psa/email', () => ({
  TenantEmailService: {
    sendEmail: vi.fn(async () => undefined),
  },
  StaticTemplateProcessor: class {},
}));

vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarProviderService', () => ({
  CalendarProviderService: class {
    async getProviders() {
      const error = shared.providerErrors.shift();
      if (error) throw error;
      return shared.providers;
    }
  },
}));

vi.mock('@alga-psa/ee-calendar/lib/services/calendar/CalendarSyncService', () => ({
  CalendarSyncService: class {
    async syncScheduleEntryToExternal(entryId: string, providerId: string) {
      shared.syncCalls.push({ entryId, providerId });
      return { success: true, externalEventId: `ext-${entryId}` };
    }

    async removeProviderCopy(entryId: string, providerId: string) {
      shared.removedCopies.push({ entryId, providerId });
    }
  },
}));

async function publish(eventType: string, payload: Record<string, any>) {
  const handlers = eventHandlers.get(eventType);
  if (!handlers) {
    return;
  }

  for (const handler of handlers) {
    await handler({
      id: `event-${eventType}`,
      timestamp: new Date().toISOString(),
      eventType,
      payload,
    });
  }
}

describe('enterprise calendarSyncSubscriber', () => {
  beforeEach(() => {
    eventHandlers.clear();
    shared.syncCalls.length = 0;
    shared.removedCopies.length = 0;
    shared.storedEntryId = null;
    shared.providerErrors.length = 0;
    shared.providers = [
      {
        id: 'provider-1',
        tenant: 'tenant-1',
        user_id: 'user-1',
        sync_direction: 'bidirectional',
      },
    ];
  });

  it('syncs assigned schedule entries to active providers when registered', async () => {
    const subscriberModule = await import('@alga-psa/ee-calendar/event-bus');

    await subscriberModule.registerCalendarSyncSubscriber();
    await publish('SCHEDULE_ENTRY_CREATED', {
      entryId: 'entry-1',
      tenantId: 'tenant-1',
      changes: {
        assignedUserIds: ['user-1'],
      },
    });

    expect(shared.syncCalls).toEqual([{ entryId: 'entry-1', providerId: 'provider-1' }]);
  });

  it('rejects a transient provider lookup failure so the event bus can redeliver it', async () => {
    const subscriberModule = await import('@alga-psa/ee-calendar/event-bus');
    shared.providerErrors.push(new Error(
      'Knex: Timeout acquiring a connection. The pool is probably full.',
    ));

    await subscriberModule.registerCalendarSyncSubscriber();
    const payload = {
      entryId: 'entry-retry',
      tenantId: 'tenant-1',
      changes: { assignedUserIds: ['user-1'] },
    };

    await expect(publish('SCHEDULE_ENTRY_CREATED', payload)).rejects.toThrow(
      'Timeout acquiring a connection',
    );
    expect(shared.syncCalls).toEqual([]);

    await publish('SCHEDULE_ENTRY_CREATED', payload);
    expect(shared.syncCalls).toEqual([
      { entryId: 'entry-retry', providerId: 'provider-1' },
    ]);
  });

  it('removes schedule entries from assigned calendars on delete events', async () => {
    const subscriberModule = await import('@alga-psa/ee-calendar/event-bus');

    await subscriberModule.registerCalendarSyncSubscriber();
    await publish('SCHEDULE_ENTRY_DELETED', {
      entryId: 'entry-2',
      tenantId: 'tenant-1',
      changes: {
        before: {
          assignedUserIds: ['user-1'],
        },
      },
    });

    expect(shared.removedCopies).toEqual([
      {
        entryId: 'entry-2',
        providerId: 'provider-1',
      },
    ]);
  });

  it('syncs the persisted master for a legacy occurrence deletion event', async () => {
    const subscriberModule = await import('@alga-psa/ee-calendar/event-bus');
    const masterId = '25e36019-eec5-4727-844f-8f6d580646ef';
    shared.storedEntryId = masterId;
    await subscriberModule.registerCalendarSyncSubscriber();
    await publish('SCHEDULE_ENTRY_DELETED', {
      entryId: `${masterId}_1804982400000`,
      tenantId: 'tenant-1',
      changes: { before: { assignedUserIds: ['user-1'] }, deleteType: 'single' },
    });

    expect(shared.syncCalls).toEqual([{ entryId: masterId, providerId: 'provider-1' }]);
    expect(shared.removedCopies).toEqual([]);
  });
});
