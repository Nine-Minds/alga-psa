import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_211_COLUMNS, AMP_211_TABLES, AMP_212_COLUMNS, AMP_212_TABLES, AMP_213_TABLES, AMP_ALLOWLISTED_TABLES, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';

let storage: LocalStorageProvider, db: Knex, directory: string;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishEvent: vi.fn(() => { throw new Error('event during transfer'); }), publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async (tenant: string) => ({ knex: db, tenant }),
}));

vi.mock('@alga-psa/db/admin', async original => ({ ...await original<typeof import('@alga-psa/db/admin')>(), getAdminConnection: async () => db }));

import { ampTestDatabaseName, openAmpTestDatabase } from '../../../test-utils/ampTestDatabase';
import { rowsAsAtSource } from '../../../test-utils/commerceFixture';
import { CONTRACT_TEMPLATE_TABLES, contractFromTemplate, leaveDeletedRecords, seedContractTemplates } from '../../../test-utils/contractTemplatesFixture';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { DB_SETUP_HOOK_TIMEOUT_MS } from '../../../test-utils/dbSetupHookTimeout';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { cloneTemplateDefaultDiscounts } from '@alga-psa/billing/lib/billing/utils/templateClone';
import { templateAmountSlotKey } from '@alga-psa/shared/billingClients/templateAmounts';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { tenantDb } from '@alga-psa/db';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

beforeAll(async () => {
  // The Citus lane has no database of its own for a suite; every suite there builds one.
  db = process.env.TEST_DB_BACKEND === 'citus' ? await createTestDbConnection({ runSeeds: false }) : openAmpTestDatabase(ampTestDatabaseName());
  directory = await mkdtemp(join(tmpdir(), 'amp-contract-templates-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
}, DB_SETUP_HOOK_TIMEOUT_MS);
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  await db?.destroy();
});

async function emptyTenant(): Promise<{ tenant: string; user: string }> {
  const tenant = randomUUID(), user = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Care MSP', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await db('users').insert({ tenant, user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  return { tenant, user };
}
const templated = async () => {
  const owner = await emptyTenant();
  return { ...owner, id: await seedContractTemplates(db, owner) };
};

async function exportPackage(tenant: string, name: string) {
  const path = join(directory, `${name}.amp`), notes: WorkspaceExclusionNote[] = [];
  const service = new AmpExportService(db, tenant);
  let rowCounts: Record<string, number> = {};
  await service.withTenantOwnerSnapshot({ includeFiles: true, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
    const result = await service.writeAmpPackage(snapshot);
    rowCounts = result.rowCounts;
    try { await copyFile(result.path, path); } finally { await result.dispose(); }
  });
  return { path, notes, rowCounts };
}

