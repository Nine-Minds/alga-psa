import { afterAll, expect, it } from 'vitest';
import { MockActivityEnvironment } from '@temporalio/testing';
import { randomUUID } from 'node:crypto';
import { destroyAdminConnection, getAdminConnection } from '@alga-psa/db/admin';
import { createTestTenant, createTestUser } from './upgrade-test-fixtures';
import { runOnboardingSeeds } from '../onboarding-seeds-operations';
import { setupTenantDataInDB, rollbackTenantInDB } from '../tenant-operations';

afterAll(destroyAdminConnection);

it('repeating tenant setup preserves existing settings and completes successfully', async () => {
  const db = await getAdminConnection();
  const activity = new MockActivityEnvironment();
  const { tenantId } = await createTestTenant(db, { name: `Setup retry ${randomUUID()}`, productCode: 'algadesk' });
  try {
    const first = await activity.run(setupTenantDataInDB, { tenantId });
    expect(first.setupSteps).toContain('tenant_settings');
    await db('tenant_settings').where({ tenant: tenantId }).delete();
    const before = await db('tenant_email_settings').where({ tenant: tenantId }).first();
    expect(before).toBeTruthy();
    const second = await activity.run(setupTenantDataInDB, { tenantId });
    expect(second.setupSteps).toContain('tenant_settings');
    expect(await db('tenant_email_settings').where({ tenant: tenantId }).first()).toEqual(before);
    expect((await db('tenant_settings').where({ tenant: tenantId }).first()).onboarding_completed).toBe(false);

    await db('tenant_settings').where({ tenant: tenantId }).update({ onboarding_completed: true });
    const completed = await db('tenant_settings').where({ tenant: tenantId }).first();
    await activity.run(setupTenantDataInDB, { tenantId });
    expect(await db('tenant_settings').where({ tenant: tenantId }).first()).toEqual(completed);
    expect(await db('tenant_email_settings').where({ tenant: tenantId }).first()).toEqual(before);
  } finally {
    await activity.run(rollbackTenantInDB, tenantId);
    expect(await db('tenants').where({ tenant: tenantId }).first()).toBeUndefined();
  }
});

it('rollback removes a seeded AlgaDesk tenant with its roles and permissions', async () => {
  const db = await getAdminConnection();
  const activity = new MockActivityEnvironment();
  const { tenantId, clientId } = await createTestTenant(db, { name: `Seeded rollback ${randomUUID()}`, productCode: 'algadesk' });
  const owned = ['user_roles', 'role_permissions', 'permissions', 'roles'];
  await activity.run(runOnboardingSeeds, tenantId, 'algadesk');
  await createTestUser(db, { tenantId, email: `admin-${tenantId}@example.test`, roleName: 'Admin', msp: true });
  await activity.run(setupTenantDataInDB, { tenantId, clientId });
  for (const table of owned) {
    expect(await db(table).where({ tenant: tenantId }).first(), table).toBeTruthy();
  }

  await activity.run(rollbackTenantInDB, tenantId);

  for (const table of [...owned, 'tenants']) {
    expect(await db(table).where({ tenant: tenantId }).first(), table).toBeUndefined();
  }
});
