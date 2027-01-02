import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { authorizeRecordMutation } from '@alga-psa/authorization/recordMutationAuthorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';

it('holds the contact lock on the write connection and shares the unscoped tenant probe', async () => {
  const db = await createTestDbConnection({ recreate: false, runSeeds: false });
  const tenant = await createTenant(db, 'Record mutation lock');
  const userId = await createUser(db, tenant);
  const clientId = randomUUID();
  const contactId = randomUUID();
  const queries: string[] = [];
  const capture = ({ sql }: { sql: string }) => queries.push(sql);
  try {
    await db('clients').insert({ tenant, client_id: clientId, client_name: 'Lock test' });
    await db('contacts').insert({ tenant, contact_name_id: contactId, client_id: clientId, full_name: 'Lock test' });
    db.on('query', capture);
    await db.transaction(async (trx) => {
      const input = {
        tenant, user: { user_id: userId, user_type: 'internal' }, resourceType: 'contact',
        action: 'update', recordId: contactId, requestCache: new RequestLocalAuthorizationCache(),
      } as const;
      await authorizeRecordMutation(trx, input);
      await authorizeRecordMutation(trx, input);

      await expect(db.transaction(async (other) => {
        await other.raw("SET LOCAL lock_timeout = '150ms'");
        await other('contacts').where({ tenant, contact_name_id: contactId }).update({ client_id: null });
      })).rejects.toMatchObject({ code: '55P03' });

      await trx('contacts').where({ tenant, contact_name_id: contactId }).update({ full_name: 'Committed' });
    });
    expect(queries.filter((sql) => sql.includes('as "publishedAssignments"'))).toHaveLength(1);
    expect(queries.filter((sql) => /where "contacts"\."tenant".*for update/i.test(sql))).toHaveLength(2);
    await expect(db('contacts').where({ tenant, contact_name_id: contactId }).first())
      .resolves.toMatchObject({ full_name: 'Committed', client_id: clientId });
  } finally {
    db.off('query', capture);
    await db.destroy();
  }
}, 900_000);
