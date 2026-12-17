import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Yeastar ring-time path: a 30011 card event for a mapped extension turns
 * into one realtime message on that user's channel, and nothing at all for an
 * extension nobody owns.
 */
const mocks = vi.hoisted(() => {
  const makeBuilder = () => {
    const builder: any = { rows: [] as unknown[] };
    for (const method of ['where', 'whereIn', 'orderBy', 'limit', 'select', 'distinct']) {
      builder[method] = () => builder;
    }
    builder.first = async () => builder.rows[0] ?? null;
    builder.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.resolve(builder.rows).then(resolve, reject);
    return builder;
  };
  return {
    tenantScopes: [] as string[],
    tenantDb: vi.fn(() => ({ table: () => makeBuilder(), tenantJoin: vi.fn() })),
    knex: { raw: vi.fn((sql: string) => ({ sql })) },
    matchCallParty: vi.fn(),
    resolveCountry: vi.fn(async () => 'US'),
    providerConfig: vi.fn(),
    syncExtensions: vi.fn(async () => undefined),
    broadcast: vi.fn(async (_tenantId: string, _userId: string, _message: any) => undefined),
  };
});

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  runWithTenant: async (tenantId: string, fn: () => Promise<unknown>) => {
    mocks.tenantScopes.push(tenantId);
    return fn();
  },
  createTenantKnex: async () => ({ knex: mocks.knex }),
  tenantDb: mocks.tenantDb,
}));

vi.mock('@alga-psa/telephony', () => ({
  matchCallParty: mocks.matchCallParty,
  resolveTenantPhoneCountryCode: mocks.resolveCountry,
}));

vi.mock('@alga-psa/ee-yeastar/lib', () => ({
  getYeastarProviderConfig: mocks.providerConfig,
  userForExtension: (config: { extensions: Array<{ extension: string; userId: string | null }> }, extension: string) =>
    config.extensions.find((row) => row.extension === extension)?.userId ?? null,
  syncYeastarExtensions: mocks.syncExtensions,
}));

vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastTelephonyIncomingCall: mocks.broadcast,
}));

let handler: typeof import('./yeastarCallEventHandler');

const unmatched = { status: 'unmatched', contactId: null, clientId: null, candidates: [] };

const ringing = {
  kind: 'ringing' as const,
  extension: '1000',
  callId: 'call-9001',
  callerNumber: '5551234567',
  callerName: 'PBX Name',
  at: '2026-12-05T14:00:00.000Z',
};

beforeAll(async () => {
  process.env.EDITION = 'ee';
  handler = await import('./yeastarCallEventHandler');
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tenantScopes.length = 0;
  mocks.providerConfig.mockResolvedValue({
    row: {},
    config: {
      extensions: [
        { extension: '1000', userId: 'user-ada' },
        { extension: '1001', userId: null },
      ],
    },
  });
  mocks.matchCallParty.mockResolvedValue(unmatched);
});

describe('processYeastarCallEvent', () => {
  it('T008: a ring on a mapped extension broadcasts the card to that user only', async () => {
    await handler.processYeastarCallEvent({ tenantId: 'tenant-1', event: ringing });

    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    const [tenantId, userId, message] = mocks.broadcast.mock.calls[0];
    expect(tenantId).toBe('tenant-1');
    expect(userId).toBe('user-ada');
    expect(message.event).toBe('ringing');
    expect(message.call).toMatchObject({
      callId: 'call-9001',
      dn: '1000',
      numberE164: '+15551234567',
      callerName: 'PBX Name',
      matchStatus: 'unmatched',
      // Yeastar has no answer-on-behalf API, so the card never offers Answer.
      directControl: false,
      at: ringing.at,
    });
    expect(mocks.tenantScopes).toEqual(['tenant-1']);
  });

  it('T008: an unmapped extension broadcasts nothing', async () => {
    await handler.processYeastarCallEvent({
      tenantId: 'tenant-1',
      event: { ...ringing, extension: '1001' },
    });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('T008: a tenant with no yeastar row broadcasts nothing', async () => {
    mocks.providerConfig.mockResolvedValue(null);
    await handler.processYeastarCallEvent({ tenantId: 'tenant-1', event: ringing });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('T008: connected and ended close the card without looking anything up', async () => {
    for (const kind of ['connected', 'ended'] as const) {
      vi.clearAllMocks();
      mocks.providerConfig.mockResolvedValue({
        row: {},
        config: { extensions: [{ extension: '1000', userId: 'user-ada' }] },
      });
      await handler.processYeastarCallEvent({ tenantId: 'tenant-1', event: { ...ringing, kind } });
      expect(mocks.broadcast).toHaveBeenCalledTimes(1);
      expect(mocks.broadcast.mock.calls[0][2]).toEqual({
        event: kind,
        call: { callId: 'call-9001', participantId: 'call-9001', dn: '1000', provider: 'yeastar' },
      });
      expect(mocks.matchCallParty).not.toHaveBeenCalled();
      expect(mocks.resolveCountry).not.toHaveBeenCalled();
    }
  });

  it('F015: the refresh job syncs the extension map inside the tenant scope', async () => {
    await handler.refreshYeastarExtensions({ tenantId: 'tenant-1' });
    expect(mocks.syncExtensions).toHaveBeenCalledWith('tenant-1');
    expect(mocks.tenantScopes).toEqual(['tenant-1']);
  });

  it('T008: the job names are the ones the webhook and the worker enqueue', () => {
    expect(handler.YEASTAR_CALL_EVENT_JOB).toBe('process-yeastar-call-event');
    expect(handler.YEASTAR_EXTENSION_REFRESH_JOB).toBe('refresh-yeastar-extensions');
  });
});
