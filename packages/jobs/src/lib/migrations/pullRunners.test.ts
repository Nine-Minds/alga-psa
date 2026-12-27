/**
 * T024 — which address the Connect tab shows, and where it comes from.
 *
 * The claim worth testing is not that a row can be written: it is that the
 * *runners* are what the dialog reads, that an address stops being advertised
 * when the process that reported it goes away, and that an administrator's own
 * list replaces the lookup entirely. A wrong address here is a customer
 * allowlisting the wrong thing and a pull that never connects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MIGRATION_PULL_RUNNERS_TABLE,
  PULL_RUNNER_STALE_MS,
  livePullRunnerAddresses,
  recordPullRunner,
  removePullRunner,
  startPullRunnerHeartbeat,
} from './pullRunners';
import {
  ALLOW_PRIVATE_ADDRESSES_ENV,
  ADDRESS_ECHO_URL_ENV,
  MANUAL_OUTBOUND_ADDRESSES_ENV,
  PROXY_URL_ENV,
  PROXY_USERNAME_ENV,
  loadPullOutboundPolicy,
  manualOutboundAddresses,
  addressEchoUrl,
} from './pullDeployment';

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getAppSecret: vi.fn(async (name: string) => (name === 'migration_pull_proxy_password' ? 'proxy-secret' : undefined)),
  })),
}));

interface RunnerRow {
  runner_id: string;
  runner_kind: string;
  address: string | null;
  updated_at: Date;
}

/** Just enough knex for this table: an upsert, a delete and a filtered read. */
function fakeKnex(rows: RunnerRow[]) {
  const knex = ((table: string) => {
    expect(table).toBe(MIGRATION_PULL_RUNNERS_TABLE);
    const state: { since?: Date; notNull?: string; where?: Record<string, unknown> } = {};
    const builder: Record<string, unknown> = {
      insert: (row: RunnerRow) => ({
        onConflict: () => ({
          merge: async () => {
            const existing = rows.find((candidate) => candidate.runner_id === row.runner_id);
            const stored = { ...row, updated_at: new Date() };
            if (existing) Object.assign(existing, stored);
            else rows.push(stored);
            return 1;
          },
        }),
      }),
      where: (...args: unknown[]) => {
        if (args.length === 3 && args[0] === 'updated_at') state.since = args[2] as Date;
        else state.where = args[0] as Record<string, unknown>;
        return builder;
      },
      whereNotNull: (column: string) => { state.notNull = column; return builder; },
      select: async () => rows.filter((row) => {
        if (state.since && row.updated_at <= state.since) return false;
        if (state.notNull === 'address' && row.address === null) return false;
        return true;
      }),
      delete: async () => {
        const id = (state.where as { runner_id?: string } | undefined)?.runner_id;
        const index = rows.findIndex((row) => row.runner_id === id);
        if (index >= 0) rows.splice(index, 1);
        return index >= 0 ? 1 : 0;
      },
    };
    return builder;
  }) as unknown as { fn: { now: () => Date } };
  // `recordPullRunner` stamps `updated_at` with knex's own now().
  knex.fn = { now: () => new Date() };
  return knex as never;
}

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const key of [
    ALLOW_PRIVATE_ADDRESSES_ENV, ADDRESS_ECHO_URL_ENV,
    MANUAL_OUTBOUND_ADDRESSES_ENV, PROXY_URL_ENV, PROXY_USERNAME_ENV,
  ]) delete process.env[key];
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.useRealTimers();
});