async function transfer(path: string) {
  const target = randomUUID(), installer = new AmpWorkspaceImportService(db);
  const digest = (await preflightWorkspaceTransfer(db, path, target)).package.sha256;
  const { migrationJobId } = await installer.importPackage({ packagePath: path, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
  try {
    await installer.dispatch(target, migrationJobId, digest, async data => {
      const id = randomUUID();
      await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
      return id;
    });
  } finally { vi.unstubAllEnvs(); }
  const own = (table: string): any => ownRows(tenantDb(db, target), table);
  expect((await own('migration_record_outcomes').where({ action: 'failed' })).map((row: any) => row.errors)).toEqual([]);
  const job = await own('migration_jobs').first();
  expect(job.state, job.error).toBe('completed');
  return { target, own, activate: () => installer.activate(target, migrationJobId, digest),
    report: async () => (await own('migration_reports').where({ report_type: 'transfer' }).first()).summary };
}

/** The package as a build that knew nothing of 2.11 wrote it. */
function asOlder(path: string, name: string): string {
  const older = join(directory, `${name}.amp`), reader = new AmpSqliteReader(path);
  try {
    const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of AMP_ALLOWLISTED_TABLES) {
      if (table === 'amp_manifest' || table === 'protected_files' || ([...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES] as string[]).includes(table)) continue;
      rows[table] = reader.allRows(table as AmpTable).map(row => Object.fromEntries(Object.entries(row).filter(([column]) => ![AMP_211_COLUMNS, AMP_212_COLUMNS].some(added => added[table]?.includes(column)))));
    }
    new AmpPackageBuilder(older).write({ ...manifest, format_version: '2.10.0' }, rows);
  } finally { reader.close(); }
  return older;
}

const NATIVE_TABLES = AMP_211_TABLES.map(entity => WORKSPACE_MAPPING[entity].table);
const LINE_CHILDREN = ['contract_line_services', 'contract_line_buckets', 'contract_line_bucket_services', 'contract_line_service_defaults', 'contract_line_prepaid_blocks'];
const CONFIG_CHILDREN = ['contract_line_service_fixed_config', 'contract_line_service_hourly_config', 'contract_line_service_usage_config'];
/** Made anew with each contract, so two contracts never agree on them. */
const NEW_WITH_THE_CONTRACT = new Set(['contract_id', 'contract_line_id', 'config_id', 'bucket_id', 'default_id', 'discount_id', 'client_contract_id', 'created_at']);

/** Everything a contract got from its template, with the records of the workspace spelled as at the source. */
async function contentsOf(tenant: string, restored: boolean, { contract, assignment }: { contract: string; assignment: string }) {
  const rows = await rowsAsAtSource(db, tenant, restored, ['contract_lines', 'contract_line_service_configuration', ...LINE_CHILDREN, ...CONFIG_CHILDREN, 'discounts', 'contract_line_discounts', 'contract_discount_assignments', 'contract_template_discount_copies']);
  const plain = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([column]) => !NEW_WITH_THE_CONTRACT.has(column)));
  const inOrder = (records: Record<string, unknown>[]) => records.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  const lines = rows.contract_lines.filter(line => line.contract_id === contract).sort((left, right) => left.display_order - right.display_order);
  const nameOf = new Map(lines.map(line => [line.contract_line_id, line.contract_line_name]));
  const discountOf = (table: string, discount_id: string) => rows[table].find(row => row.discount_id === discount_id);
  return {
    lines: lines.map((line): Record<string, any> => ({
      ...plain(line),
      ...Object.fromEntries(LINE_CHILDREN.map(table => [table, inOrder(rows[table].filter(row => row.contract_line_id === line.contract_line_id).map(plain))])),
      configurations: inOrder(rows.contract_line_service_configuration.filter(row => row.contract_line_id === line.contract_line_id)
        .map(config => ({ ...plain(config), ...Object.fromEntries(CONFIG_CHILDREN.map(table => [table, rows[table].filter(row => row.config_id === config.config_id).map(plain)])) }))),
    })),
    discounts: inOrder(rows.contract_template_discount_copies.filter(copy => copy.client_contract_id === assignment).map(copy => ({
      key: copy.template_discount_key, ...plain(discountOf('discounts', copy.discount_id)),
      line: nameOf.get(discountOf('contract_line_discounts', copy.discount_id)?.contract_line_id) ?? null,
      assigned: discountOf('contract_discount_assignments', copy.discount_id)?.client_contract_id === assignment,
    }))),
  };
}

