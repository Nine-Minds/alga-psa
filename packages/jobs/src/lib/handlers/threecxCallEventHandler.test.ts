import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A 3CX Call Control event for a mapped extension turns into one realtime
 * message on that user's channel. The payload itself (and the agent's client
 * access, which bounds it) is covered in @alga-psa/telephony — what matters
 * here is the extension mapping and the channel it publishes on.
 */
type FakeBuilder = {
  calls: Array<[string, unknown[]]>;
  rows: unknown[];
  [method: string]: any;
};

const mocks = vi.hoisted(() => {
  const tables = new Map<string, unknown[]>();
  const builders: FakeBuilder[] = [];
  const makeBuilder = (name: string): FakeBuilder => {
    const builder: FakeBuilder = { calls: [], rows: tables.get(name) ?? [] };
    for (const method of ['where', 'whereIn', 'orderBy', 'limit', 'select', 'distinct']) {
      builder[method] = (...args: unknown[]) => {
        builder.calls.push([method, args]);
        return builder;
      };
    }
    builder.first = async (...args: unknown[]) => {
      builder.calls.push(['first', args]);
      return builder.rows[0] ?? null;
    };
    builder.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.resolve(builder.rows).then(resolve, reject);
    builders.push(builder);
    return builder;
  };
  return {
    tables,
    builders,
    tenantScopes: [] as string[],
    tenantJoin: vi.fn(),
    tenantDb: vi.fn((_knex: unknown, _tenant: string) => ({
      table: (expression: string) => makeBuilder(expression.split(' ')[0]),
      tenantJoin: (...args: unknown[]) => (mocks.tenantJoin as any)(...args),
    })),
    knex: { raw: vi.fn((sql: string) => ({ sql })) },
    matchCallParty: vi.fn(),
    resolveCountry: vi.fn(async () => 'US'),
    providerConfig: vi.fn(),
    broadcast: vi.fn(async () => undefined),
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

vi.mock('@alga-psa/ee-threecx/lib', () => ({
  getThreecxProviderConfig: mocks.providerConfig,
  userForExtension: (config: { extensions: Array<{ dn: string; userId: string | null }> }, dn: string) =>
    config.extensions.find((row) => row.dn === dn)?.userId ?? null,
}));

vi.mock('@alga-psa/notifications/realtime/internalNotificationBroadcaster', () => ({
  broadcastTelephonyIncomingCall: mocks.broadcast,
}));

let handler: typeof import('./threecxCallEventHandler');

const ringing = {
  kind: 'ringing' as const,
  dn: '101',
  participantId: 'p-1',
  callId: 'call-1',
  partyCallerId: '5551234567',
  partyCallerName: 'PBX Name',
  at: '2026-09-15T10:00:00.000Z',
};

const unmatched = { status: 'unmatched', contactId: null, clientId: null, candidates: [] };

beforeAll(async () => {
  process.env.EDITION = 'ee';
  handler = await import('./threecxCallEventHandler');
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tables.clear();
  mocks.builders.length = 0;
  mocks.tenantScopes.length = 0;
  mocks.providerConfig.mockResolvedValue({
    row: {},
    config: { extensions: [{ dn: '101', userId: 'user-101' }, { dn: '102', userId: null }] },
  });
  mocks.matchCallParty.mockResolvedValue(unmatched);
});

describe('processThreecxCallEvent', () => {
  it('T045: drops an event for a DN with no mapped user', async () => {
    await handler.processThreecxCallEvent({ tenantId: 'tenant-1', event: { ...ringing, dn: '102' } });
    await handler.processThreecxCallEvent({ tenantId: 'tenant-1', event: { ...ringing, dn: '999' } });

    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.matchCallParty).not.toHaveBeenCalled();
    expect(mocks.tenantScopes).toEqual(['tenant-1', 'tenant-1']);
  });

  it('T051: publishes on the mapped user channel only, inside the tenant scope', async () => {
    await handler.processThreecxCallEvent({ tenantId: 'tenant-1', event: ringing });

    expect(mocks.broadcast).toHaveBeenCalledTimes(1);
    const [tenant, userId, message] = mocks.broadcast.mock.calls[0] as unknown as [string, string, any];
    expect(tenant).toBe('tenant-1');
    expect(userId).toBe('user-101');
    expect(message.event).toBe('ringing');
    expect(message.call).toMatchObject({ callId: 'call-1', dn: '101', matchStatus: 'unmatched' });
    expect(mocks.resolveCountry).toHaveBeenCalledWith(mocks.knex, 'tenant-1');
    expect(mocks.matchCallParty).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1', defaultCountryCode: 'US' }),
    );
  });

  it('T052: connected and ended publish the minimal call without any lookup', async () => {
    await handler.processThreecxCallEvent({ tenantId: 'tenant-1', event: { ...ringing, kind: 'ended' } });

    expect(mocks.broadcast).toHaveBeenCalledWith('tenant-1', 'user-101', {
      event: 'ended',
      call: { callId: 'call-1', participantId: 'p-1', dn: '101', provider: '3cx' },
    });
    expect(mocks.matchCallParty).not.toHaveBeenCalled();
    expect(mocks.resolveCountry).not.toHaveBeenCalled();
  });
});