describe('the addresses the Connect tab shows', () => {
  it('lists what live runners reported, de-duplicated', async () => {
    const rows: RunnerRow[] = [];
    const knex = fakeKnex(rows);
    await recordPullRunner(knex, { runnerId: 'worker-a', runnerKind: 'temporal-worker', address: '203.0.113.9' });
    await recordPullRunner(knex, { runnerId: 'worker-b', runnerKind: 'temporal-worker', address: '198.51.100.4' });
    // Two pods behind the same NAT address report the same one.
    await recordPullRunner(knex, { runnerId: 'worker-c', runnerKind: 'temporal-worker', address: '203.0.113.9' });

    expect(await livePullRunnerAddresses(knex)).toEqual(['198.51.100.4', '203.0.113.9']);
  });

  it('forgets a runner that stopped heartbeating, without anything noticing it went', async () => {
    const rows: RunnerRow[] = [
      { runner_id: 'worker-old', runner_kind: 'temporal-worker', address: '203.0.113.9', updated_at: new Date(Date.now() - PULL_RUNNER_STALE_MS - 60_000) },
      { runner_id: 'worker-new', runner_kind: 'temporal-worker', address: '198.51.100.4', updated_at: new Date() },
    ];
    expect(await livePullRunnerAddresses(fakeKnex(rows))).toEqual(['198.51.100.4']);
  });

  it('shows nothing rather than a guess while a runner has no address yet', async () => {
    const rows: RunnerRow[] = [];
    const knex = fakeKnex(rows);
    // An installation with no echo endpoint still registers; the dialog then
    // says it does not know the address.
    await recordPullRunner(knex, { runnerId: 'server-1', runnerKind: 'server', address: null });
    expect(rows).toHaveLength(1);
    expect(await livePullRunnerAddresses(knex)).toEqual([]);
  });

  it('replaces the row of a runner that restarted under the same name', async () => {
    const rows: RunnerRow[] = [];
    const knex = fakeKnex(rows);
    await recordPullRunner(knex, { runnerId: 'worker-a', runnerKind: 'temporal-worker', address: '203.0.113.9' });
    await recordPullRunner(knex, { runnerId: 'worker-a', runnerKind: 'temporal-worker', address: '198.51.100.4' });

    expect(rows).toHaveLength(1);
    expect(await livePullRunnerAddresses(knex)).toEqual(['198.51.100.4']);
    await removePullRunner(knex, 'worker-a');
    expect(rows).toEqual([]);
  });
});

describe('a runner publishing its own address', () => {
  it('reports at once, keeps reporting, and takes itself out on shutdown', async () => {
    vi.useFakeTimers();
    const rows: RunnerRow[] = [];
    const knex = fakeKnex(rows);
    let lookups = 0;
    const heartbeat = startPullRunnerHeartbeat({
      connection: async () => knex,
      runnerKind: 'temporal-worker',
      runnerId: 'worker-a',
      intervalMs: 60_000,
      lookupAddress: async () => { lookups += 1; return '203.0.113.9'; },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(lookups).toBe(1);
    expect(rows[0]).toMatchObject({ runner_id: 'worker-a', address: '203.0.113.9' });

    // The address is re-checked, because a redeployment can move the runner.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(lookups).toBe(4);

    await heartbeat.stop();
    expect(rows).toEqual([]);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(lookups).toBe(4);
  });

  it('keeps running when the lookup fails, and says so once', async () => {
    const rows: RunnerRow[] = [];
    const errors: unknown[] = [];
    const heartbeat = startPullRunnerHeartbeat({
      connection: async () => fakeKnex(rows),
      runnerKind: 'server',
      runnerId: 'server-1',
      lookupAddress: async () => { throw new Error('the echo endpoint is unreachable'); },
      onError: (error) => errors.push(error),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(errors).toHaveLength(1);
    await heartbeat.stop();
  });
});

describe('the deployment settings behind a pull', () => {
  it('allows nothing by default: public addresses, no proxy', async () => {
    expect(await loadPullOutboundPolicy({})).toEqual({ allowPrivateAddresses: false });
    expect(manualOutboundAddresses({})).toEqual([]);
    expect(addressEchoUrl({})).toBeNull();
  });

  it('permits private addresses only when the setting says so', async () => {
    expect((await loadPullOutboundPolicy({ [ALLOW_PRIVATE_ADDRESSES_ENV]: 'true' })).allowPrivateAddresses).toBe(true);
    expect((await loadPullOutboundPolicy({ [ALLOW_PRIVATE_ADDRESSES_ENV]: 'false' })).allowPrivateAddresses).toBe(false);
    expect((await loadPullOutboundPolicy({ [ALLOW_PRIVATE_ADDRESSES_ENV]: 'maybe' })).allowPrivateAddresses).toBe(false);
  });

  it('takes the proxy password from the deployment\'s secrets, never from a setting', async () => {
    const policy = await loadPullOutboundPolicy({
      [PROXY_URL_ENV]: 'http://pull-egress-proxy:3128',
      [PROXY_USERNAME_ENV]: 'squid',
    });
    expect(policy.proxy).toEqual({
      url: 'http://pull-egress-proxy:3128',
      username: 'squid',
      password: 'proxy-secret',
    });
  });

  it('reads an administrator\'s own address list, which replaces the lookup', () => {
    expect(manualOutboundAddresses({ [MANUAL_OUTBOUND_ADDRESSES_ENV]: ' 203.0.113.9 , 198.51.100.4 ' }))
      .toEqual(['203.0.113.9', '198.51.100.4']);
  });
});