describe('contract templates and presets of a full transfer', () => {
  it('restores every row of every table, and the contracts still know their template', async () => {
    const { tenant: source, id } = await templated();
    expect([...NATIVE_TABLES].sort()).toEqual([...CONTRACT_TEMPLATE_TABLES].sort());
    const { path, notes, rowCounts } = await exportPackage(source, 'templates');
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons).toEqual([]);
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });

    const { target, own, activate, report } = await transfer(path);
    for (const entity of AMP_211_TABLES) {
      const { table } = WORKSPACE_MAPPING[entity];
      expect(rowCounts[entity], entity).toBeGreaterThan(0);
      expect(await own(table), table).toHaveLength(rowCounts[entity]);
      expect(await ownRows(tenantDb(db, source), table), table).toHaveLength(rowCounts[entity]);
    }
    const COMPARED = [...CONTRACT_TEMPLATE_TABLES, 'discounts', 'contract_line_discounts', 'contract_discount_assignments'];
    expect(await rowsAsAtSource(db, target, true, COMPARED)).toEqual(await rowsAsAtSource(db, source, false, COMPARED));
    const template = await own('contract_templates').where({ template_name: 'Complete care' }).first();
    expect(template.template_id).not.toBe(id.template);
    expect(await own('client_contracts')).toEqual([expect.objectContaining({ template_contract_id: template.template_id })]);

    expect((await report()).contractTemplates).toEqual({ templates: { published: 1, draft: 1, archived: 1 }, presets: 2, contracts: 1, incompleteCurrencies: 0, brokenDiscounts: 0 });
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    for (const table of ['internal_notifications', 'notification_logs', 'email_sending_logs', 'invoices', 'contract_line_block_issuances', 'hour_blocks']) expect(await own(table), table).toEqual([]);

    // Reconciliation reads the rows as they are: a price, a link or a key that changed stops the activation.
    const price = { slot_kind: 'line_base_rate' }, bundle = await own('contract_template_lines').where({ template_line_name: 'Managed care' }).first();
    const spoiled: Array<[string, Record<string, unknown>, Record<string, unknown>, RegExp]> = [
      ['contract_templates', { template_name: 'Complete care' }, { template_status: 'draft' }, /contract_templates\.state/],
      ['contract_templates', { template_name: 'Complete care' }, { template_metadata: '{}' }, /contract_templates\.guidance/],
      ['contract_template_lines', { template_line_name: 'Included hours' }, { overtime_rate: 15001 }, /contract_template_lines\.overtime_rate/],
      ['contract_template_line_buckets', { covers_all_services: false }, { business_hours_schedule_id: null, after_hours_multiplier: null }, /contract_template_buckets/],
      ['contract_template_line_bucket_services', { burn_multiplier: 2.125 }, { burn_multiplier: 2 }, /contract_template_bucket_services\.burn_multiplier/],
      ['contract_template_prices', price, { rate: 41001 }, /contract_template_prices\.rate_minor/],
      ['contract_template_prices', price, { slot_key: `line:${bundle.template_line_id}:overtime` }, /Template price key mismatch/],
      ['contract_template_price_sets', { currency_code: 'EUR' }, { created_by: null }, /relationship mismatch for contract_template_price_sets/],
      ['contract_template_line_prepaid_blocks', { block_minutes: 600 }, { block_price: 90001 }, /contract_template_prepaid_blocks\.price_minor/],
      ['contract_line_preset_services', { quantity: 5 }, { custom_rate: 1501 }, /contract_line_preset_services\.custom_rate_minor/],
      ['client_contracts', { status: 'pending' }, { template_contract_id: null }, /relationship mismatch for client_contracts/],
    ];
    for (const [table, where, change, message] of spoiled) {
      const row = await own(table).where(where).first(), back = Object.fromEntries(Object.keys(change).map(column => [column, row[column]]));
      const { key, identity = [key] } = Object.values(WORKSPACE_MAPPING).find(mapping => mapping.table === table)! as { key: string; identity?: string[] };
      const at = Object.fromEntries(identity.map(column => [column, row[column]]));
      expect(await own(table).where(at).update(change), table).toBe(1);
      await expect(activate(), table).rejects.toThrow(message);
      await own(table).where(at).update(back);
    }
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('makes the same contract from a restored template as from the one at the source', async () => {
    const { tenant: source, id } = await templated();
    const { path } = await exportPackage(source, 'cloned');
    const { target, own, activate } = await transfer(path);
    expect((await activate()).state).toBe('activated');
    const template = (await own('contract_templates').where({ template_name: 'Complete care' }).first()).template_id, client = (await own('clients').where({ client_name: 'Orchard Clinic' }).first()).client_id;

    for (const currency of ['USD', 'EUR']) {
      const there = await contentsOf(source, false, await contractFromTemplate(db, { tenant: source, template: id.template, client: id.client, currency }));
      const made = await contractFromTemplate(db, { tenant: target, template, client, currency }), here = await contentsOf(target, true, made);
      expect(here, currency).toEqual(there);
      const bundle = here.lines[0], overage = here.lines[1].contract_line_buckets.map((pool: any) => pool.overage_rate).sort();
      expect(here.lines.map(line => line.contract_line_name)).toEqual(['Managed care', 'Included hours', 'Prepaid hours', 'Included support', 'Storage']);
      expect([bundle.custom_rate, overage], currency).toEqual(currency === 'USD' ? ['45000.00', ['0.00', '11000.00']] : ['41000.00', ['0.00', '10100.00']]);
      expect(here.discounts.map(discount => [discount.discount_name, discount.scope, discount.line]).sort()).toEqual([['Launch', 'line', 'Managed care'], ['Seat promotion', 'service', null], ['Welcome', 'contract', null]]);

      // The copy that came with the package is known, and so is the one just made: asked again, neither gets another.
      const count = (await own('discounts')).length;
      for (const { client_contract_id } of await own('client_contracts')) {
        await db.transaction(trx => cloneTemplateDefaultDiscounts(trx, { tenant: target, templateId: template, clientContractId: client_contract_id, clientId: client }));
      }
      expect(await own('discounts')).toHaveLength(count);
    }
  }, 240_000);

  it('leaves out what only a deletion left behind, and names none of it', async () => {
    const { tenant: source, id } = await templated();
    const without = await exportPackage(source, 'whole');
    await leaveDeletedRecords(db, source, id);
    const { path, notes, rowCounts } = await exportPackage(source, 'leftovers');
    expect(notes).toEqual(without.notes);
    expect(rowCounts).toEqual({ ...without.rowCounts, billing_contracts: without.rowCounts.billing_contracts + 1, client_contracts: without.rowCounts.client_contracts + 1 });
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });
    const { own, report, activate } = await transfer(path);
    const orphaned = await own('contracts').where({ contract_name: 'From a deleted template' }).first();
    expect(await own('client_contracts').where({ contract_id: orphaned.contract_id }).first()).toMatchObject({ template_contract_id: null });
    expect((await report()).contractTemplates).toMatchObject({ contracts: 1, incompleteCurrencies: 0 });
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('names a price that cannot be found again, and says what is unfinished in a template', async () => {
    const { tenant: source, id } = await templated(), gone = randomUUID();
    const prices = () => db('contract_template_prices').where({ tenant: source });
    // Written for a line of another template, and for a line that was priced per seat then.
    await prices().where({ slot_kind: 'line_overtime_rate' }).update({ slot_key: templateAmountSlotKey('line_overtime_rate', { template_line_id: gone }) });
    await prices().where({ slot_kind: 'member_rate', service_id: id.storage }).update({ service_id: null });
    // The calendar and what two discounts were for are deleted since. The product checks neither.
    await db('contract_template_line_buckets').where({ tenant: source, bucket_id: id.bucket }).update({ business_hours_schedule_id: gone });
    const { template_metadata } = await db('contract_templates').where({ tenant: source, template_id: id.template }).first();
    template_metadata.default_discounts[1].scope_service_id = gone;
    template_metadata.default_discounts[2].contract_line_id = gone;
    await db('contract_templates').where({ tenant: source, template_id: id.template }).update({ template_metadata });

    const { path, notes, rowCounts } = await exportPackage(source, 'unfinished');
    expect(rowCounts.contract_template_prices).toBe(8);
    expect(notes).toEqual([expect.objectContaining({ code: 'FINANCIAL_HISTORY_UNSUPPORTED', entity: 'contract_template_prices', count: 2, fields: 'unmatched_prices' })]);
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons).toEqual([expect.objectContaining({ category: 'money', entity: 'contract_template_prices', count: 2 })]);
    // As with any other money, only the import from Settings goes on without it.
    expect((await preflightWorkspaceTransfer(db, path, randomUUID())).state).not.toBe('ready');

    await prices().where({ slot_key: templateAmountSlotKey('member_rate', { template_line_id: id.usage, service_id: id.storage }) }).delete();
    await prices().where({ slot_kind: 'line_overtime_rate' }).delete();
    const { own, report, activate } = await transfer((await exportPackage(source, 'incomplete')).path);
    expect(await own('contract_template_line_buckets').where({ bucket_name: 'Care hours' }).first()).toMatchObject({ business_hours_schedule_id: null, after_hours_multiplier: null, overage_rate: '11000.00' });
    expect((await report()).contractTemplates).toMatchObject({ incompleteCurrencies: 1, brokenDiscounts: 2 });
    const none = '00000000-0000-0000-0000-000000000000', restored = await own('contract_templates').where({ template_name: 'Complete care' }).first();
    expect(restored.template_metadata.default_discounts.slice(1)).toEqual([expect.objectContaining({ scope_service_id: none }), expect.objectContaining({ contract_line_id: none })]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('leaves a tenant without any of this as it was', async () => {
    const { tenant: source } = await emptyTenant();
    await db('clients').insert({ tenant: source, client_id: randomUUID(), client_name: 'Only client', default_currency_code: 'USD' });
    const { path, notes, rowCounts } = await exportPackage(source, 'plain');
    expect(notes).toEqual([]);
    for (const entity of AMP_211_TABLES) expect(rowCounts[entity], entity).toBe(0);
    const { report, activate } = await transfer(path);
    expect(await report()).not.toHaveProperty('contractTemplates');
    expect((await activate()).state).toBe('activated');
  }, 120_000);

  it('still restores a package written before templates travelled', async () => {
    const { tenant: source } = await templated();
    const older = asOlder((await exportPackage(source, 'current')).path, 'older');
    expect(await preflightWorkspaceTransfer(db, older, randomUUID())).toMatchObject({ state: 'ready', issues: [], package: { manifest: { format_version: '2.10.0' } } });
    const { own, report, activate } = await transfer(older);
    for (const table of NATIVE_TABLES) expect(await own(table), table).toEqual([]);
    expect(await own('client_contracts')).toEqual([expect.objectContaining({ template_contract_id: null })]);
    expect(await own('contract_lines').where({ contract_line_name: 'Managed care' })).toHaveLength(2);
    expect(await report()).not.toHaveProperty('contractTemplates');
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('keeps the co-managed export as it was', async () => {
    const { tenant: source } = await templated();
    const shared = await new AmpExportService(db, source).exportWorkspace(), reader = new AmpSqliteReader(shared.path);
    try {
      for (const entity of AMP_211_TABLES) expect(reader.allRows(entity), entity).toEqual([]);
    } finally { reader.close(); await shared.dispose(); }
  }, 120_000);
});
