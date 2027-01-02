import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * Deletes a test tenant's users with the jobs they own, while the server under
 * test may still be enqueueing jobs for them. Inserting a job takes a lock on
 * its user, so locking the users first waits for jobs in flight and keeps new
 * ones out until the users are gone. The same holds for jobs and their details.
 */
export async function deleteTestUsersWithJobs(db: Knex, tenant: string): Promise<void> {
  await db.transaction(async (trx) => {
    const scoped = tenantDb(trx, tenant);
    await scoped.table('users').select('user_id').forUpdate();
    await scoped.table('jobs').select('job_id').forUpdate();
    await scoped.table('job_details').delete();
    await scoped.table('jobs').delete();
    await scoped.table('users').delete();
  });
}
