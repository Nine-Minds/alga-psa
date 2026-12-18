import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';
import { listPaymentTerms, resolveAssignedTerm } from '@alga-psa/shared/billingClients/tenantPaymentTerms';

const require = createRequire(import.meta.url);
const migration = require('../20261214160000_tenant_payment_terms.cjs');
const sortOrderMigration = require('../20261218010000_add_sort_order_to_tenant_payment_terms.cjs');

it('supports repeatable migration, sort_order backfill, tenant isolation and in-place changes', async () => {
  wireLocalTestDbEnv();
  const db = await createTestDbConnection({ databaseName: 'tenant_payment_terms_migration_test', runSeeds: false });
  try {
    await sortOrderMigration.down(db);
    await sortOrderMigration.down(db);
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
    const otherTenant = randomUUID();
    const term = { tenant, name: 'Net 20', kind: 'days', days: 20 };
    const [id] = await db('tenant_payment_terms').insert(term).returning('payment_term_id');
    await expect(db('tenant_payment_terms').insert(term)).rejects.toMatchObject({ code: '23505' });
    await expect(db('tenant_payment_terms').insert({ ...term, name: 'Bad', days: -1 })).rejects.toMatchObject({ code: '23514' });
    await expect(db('tenant_payment_terms').insert({ ...term, name: 'net 20' })).rejects.toMatchObject({ code: '23505' });
    await db('tenant_payment_terms').insert({ ...term, tenant: otherTenant });
    const [alpha] = await db('tenant_payment_terms').insert({ tenant, name: 'alpha 10', kind: 'days', days: 10 }).returning('payment_term_id');
    const [zeta] = await db('tenant_payment_terms').insert({ tenant, name: 'Zeta 60', kind: 'days', days: 60 }).returning('payment_term_id');

    // Run sort_order migration twice to verify deterministic backfill + idempotency.
    await sortOrderMigration.up(db);
    await sortOrderMigration.up(db);
    expect(await db.schema.hasColumn('tenant_payment_terms', 'sort_order')).toBe(true);

    const backfilled = await listPaymentTerms(db, tenant, true);
    const customNames = backfilled.slice(5).map(item => [item.name, item.sortOrder]);
    expect(customNames).toEqual([
      ['alpha 10', 1],
      ['Net 20', 2],
      ['Zeta 60', 3],
    ]);

    // Custom sort_order ordering is respected by listPaymentTerms and preserved on re-running up().
    await db('tenant_payment_terms').where({ tenant, payment_term_id: zeta.payment_term_id }).update({ sort_order: 1 });
    await db('tenant_payment_terms').where({ tenant, payment_term_id: alpha.payment_term_id }).update({ sort_order: 2 });
    await db('tenant_payment_terms').where({ tenant, payment_term_id: id.payment_term_id }).update({ sort_order: 3 });
    await sortOrderMigration.up(db);
    const reordered = await listPaymentTerms(db, tenant, true);
    expect(reordered.slice(5).map(item => item.name)).toEqual(['Zeta 60', 'alpha 10', 'Net 20']);

    // Repeatable down + up restores deterministic backfill cleanly.
    await sortOrderMigration.down(db);
    await sortOrderMigration.down(db);
    expect(await db.schema.hasColumn('tenant_payment_terms', 'sort_order')).toBe(false);
    await sortOrderMigration.up(db);
    expect((await listPaymentTerms(db, tenant, true)).slice(5).map(item => item.name)).toEqual(['alpha 10', 'Net 20', 'Zeta 60']);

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
