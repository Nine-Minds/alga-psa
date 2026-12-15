import { randomUUID } from 'node:crypto';
import knexFactory, { type Knex } from 'knex';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { auditLog } from '@alga-psa/db';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createTenant } from '../../../test-utils/testDataFactory';

const describeDb = await describeWithDb();

describeDb('audit tenant ownership on a reused PostgreSQL connection', () => {
  let setup: Knex;
  let pooled: Knex;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    setup = await createTestDbConnection({ databaseName: 'audit_tenant_reuse_test' });
    tenantA = await createTenant(setup, 'Audit connection A');
    tenantB = await createTenant(setup, 'Audit connection B');
    // One physical connection makes reuse deterministic.
    pooled = knexFactory({
      client: 'pg',
      connection: setup.client.config.connection as Knex.StaticConnectionConfig,
      pool: { min: 0, max: 1 },
    });
  }, 300_000);

  afterAll(async () => {
    await pooled?.destroy();
    await setup?.destroy();
  });

  it('keeps the explicit audit owner when a previous tenant remains in session state', async () => {
    const recordId = randomUUID();
    await pooled.raw('select set_config(?, ?, false)', ['app.current_tenant', tenantA]);
    const before = await pooled.raw("select current_setting('app.current_tenant') as tenant");
    expect(before.rows[0].tenant).toBe(tenantA);

    await auditLog(pooled, {
      tenant: tenantB,
      operation: 'AUDIT_TENANT_REUSE_TEST',
      tableName: 'audit_logs',
      recordId,
      changedData: {},
      details: {},
    });

    const row = await pooled('audit_logs').where({ record_id: recordId }).first('tenant');
    expect(row).toMatchObject({ tenant: tenantB });
    const after = await pooled.raw("select current_setting('app.current_tenant') as tenant");
    expect(after.rows[0].tenant).toBe(tenantA);

    await pooled('audit_logs').where({ record_id: recordId }).del();
  });

  it('rejects a missing audit owner instead of silently skipping the event', async () => {
    await expect(auditLog(pooled, {
      tenant: '',
      operation: 'AUDIT_TENANT_REUSE_TEST',
      tableName: 'audit_logs',
      recordId: randomUUID(),
      changedData: {},
      details: {},
    })).rejects.toThrow('tenantDb requires a tenant id');
  });
});
