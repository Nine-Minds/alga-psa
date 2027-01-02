import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';
import { deleteTestUsersWithJobs } from '../e2e/utils/deleteTestUsers';

/**
 * API E2E cleanup runs against a live server. A job it committed between the
 * delete of `jobs` and the delete of `users` failed the cleanup on
 * `jobs_tenant_user_id_foreign`.
 */
describe('deleteTestUsersWithJobs', () => {
  let db: Knex;

  beforeAll(async () => {
    db = await createTestDbConnection();
  }, 600_000);

  afterAll(async () => {
    await db?.destroy();
  });

  const count = async (tenant: string, table: string) =>
    Number((await tenantDb(db, tenant).table(table).count('* as n').first())?.n);

  /** Resolves once some session waits for a lock that `pid` holds. */
  async function waitUntilBlockedBy(pid: number) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { rows } = await db.raw(
        'SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid)) LIMIT 1', [pid]);
      if (rows.length) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('The cleanup never waited for the open job transaction');
  }

  it('waits for a job being inserted, and deletes it with its user', async () => {
    const tenant = await createTenant(db, 'Cleanup race');
    const otherTenant = await createTenant(db, 'Cleanup bystander');
    const userId = await createUser(db, tenant);
    await createUser(db, otherTenant);

    const server = await db.transaction();
    let cleanup: Promise<unknown> | undefined;
    try {
      const { rows: [{ pid }] } = await server.raw('SELECT pg_backend_pid() AS pid');
      const jobId = randomUUID();
      const jobs = tenantDb(server, tenant);
      await jobs.table('jobs').insert({ tenant, job_id: jobId, type: 'race', status: 'pending', user_id: userId });
      await jobs.table('job_details').insert({ tenant, job_id: jobId, step_name: 'step', status: 'pending' });

      cleanup = deleteTestUsersWithJobs(db, tenant).then(() => null, (error) => error);
      await waitUntilBlockedBy(pid);
      await server.commit();
    } finally {
      if (!server.isCompleted()) await server.rollback();
    }

    expect(await cleanup).toBeNull();
    expect(await count(tenant, 'job_details')).toBe(0);
    expect(await count(tenant, 'jobs')).toBe(0);
    expect(await count(tenant, 'users')).toBe(0);
    expect(await count(otherTenant, 'users')).toBe(1);
  });
});
