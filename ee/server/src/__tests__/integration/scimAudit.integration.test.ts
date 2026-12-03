import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

import { createTestDbConnection } from '@ee/lib/testing/db-test-utils';
import { writeScimAudit } from '@ee/lib/scim/audit';

describe('SCIM audit writes', () => {
  let db: Knex;

  beforeAll(() => {
    db = createTestDbConnection();
  });

  afterAll(async () => {
    await db.destroy();
  });

  async function anyTenant(trx: Knex.Transaction): Promise<string> {
    const row = await tenantDb(trx, '__scim_audit_discovery__')
      .unscoped('tenants as t', 'SCIM audit test needs any tenant to attribute the audit row to')
      .select('t.tenant')
      .first();
    expect(row?.tenant).toBeTruthy();
    return row.tenant as string;
  }

  it('records the audit row and leaves the transaction usable', async () => {
    const trx = await db.transaction();
    try {
      const tenant = await anyTenant(trx);
      const recordId = randomUUID();
      const userId = randomUUID();

      await writeScimAudit(trx, tenant, userId, 'scim_connection_created', recordId, {
        enabled: true,
        tokenGeneration: 1,
      });

      const row = await tenantDb(trx, tenant).table('audit_logs')
        .where({ record_id: recordId })
        .first('tenant', 'operation', 'table_name', 'user_id');
      expect(row).toMatchObject({
        tenant,
        operation: 'scim_connection_created',
        table_name: 'scim_connections',
        user_id: userId,
      });

      // The enclosing transaction is still healthy, so the connection insert
      // that precedes this audit write in createScimConnection can commit.
      expect(await tenantDb(trx, tenant).table('tenants').where({ tenant }).first('tenant'))
        .toMatchObject({ tenant });
    } finally {
      await trx.rollback();
    }
  });

  it('accepts an explicit audit owner without a tenant connection setting', async () => {
    const pristine = createTestDbConnection();
    const trx = await pristine.transaction();
    try {
      const tenant = await anyTenant(trx);

      const recordId = randomUUID();
      await tenantDb(trx, tenant).table('audit_logs').insert({
          tenant,
          audit_id: randomUUID(),
          user_id: randomUUID(),
          operation: 'scim_connection_created',
          table_name: 'scim_connections',
          record_id: recordId,
          changed_data: JSON.stringify({}),
          details: JSON.stringify({}),
          timestamp: trx.fn.now(),
        });
      expect(await tenantDb(trx, tenant).table('audit_logs').where({ record_id: recordId }).first('tenant'))
        .toMatchObject({ tenant });
    } finally {
      await trx.rollback();
      await pristine.destroy();
    }
  });
});
