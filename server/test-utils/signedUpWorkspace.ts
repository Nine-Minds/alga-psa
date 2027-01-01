import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Knex } from 'knex';
import { MockActivityEnvironment } from '@temporalio/testing';
import { createTenantComplete } from '../../ee/server/src/lib/testing/tenant-creation';

export type Edition = 'community' | 'enterprise';
export interface Workspace { tenant: string; admin: string; email: string }

/** The hosted signup's own steps. Named at run time: the worker compiles under its own module settings. */
const hosted = (file: string) => import(/* @vite-ignore */ resolve(__dirname, '../../ee/temporal-workflows/src/db', file));

/** What each edition runs when somebody signs up, and nothing else. */
export async function signUp(db: Knex, edition: Edition, name: string): Promise<Workspace> {
  // The opportunity workflows need a table only the Enterprise migrations create; this lane may run on either schema.
  const enterpriseSchema = await db.schema.hasTable('tenant_workflow_schedule');
  const include = (seed: string): boolean => enterpriseSchema || !seed.startsWith('10_');
  const email = `admin-${randomUUID()}@example.test`;
  const { runOnboardingSeeds } = await hosted('onboarding-seeds-operations.ts');
  if (edition === 'community') {
    const created = await createTenantComplete(db, { tenantName: name, clientName: name, companyName: name,
      adminUser: { firstName: 'Dana', lastName: 'Admin', email, password: 'Passw0rd!test' } });
    await runOnboardingSeeds(created.tenantId, 'psa', { include, log: { info: () => undefined, error: console.error } });
    return { tenant: created.tenantId, admin: created.adminUserId, email };
  }
  const activity = new MockActivityEnvironment();
  const { createTenantInDB, setupTenantDataInDB } = await hosted('tenant-operations.ts'), { createAdminUserInDB } = await hosted('user-operations.ts');
  const created = await activity.run(createTenantInDB as any, { tenantName: name, companyName: name, email, productCode: 'psa' }) as { tenantId: string; clientId: string };
  await activity.run(runOnboardingSeeds as any, created.tenantId, 'psa', { include });
  const user = await activity.run(createAdminUserInDB as any, { tenantId: created.tenantId, email, firstName: 'Dana', lastName: 'Admin', clientId: created.clientId }) as { userId: string };
  await activity.run(setupTenantDataInDB as any, { tenantId: created.tenantId, adminUserId: user.userId, clientId: created.clientId });
  return { tenant: created.tenantId, admin: user.userId, email };
}
