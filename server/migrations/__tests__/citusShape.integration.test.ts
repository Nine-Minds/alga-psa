import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Knex } from 'knex';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../test-utils/dbConfig';

// Run the template model's real transaction against this suite's isolated database.
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async (tenant: string) => ({ knex: db, tenant }),
}));

const require = createRequire(import.meta.url);
const chain = process.env.TEST_MIGRATIONS_DIR || path.resolve(__dirname, '..');
const references = '20261215120000_convert_reference_tables.cjs';
const simple = '20261215120100_distribute_tenant_tables.cjs';
const special = '20261215120200_distribute_billing_and_interactions.cjs';
const { tables } = require('../../../scripts/lib/citus-shape-manifest.json');
const citus = process.env.TEST_DB_BACKEND === 'citus';
const referenceTables = [
  'countries', 'standard_boards', 'standard_categories', 'standard_invoice_templates',
  'standard_priorities', 'standard_service_types', 'standard_task_types',
  'system_interaction_types', 'tax_rate_thresholds', 'tenant_companies', 'time_period_settings',
];
const triggered = [
  'contract_line_service_fixed_config', 'contract_line_service_rate_tiers',
  'contract_line_service_usage_config', 'contract_line_services', 'interactions', 'usage_tracking',
];
let db: Knex;
let scratch: string;

beforeAll(async () => {
  wireLocalTestDbEnv();
  if (citus) {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'citus-shape-'));
    for (const file of fs.readdirSync(chain).filter(name => name.endsWith('.cjs') && name < references)) {
      fs.symlinkSync(path.join(chain, file), path.join(scratch, file));
    }
  }
  db = await createTestDbConnection({
    databaseName: `${process.env.TEST_DB_NAME || 'test_db'}_shape`,
    migrationsDir: scratch,
    runSeeds: false,
  });
}, 300_000);

