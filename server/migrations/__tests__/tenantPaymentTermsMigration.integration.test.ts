import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';
import { resolveAssignedTerm } from '@alga-psa/shared/billingClients/tenantPaymentTerms';

const migration = createRequire(import.meta.url)('../20261214160000_tenant_payment_terms.cjs');

it('supports repeatable migration, tenant isolation and in-place changes', async () => {
  wireLocalTestDbEnv();
  const db = await createTestDbConnection({ databaseName: 'tenant_payment_terms_migration_test', runSeeds: false });
  try {
    await migration.down(db);
    await migration.down(db);
    await migration.up(db);
    await migration.up(db);
    if ((await db.raw("select 1 from pg_extension where extname='citus'")).rows.length) {
      const rows = (await db.raw(`select colocationid from pg_dist_partition
        where logicalrelid in ('tenants'::regclass, 'tenant_payment_terms'::regclass)`)).rows;
      expect(rows).toHaveLength(2);
      expect(rows[0].colocationid).toBe(rows[1].colocationid);
    }
    const tenant = randomUUID();
    const term = { tenant, name: 'Net 20', kind: 'days', days: 20 };
    const [id] = await db('tenant_payment_terms').insert(term).returning('payment_term_id');
    await expect(db('tenant_payment_terms').insert(term)).rejects.toMatchObject({ code: '23505' });
    await expect(db('tenant_payment_terms').insert({ ...term, name: 'Bad', days: -1 })).rejects.toMatchObject({ code: '23514' });
    await expect(db('tenant_payment_terms').insert({ ...term, name: 'net 20' })).rejects.toMatchObject({ code: '23505' });
    await db('tenant_payment_terms').insert({ ...term, tenant: randomUUID() });
    const original = await resolveAssignedTerm(db, tenant, id.payment_term_id, 'net_14');
    expect(original.source).toBe('profile');
    await db('tenant_payment_terms').where({ tenant, ...id }).update({ days: 25, is_active: false });
    const [replacement] = await db('tenant_payment_terms').insert(term).returning('payment_term_id');
    expect(replacement.payment_term_id).not.toBe(id.payment_term_id);
    expect((await resolveAssignedTerm(db, tenant, null, id.payment_term_id)).term.rule.days).toBe(25);
    expect(original.term.rule.days).toBe(20);
    expect((await resolveAssignedTerm(db, randomUUID(), id.payment_term_id, 'net_14')).source).toBe('client');
  } finally {
    await db.destroy();
  }
}, 600_000);
