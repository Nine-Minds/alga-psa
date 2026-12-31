// The EE workflow-task source is tested here: a test inside packages/user-activities
// that imports ee/server would make the package depend on it (a circular dependency).
import knexFactory from 'knex';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityType } from '@alga-psa/types';
import { fetchWorkflowTaskActivities } from '../../../../../ee/server/src/user-activities/workflowTasks.server';

const mocks = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: mocks.db, tenant: TENANT }),
  withTransaction: async (_db: unknown, run: (trx: unknown) => unknown) => run(mocks.db),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const queries: string[] = [];

beforeEach(() => {
  queries.length = 0;
  const db = knexFactory({ client: 'pg' });
  Object.assign(db.client, {
    acquireConnection: async () => ({}),
    releaseConnection: async () => undefined,
    _query: async (_connection: unknown, query: any) => {
      queries.push(query.sql);
      const rows = query.sql.includes('count(') ? [{ count: '0' }] : [];
      return { ...query, response: { command: 'SELECT', rows, rowCount: rows.length, fields: [] } };
    },
  });
  mocks.db = db;
});

describe('workflow tasks, which have no client', () => {
  it('returns nothing under a client filter, and asks nothing', async () => {
    for (const filters of [{ clientIds: ['c1', 'c2'] }, { clientId: 'c1' }]) {
      await expect(fetchWorkflowTaskActivities(USER, TENANT, filters)).resolves.toEqual([]);
    }
    expect(queries).toEqual([]);
  });

  it('asks the database without one', async () => {
    await fetchWorkflowTaskActivities(USER, TENANT, { types: [ActivityType.NOTIFICATION] });
    expect(queries.length).toBeGreaterThan(0);
  });
});