afterAll(async () => {
  await db?.destroy();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

async function triggers() {
  return (await db.raw(`
    SELECT tgrelid::regclass::text AS name FROM pg_trigger
     WHERE tgname IN ('billing_semantics_mutation', 'validate_interaction_type_trigger')
       AND tgrelid::regclass::text = ANY(?::text[])
  `, [triggered])).rows.map((row: { name: string }) => row.name).sort();
}

async function checkReferences() {
  const snapshot = async () => (await db.raw(`
    SELECT table_name::text AS name, citus_table_type AS type,
           pg_relation_size(table_name)::int AS bytes, shardid
      FROM citus_tables JOIN pg_dist_shard ON logicalrelid = table_name
     WHERE table_name::text = ANY(?::text[]) ORDER BY 1
  `, [referenceTables])).rows;
  expect(await snapshot()).toEqual([]);
  const migration = require(path.join(chain, references));
  await migration.up(db);
  const converted = await snapshot();
  expect(converted).toEqual(referenceTables.map(name => ({
    name, type: 'reference', bytes: 0, shardid: expect.anything(),
  })));
  await migration.up(db);
  expect(await snapshot()).toEqual(converted);
}

async function checkDistribution(file: string, count: number) {
  const distributed = async (): Promise<{ name: string; column: string; colocated: boolean }[]> => (await db.raw(`
    SELECT table_name::text AS name, distribution_column AS column,
           colocation_id = (SELECT colocationid FROM pg_dist_partition
                             WHERE logicalrelid = 'tenants'::regclass) AS colocated
      FROM citus_tables WHERE citus_table_type = 'distributed'
  `)).rows;
  const before = new Set((await distributed()).map(row => row.name));
  await require(path.join(chain, file)).up(db);
  const added = (await distributed()).filter(row => !before.has(row.name));
  expect(added).toHaveLength(count);
  for (const { name, column, colocated } of added) {
    expect(tables[name], name).toBe('distributed');
    expect(column, name).toBe('tenant');
    expect(colocated, name).toBe(true);
  }
  return added.map(row => row.name);
}

if (citus) {
  it('retains local data when a reference conversion registers a local child', async () => {
    const { convertLocalReferenceTables } = require('../utils/citusDistribution.cjs');
    await db.raw('CREATE TABLE shape_parent (id int PRIMARY KEY)');
    await db.raw('CREATE TABLE shape_child (id int PRIMARY KEY REFERENCES shape_parent)');
    await db('shape_parent').insert({ id: 1 });
    await db('shape_child').insert({ id: 1 });
    await convertLocalReferenceTables(db, { tables: ['shape_parent'] });
    expect(await db('shape_child').pluck('id')).toEqual([1]);
    const heap = await db.raw("SELECT pg_relation_size('shape_parent')::int AS bytes");
    expect(heap.rows[0].bytes).toBeGreaterThan(0);
  });

  it('T002–T004 upgrades local data, clears orphans and colocates all 98 tenant tables', async () => {
    const tenant = randomUUID();
    const user_id = randomUUID();
    const interaction_id = randomUUID();
    const service_id = randomUUID();
    const period_id = randomUUID();
    const time_sheet_id = randomUUID();
    const template_id = randomUUID();
    await db('tenants').insert({ tenant, client_name: 'Shape', email: 'shape@example.com' });
    await db('users').insert({ tenant, user_id, username: 'shape', email: 'user@example.com', hashed_password: 'unused' });
    const job_id = randomUUID();
    const document_id = randomUUID();
    const association_id = randomUUID();
    const import_source_id = randomUUID();
    const template_line_id = randomUUID();
    const templateService = randomUUID();
    const localKeys = async () => (await db.raw(`
      SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
       WHERE contype = 'f' AND confrelid::regclass::text IN (
         'jobs', 'document_associations', 'contract_templates', 'contract_template_lines', 'interactions'
       ) ORDER BY conname
    `)).rows;
    const originalKeys = await localKeys();
    await db('jobs').insert({ tenant, job_id, type: 'import', status: 'pending' });
    await db('documents').insert({ tenant, document_id, user_id, created_by: user_id, document_name: 'Source' });
    await db('document_associations').insert({ tenant, association_id, document_id, entity_id: job_id, entity_type: 'job' });
    await db('import_sources').insert({ tenant, import_source_id, name: 'Shape', source_type: 'csv' });
    await db('import_jobs').insert({
      tenant, import_source_id, created_by: user_id, job_id, source_document_association_id: association_id,
    });
    await db('contract_templates').insert({ tenant, template_id, template_name: 'Shape', currency_code: 'USD' });
    await db('contract_template_lines').insert({ tenant, template_id, template_line_id, template_line_name: 'Shape' });
    const [{ id }] = await db('service_types').insert({ tenant, name: 'Shape' }).returning('id');
    await db('service_catalog').insert({
      tenant, service_id: templateService, service_name: 'Shape', billing_method: 'fixed', custom_service_type_id: id,
    });
    await db('contract_template_line_services').insert({ tenant, template_line_id, service_id: templateService });
    await db('contract_template_price_sets').insert({ tenant, template_id, currency_code: 'EUR' });
    const addPoolAndPrice = async (lineId: string) => {
      const bucket_id = randomUUID();
      const line = { tenant, template_line_id: lineId };
      await db('contract_template_line_buckets').insert({ ...line, bucket_id, total_minutes: 60 });
      await db('contract_template_line_bucket_services').insert({ ...line, bucket_id, service_id: templateService });
      await db('contract_template_prices').insert({
        ...line, template_id, currency_code: 'EUR', slot_key: lineId, slot_kind: 'line_base_rate', rate: 100,
      });
    };
    await addPoolAndPrice(template_line_id);
    await db('time_periods').insert({ tenant, period_id, start_date: '2026-12-14', end_date: '2026-12-21' });
    await db('time_sheets').insert({ tenant, user_id, period_id, id: time_sheet_id });
    await db('quote_document_templates').insert({ tenant, template_id, name: 'Shape', version: 1, templateAst: {} });
    await db('quote_document_template_assignments').insert({
      tenant, scope_type: 'tenant', template_source: 'custom', quote_document_template_id: template_id,
    });
    const { type_id } = await db('system_interaction_types').first('type_id');
    await db('interactions').insert({ tenant, user_id, type_id, interaction_id });
    await db('marketing_engagements').insert({ tenant, interaction_id });
    await db('contract_line_services').insert({ tenant, contract_line_id: randomUUID(), service_id });
    // Reproduce a legacy dangling service reference without touching other sessions.
    await db.transaction(async trx => {
      await trx.raw('SET LOCAL ROLE ??', [process.env.DB_USER_ADMIN || 'postgres']);
      await trx.raw('SET LOCAL session_replication_role = replica');
      await trx('time_entries').insert({
        tenant, user_id, service_id, time_sheet_id, work_date: '2026-12-15', work_timezone: 'UTC',
        start_time: '2026-12-15T10:00:00Z', end_time: '2026-12-15T11:00:00Z',
      });
    });
    expect(await triggers()).toEqual(triggered);
    await checkReferences();
    // Fail at the first heap check, after shard creation. Retrying must
    // still find all 82 tables pending and their original data intact.
    const failCleanup = ({ sql }: { sql: string }) => {
      if (sql.includes('SELECT pg_relation_size')) throw new Error('interrupted heap cleanup');
    };
    db.on('query', failCleanup);
    try {
      await expect(require(path.join(chain, simple)).up(db)).rejects.toThrow('interrupted heap cleanup');
    } finally {
      db.removeListener('query', failCleanup);
    }
    const distributed = await checkDistribution(simple, 82);
    expect((await db.raw("SELECT pg_relation_size('time_sheets')::int AS bytes")).rows[0].bytes).toBeGreaterThan(0);
    // A legacy entry_id-only FK could link an invoice to another tenant's
    // time. Refuse the upgrade without changing either side of that link.
    const { entry_id } = await db('time_entries').where({ tenant }).first('entry_id');
    const link = { tenant: randomUUID(), invoice_time_entry_id: randomUUID(), invoice_id: randomUUID(), entry_id };
    await db.transaction(async trx => {
      await trx.raw('SET LOCAL ROLE ??', [process.env.DB_USER_ADMIN || 'postgres']);
      await trx.raw('SET LOCAL session_replication_role = replica');
      await trx('invoice_time_entries').insert(link);
    });
    await expect(require(path.join(chain, special)).up(db)).rejects.toMatchObject({
      code: '23503', constraint: 'invoice_time_entries_entry_id_foreign',
    });
    expect(await db('invoice_time_entries').where(link).first()).toMatchObject(link);
    expect(await db('time_entries').where({ tenant, entry_id }).first('service_id')).toEqual({ service_id });
    await db('invoice_time_entries').where(link).del();
    distributed.push(...await checkDistribution(special, 16));
    await checkDistribution(simple, 0);
    await checkDistribution(special, 0);
    expect(await triggers()).toEqual([]);
    expect(await db('time_entries').where({ tenant }).select('service_id', 'time_sheet_id'))
      .toEqual([{ service_id: null, time_sheet_id }]);
    expect(await db('time_sheets').where({ tenant }).pluck('period_id')).toEqual([period_id]);
    expect(await db('time_periods').where({ tenant }).pluck('period_id')).toEqual([period_id]);
    expect(await db('quote_document_templates').where({ tenant }).pluck('template_id')).toEqual([template_id]);
    expect(await db('quote_document_template_assignments').where({ tenant }).pluck('quote_document_template_id'))
      .toEqual([template_id]);
    expect(await db('contract_line_services').where({ tenant }).pluck('service_id')).toEqual([service_id]);
    expect(await localKeys()).toEqual(originalKeys);
    expect(await db('jobs').where({ tenant }).pluck('job_id')).toEqual([job_id]);
    expect(await db('document_associations').where({ tenant }).pluck('association_id')).toEqual([association_id]);
    expect(await db('import_jobs').where({ tenant, job_id }).pluck('source_document_association_id')).toEqual([association_id]);
    expect(await db('contract_templates').where({ tenant }).pluck('template_id')).toEqual([template_id]);
    expect(await db('contract_template_lines').where({ tenant, template_id }).pluck('template_line_id')).toEqual([template_line_id]);
    expect(await db('contract_template_line_services').where({ tenant, template_line_id }).pluck('service_id')).toEqual([templateService]);
    for (const table of ['interactions', 'marketing_engagements']) {
      expect(await db(table).where({ tenant }).pluck('interaction_id')).toEqual([interaction_id]);
    }
    const heaps = await db.raw(`
      SELECT name FROM unnest(?::text[]) AS t(name) WHERE pg_relation_size(name::regclass) > 0
    `, [distributed]);
    expect(heaps.rows).toEqual([]);
    const keys = await db.raw(`SELECT conname FROM pg_constraint WHERE confdeltype = 'n'
      AND conname IN ('service_types_standard_service_type_id_foreign', 'interaction_types_system_type_id_foreign')`);
    expect(keys.rows).toHaveLength(2);

    const { checkImportJobReferences } = await import('@alga-psa/shared/lib/importJobReferences');
    for (const [table, key, id, column] of [
      ['jobs', 'job_id', job_id, 'job_id'],
      ['document_associations', 'association_id', association_id, 'source_document_association_id'],
    ] as const) {
      await expect(db.transaction(async trx => {
        await trx(table).where({ tenant, [key]: id }).del();
        await checkImportJobReferences(trx, tenant, column, [id]);
      })).rejects.toMatchObject({ code: '23503' });
      expect(await db(table).where({ tenant }).pluck(key)).toEqual([id]);
    }

    const { deleteInteractionRow } = await import('@alga-psa/shared/lib/interactions/deleteInteractionRow');
    expect(await db.transaction(trx => deleteInteractionRow(trx, tenant, interaction_id))).toBe(1);
    expect(await db('marketing_engagements').where({ tenant, interaction_id })).toHaveLength(0);

    const { removeContractLine } = await import('@alga-psa/billing/repositories/contractLineRepository');
    const { default: templates } = await import('@alga-psa/billing/models/contractTemplate');
    const localChildren = ['contract_template_line_buckets', 'contract_template_line_bucket_services', 'contract_template_prices'];
    // The service FK is NO ACTION. Cleanup must not run for a refused deletion.
    await expect(removeContractLine(db, tenant, template_id, template_line_id)).rejects.toMatchObject({ code: '23503' });
    const secondLine = randomUUID();
    await db('contract_template_lines').insert({ tenant, template_id, template_line_id: secondLine, template_line_name: 'Second' });
    await addPoolAndPrice(secondLine);
    await removeContractLine(db, tenant, template_id, secondLine);
    for (const table of [...localChildren, 'contract_template_lines']) {
      expect(await db(table).where({ tenant }).pluck('template_line_id'), table).toEqual([template_line_id]);
    }
    expect(await db('contract_template_price_sets').where({ tenant, template_id })).toHaveLength(1);
    await templates.delete(template_id, tenant);
    for (const table of [...localChildren, 'contract_template_line_services', 'contract_template_price_sets',
      'contract_template_lines', 'contract_templates']) {
      expect(await db(table).where({ tenant }), table).toHaveLength(0);
    }

    // T006: the billing lock migration must still skip every distributed table.
    await require('../20260904130000_billing_semantics_lock.cjs').up(db);
    expect((await db.raw(`SELECT tgname FROM pg_trigger JOIN pg_dist_partition ON logicalrelid = tgrelid
      WHERE partmethod = 'h' AND tgname = 'billing_semantics_mutation'`)).rows).toEqual([]);
  }, 120_000);
} else {
  it('T005 keeps the six triggers and single-column unique keys on PostgreSQL', async () => {
    expect(await triggers()).toEqual(triggered);
    const indexes = await db.raw(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
      AND indexdef LIKE 'CREATE UNIQUE INDEX%' AND indexname IN (
        'time_entries_entry_id_unique', 'contract_templates_template_id_unique',
        'usage_tracking_usage_id_unique', 'tax_components_tax_component_id_idx')`);
    expect(indexes.rows).toHaveLength(4);
  });
}
