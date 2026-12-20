import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex from 'knex';

vi.mock('@alga-psa/email', () => ({ TenantEmailService: { getInstance: vi.fn() } }));

import { listTenantsWithDuePostFlips, listTenantsWithStaleTargets } from '../src/lib/posts';
import { listTenantsWithDueSequenceSteps, sendDueSequenceStepsInternal } from '../src/lib/sequences';

const NOW = new Date('2026-01-10T12:00:00.000Z');

// Real query compilation over a stubbed connection: no database is contacted.
const db = knex({ client: 'pg' });
const queries: Array<{ sql: string; bindings: unknown[] }> = [];
let rows: Array<Record<string, unknown>> = [];
Object.assign(db.client, {
  acquireConnection: async () => ({}),
  releaseConnection: async () => undefined,
  _query: async (_connection: unknown, query: { sql: string; bindings: unknown[]; response?: unknown }) => {
    queries.push({ sql: query.sql, bindings: query.bindings });
    query.response = { command: 'SELECT', rowCount: rows.length, rows, fields: [] };
    return query;
  },
});

beforeEach(() => {
  queries.length = 0;
  rows = [];
});

afterAll(async () => {
  await db.destroy();
});

describe('marketing fan-out discovery queries', () => {
  it.each([
    {
      name: 'due post flips',
      run: () => listTenantsWithDuePostFlips(db, NOW),
      root: 't',
      join: '"p"."tenant" = "t"."tenant" and "p"."post_id" = "t"."post_id"',
      bindings: ['scheduled', 'draft', NOW.toISOString()],
    },
    {
      name: 'stale targets',
      run: () => listTenantsWithStaleTargets(db, 48, NOW),
      root: 't',
      join: '"p"."tenant" = "t"."tenant" and "p"."post_id" = "t"."post_id"',
      bindings: ['awaiting-manual-publish', '2026-01-08T12:00:00.000Z'],
    },
    {
      name: 'due sequence steps',
      run: () => listTenantsWithDueSequenceSteps(db, NOW),
      root: 'e',
      join: '"s"."tenant" = "e"."tenant" and "s"."sequence_id" = "e"."sequence_id"',
      bindings: ['active', 'active', NOW.toISOString()],
    },
  ])('$name: one query, every join on tenant, suspended tenants filtered', async ({ run, root, join, bindings }) => {
    rows = [{ tenant: 'tenant-a' }, { tenant: 'tenant-b' }];

    await expect(run()).resolves.toEqual(['tenant-a', 'tenant-b']);

    expect(queries).toHaveLength(1);
    const [{ sql, bindings: actual }] = queries;
    expect(sql).toContain(`select distinct "${root}"."tenant"`);
    expect(sql).toContain(join);
    expect(sql).toContain(`inner join "tenants" as "tn" on "tn"."tenant" = "${root}"."tenant"`);
    expect(sql).toContain('"tn"."suspended_at" is null');
    expect(actual).toEqual(bindings);
  });
});

describe('sendDueSequenceStepsInternal send configuration', () => {
  it('does not resolve the base URL or secret when nothing is due', async () => {
    const baseUrl = vi.fn(() => 'https://public.example.test');
    const signingSecret = vi.fn(() => 'secret');

    await expect(sendDueSequenceStepsInternal(db, 'tenant-a', { baseUrl, signingSecret, now: NOW }))
      .resolves.toEqual({ sent: 0, completed: 0, stopped: 0, failed: 0, skipped: 0 });

    expect(baseUrl).not.toHaveBeenCalled();
    expect(signingSecret).not.toHaveBeenCalled();
  });

  it('fails before claiming anything when a step is due and a resolver throws', async () => {
    rows = [{ enrollment_id: 'enrollment-1' }];

    await expect(sendDueSequenceStepsInternal(db, 'tenant-a', {
      baseUrl: () => { throw new Error('no base URL'); },
      signingSecret: 'secret',
      now: NOW,
    })).rejects.toThrow('no base URL');

    expect(queries).toHaveLength(1);
  });
});
