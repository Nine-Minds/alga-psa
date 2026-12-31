import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_210_COLUMNS, AMP_210_TABLES, AMP_211_COLUMNS, AMP_211_TABLES, AMP_212_COLUMNS, AMP_212_TABLES, AMP_213_TABLES, AMP_29_COLUMNS, AMP_29_TABLES, AMP_ALLOWLISTED_TABLES, type AmpTable } from '@alga-psa/migration-spec';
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
import { CONTRACT_PRICING_TABLES, seedContractPricing, type ContractPricingIds } from '../../../test-utils/contractPricingFixture';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import Contract from '@alga-psa/billing/models/contract';
import { runMaintenanceJob } from '@alga-psa/jobs/fanout';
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
  db = openAmpTestDatabase(ampTestDatabaseName());
  directory = await mkdtemp(join(tmpdir(), 'amp-contract-pricing-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
});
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
const contracted = async () => {
  const owner = await emptyTenant();
  return { ...owner, id: await seedContractPricing(db, owner) };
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

/** The package as a build that knew nothing of 2.9 wrote it. */
function asOlder(path: string, name: string): string {
  const older = join(directory, `${name}.amp`), reader = new AmpSqliteReader(path);
  try {
    const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
    for (const table of AMP_ALLOWLISTED_TABLES) {
      if (table === 'amp_manifest' || table === 'protected_files' || ([...AMP_29_TABLES, ...AMP_210_TABLES, ...AMP_211_TABLES, ...AMP_212_TABLES, ...AMP_213_TABLES] as string[]).includes(table)) continue;
      rows[table] = reader.allRows(table as AmpTable).map(row => Object.fromEntries(Object.entries(row).filter(([column]) => ![AMP_29_COLUMNS, AMP_210_COLUMNS, AMP_211_COLUMNS, AMP_212_COLUMNS].some(added => added[table]?.includes(column)))));
    }
    new AmpPackageBuilder(older).write({ ...manifest, format_version: '2.8.0' }, rows);
  } finally { reader.close(); }
  return older;
}

const COMPARED = [...CONTRACT_PRICING_TABLES, 'invoices', 'invoice_charges', 'invoice_charge_details', 'hour_blocks', 'client_billing_profiles', 'tax_rates', 'tax_components'];
/** Who wrote a record of an earlier minor is the import's actor, as it was before. */
const OF_EARLIER_MINORS = ['invoices', 'invoice_charges', 'hour_blocks', 'client_billing_profiles'];

/** What the package leaves out on purpose: request keys, the alert behind a purchase, deliveries of a webhook, and a link to a discount that is gone. */
function expected(rows: Record<string, any[]>, id: ContractPricingIds) {
  for (const table of ['contract_line_unit_pricing_revisions', 'contract_assignment_unit_pricing_revisions']) for (const row of rows[table]) Object.assign(row, { idempotency_key: null, request_fingerprint: null });
  for (const row of rows.usage_period_totals) row.request_id = null;
  for (const row of rows.contract_line_block_issuances) row.alert_id = null;
  for (const row of rows.invoice_charges) if (row.adjustment_source_id === id.deletedDiscount) row.adjustment_source_id = null;
  for (const row of rows.invoices) row.custom_fields.inbound_webhook_delivery_id = null;
  for (const row of rows.usage_measurement_revisions) for (const tier of row.pricing?.rateTiers ?? []) Object.assign(tier, { tier_id: null, tenant: null });
  return rows;
}
function comparable(rows: Record<string, any[]>) {
  for (const table of OF_EARLIER_MINORS) for (const row of rows[table]) { delete row.created_by; delete row.updated_by; }
  return Object.fromEntries(Object.entries(rows).map(([table, records]) => [table, [...records]
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))]));
}

describe('buckets, prepaid blocks, usage, discounts and special tax of a full transfer', () => {
  it('restores every row of every table, and what they add up to', async () => {
    const { tenant: source, id } = await contracted();
    const { path, notes, rowCounts } = await exportPackage(source, 'contracts');
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons.filter(reason => reason.category === 'money')).toEqual([]);
    expect(notes.filter(note => note.code !== 'DETAILS_NOT_CARRIED')).toEqual([]);
    const preflight = await preflightWorkspaceTransfer(db, path, randomUUID());
    expect(preflight).toMatchObject({ state: 'ready', issues: [] });

    const { target, own, activate, report } = await transfer(path);
    for (const entity of AMP_29_TABLES) {
      const { table } = WORKSPACE_MAPPING[entity];
      expect(rowCounts[entity], entity).toBeGreaterThan(0);
      expect(await own(table), table).toHaveLength(rowCounts[entity]);
      expect(await ownRows(tenantDb(db, source), table), table).toHaveLength(rowCounts[entity]);
    }
    expect(comparable(await rowsAsAtSource(db, target, true, COMPARED))).toEqual(comparable(expected(await rowsAsAtSource(db, source, false, COMPARED), id)));

    expect((await report()).contractUsage).toEqual({
      buckets: { used: '236.25', overage: '40.75', rolledOver: '30.5', periodsOffHistory: 0 },
      prepaid: { purchased: '900', remaining: '340', scheduled: 1 },
      usage: { recorded: '140', billed: '100' },
      discounts: 4,
    });
    // Nothing was replayed: no block was issued, no charge raised and no message sent beyond what the package holds.
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    for (const table of ['internal_notifications', 'notification_logs', 'email_sending_logs']) expect(await own(table), table).toEqual([]);

    // Reconciliation reads the rows as they are: a changed balance, price, author or link stops the activation.
    const spoiled: Array<[string, Record<string, unknown>, Record<string, unknown>, RegExp]> = [
      ['bucket_usage', { minutes_used: 191.25 }, { minutes_used: 191.5 }, /bucket_usage\.minutes_used/],
      ['hour_blocks', { status: 'active' }, { remaining_minutes: 99 }, /hour_blocks\.remaining_minutes/],
      ['usage_period_totals', { quantity: 140 }, { quantity: 141 }, /usage_period_totals\.quantity/],
      ['contract_line_block_issuances', { status: 'scheduled' }, { source_block_id: null }, /relationship mismatch for prepaid_block_issuances/],
      ['contract_line_unit_pricing_revisions', { version: 2 }, { created_by: 'system' }, /relationship mismatch for unit_pricing_revisions/],
      ['invoice_charges', { description: 'Loyalty' }, { adjustment_source_id: 'something else' }, /relationship mismatch for invoice_charges/],
      ['invoice_charge_details', { rate: 1400 }, { effective_pricing: '{}' }, /invoice_charge_details\.effective_pricing/],
      ['discounts', { discount_name: 'Loyalty' }, { value: 7.12 }, /discounts\.value/],
      ['tax_holidays', { description: 'Back to school' }, { end_date: '2026-08-08' }, /tax_holidays\.ends_on/],
      ['tax_rate_thresholds', { rate: 6 }, { max_amount: 100001 }, /tax_thresholds\.to_amount/],
      ['composite_tax_mappings', { sequence: 2 }, { sequence: 3 }, /tax_composites\.sequence/],
    ];
    for (const [table, where, change, message] of spoiled) {
      const row = await own(table).where(where).first(), changed = (from: any) => own(table).where(from).update(change);
      const back = Object.fromEntries(Object.keys(change).map(column => [column, row[column]]));
      const { key, identity = [key] } = Object.values(WORKSPACE_MAPPING).find(mapping => mapping.table === table)! as { key: string; identity?: string[] };
      const at = Object.fromEntries(identity.map(column => [column, row[column]]));
      expect(await changed(at), table).toBe(1);
      await expect(activate(), table).rejects.toThrow(message);
      await own(table).where(at).update(back);
    }
    expect((await activate()).state).toBe('activated');
    for (const table of ['invoices', 'hour_blocks', 'contract_line_block_issuances']) expect(await own(table), table).toHaveLength((await db(table).where({ tenant: source })).length);
  }, 240_000);

  it('copies a bucket period its entries do not add up to, and says how many there are', async () => {
    const { tenant: source, id } = await contracted();
    await db('bucket_usage').where({ tenant: source, usage_id: id.october }).update({ minutes_used: 500, overage_minutes: 349.5 });
    const { path } = await exportPackage(source, 'off-history');
    const { own, report, activate } = await transfer(path);
    expect((await report()).contractUsage.buckets).toEqual({ used: '545', overage: '349.5', rolledOver: '30.5', periodsOffHistory: 1 });
    expect(await own('bucket_usage').where({ minutes_used: 500 })).toEqual([expect.objectContaining({ overage_minutes: '349.50' })]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('leaves a tenant without any of this as it was', async () => {
    const { tenant: source } = await emptyTenant();
    await db('clients').insert({ tenant: source, client_id: randomUUID(), client_name: 'Only client', default_currency_code: 'USD' });
    const { path, notes, rowCounts } = await exportPackage(source, 'plain');
    expect(notes).toEqual([]);
    for (const entity of AMP_29_TABLES) expect(rowCounts[entity], entity).toBe(0);
    const { report, activate } = await transfer(path);
    expect(await report()).not.toHaveProperty('contractUsage');
    expect((await activate()).state).toBe('activated');
  }, 120_000);

  it('still restores a package written before contract pricing travelled', async () => {
    const { tenant: source, id } = await contracted();
    // An operator's transfer takes no package that left money out, and a block without its purchase was one. The import from Settings takes it: see tenantImport.db.test.ts.
    await db('hour_blocks').where({ tenant: source, block_id: id.contractBlock }).update({ source_type: 'grant', contract_line_id: null, issuance_id: null });
    const { path } = await exportPackage(source, 'current');
    const older = asOlder(path, 'older');
    const preflight = await preflightWorkspaceTransfer(db, older, randomUUID());
    expect(preflight).toMatchObject({ state: 'ready', issues: [], package: { manifest: { format_version: '2.8.0' } } });
    const { own, report, activate } = await transfer(older);
    expect(await own('contract_line_buckets')).toEqual([]);
    expect(await own('invoice_charges').whereNotNull('adjustment_source_id')).toEqual([]);
    expect((await report()).contractUsage).toMatchObject({ prepaid: { remaining: '340' }, buckets: { used: '0' } });
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('leaves out what points at deleted records, and keeps the rest', async () => {
    const { tenant: source, user, id } = await contracted();
    const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant: source }), gone = randomUUID();
    // The product deletes these without what hangs on them.
    await put('contract_line_discounts', { discount_id: gone, contract_line_id: id.seats });
    await put('contract_line_discounts', { discount_id: id.serviceDiscount, contract_line_id: gone });
    await put('client_portal_user_billing_profiles', { user_id: gone, billing_profile_id: id.branch });
    await db('discounts').where({ tenant: source, discount_id: id.serviceDiscount }).update({ scope_service_id: gone });
    await db('contract_line_unit_pricing_revisions').where({ tenant: source, revision_id: id.octoberSeats }).delete();
    await db('contract_line_unit_pricing_revisions').where({ tenant: source, revision_id: id.september }).update({ created_by: gone });
    const { path, rowCounts } = await exportPackage(source, 'deleted');
    expect(rowCounts).toMatchObject({ contract_line_discounts: 1, portal_billing_profile_access: 1, unit_adjustments: 2 });
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });

    const { own, activate } = await transfer(path);
    expect(await own('discounts').where({ discount_name: 'Seat promotion' }).first()).toMatchObject({ scope: 'service', scope_service_id: null });
    // What the change came to is money and stays, though its revision is gone.
    expect(await own('contract_recurring_unit_adjustments').where({ status: 'settled' })).toEqual([expect.objectContaining({ amount_cents: '1548' })]);
    expect(await own('invoice_charges').where({ description: 'Two seats from October 16' }).first()).toMatchObject({ adjustment_source_kind: 'contract_change', adjustment_source_id: null });
    const editor = await own('users').where({ username: user }).first();
    expect(await own('contract_line_unit_pricing_revisions')).toEqual([expect.objectContaining({ created_by: gone, updated_by: editor.user_id })]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  /** Another contract of the same client that was never invoiced, with every record its deletion leaves behind. */
  async function neverInvoiced(tenant: string, user: string, fixture: ContractPricingIds) {
    const put = (table: string, row: Record<string, unknown>) => db(table).insert({ ...row, tenant });
    const id = { contract: randomUUID(), assignment: randomUUID(), seats: randomUUID(), usage: randomUUID(), seatConfig: randomUUID(), usageConfig: randomUUID(), revision: randomUUID() };
    await put('contracts', { contract_id: id.contract, contract_name: 'Never invoiced', is_template: false, currency_code: 'USD', owner_client_id: fixture.client });
    await put('client_contracts', { client_contract_id: id.assignment, contract_id: id.contract, client_id: fixture.client, start_date: '2026-12-01', is_active: true });
    for (const [contract_line_id, configuration_type, service_id, config_id] of [[id.seats, 'Fixed', fixture.seat, id.seatConfig], [id.usage, 'Usage', fixture.storage, id.usageConfig]]) {
      await put('contract_lines', { contract_line_id, contract_id: id.contract, contract_line_name: configuration_type, contract_line_type: configuration_type, is_template: false });
      await put('contract_line_services', { contract_line_id, service_id, quantity: 1 });
      await put('contract_line_service_configuration', { config_id, contract_line_id, service_id, configuration_type, quantity: 1 });
    }
    const seats = { contract_line_id: id.seats, service_id: fixture.seat, config_id: id.seatConfig }, revision = { ...seats, quantity: 10, unit_rate_cents: 1500, effective_period_start: '2026-12-01' };
    await put('contract_line_unit_pricing_revisions', { ...revision, revision_id: id.revision, created_by: user });
    await put('contract_assignment_unit_pricing_revisions', { ...revision, client_contract_id: id.assignment, created_by: user });
    await put('contract_line_unit_pricing_revision_history', { ...revision, revision_id: id.revision, version: 1, superseded_by: user });
    const change = { ...seats, contract_id: id.contract, client_contract_id: id.assignment, client_id: fixture.client, revision_id: id.revision, revision_version: 1, adjustment_period_start: '2026-12-01', adjustment_period_end: '2027-01-01',
      mid_period_effective_date: '2026-12-16', previous_quantity: 8, new_quantity: 10, quantity_delta: 2, unit_rate_cents: 1500, covered_days: 16, full_period_days: 31, amount_cents: 1548, reason: 'Two new starters' };
    await put('contract_recurring_unit_adjustments', change);
    await put('contract_recurring_unit_adjustment_segments', { ...change, segment_key: '2026-12-16', segment_end_date: '2027-01-01' });
    await put('usage_period_totals', { client_id: fixture.client, client_contract_line_id: id.usage, service_id: fixture.storage, config_id: id.usageConfig, period_start: '2026-12-01', period_end: '2026-12-31', quantity: 75 });
    await put('usage_measurement_revisions', { config_id: id.usageConfig, effective_period_start: '2026-12-01', measurement_mode: 'period_total' });
    return id;
  }
  const LEFT_BY_A_CONTRACT = ['unit_pricing_revisions', 'assignment_unit_pricing_revisions', 'unit_pricing_revision_history', 'unit_adjustments', 'unit_adjustment_segments', 'usage_period_totals', 'usage_measurement_revisions'] as const;

  it('leaves out what a deleted contract left behind, and names none of it as missing', async () => {
    const { tenant: source, user, id } = await contracted();
    const without = await exportPackage(source, 'before-second-contract'), second = await neverInvoiced(source, user, id);
    const beside = await exportPackage(source, 'second-contract');
    for (const entity of LEFT_BY_A_CONTRACT) expect(beside.rowCounts[entity], entity).toBe(without.rowCounts[entity] + 1);

    await db.transaction(trx => Contract.delete(trx, source, second.contract));
    for (const entity of LEFT_BY_A_CONTRACT) expect(await db(WORKSPACE_MAPPING[entity].table).where({ tenant: source }), entity).toHaveLength(without.rowCounts[entity] + 1);
    const { path, notes, rowCounts } = await exportPackage(source, 'deleted-contract');
    expect(rowCounts).toEqual(without.rowCounts);
    expect(notes).toEqual(without.notes);
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons.filter(reason => reason.category === 'money')).toEqual([]);
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });
    const { own, activate } = await transfer(path);
    expect(await own('contract_recurring_unit_adjustments')).toHaveLength(without.rowCounts.unit_adjustments);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('bills nobody else for a change whose assignment is gone', async () => {
    const { tenant: source, user, id } = await contracted(), second = await neverInvoiced(source, user, id);
    // The API deletes an assignment and keeps the line, which other clients may use.
    await db('client_contracts').where({ tenant: source, client_contract_id: second.assignment }).delete();
    const { path, notes } = await exportPackage(source, 'deleted-assignment'), reader = new AmpSqliteReader(path);
    try {
      expect(notes.filter(note => note.code === 'PARENT_UNAVAILABLE')).toEqual([]);
      for (const entity of ['unit_adjustments', 'unit_adjustment_segments'] as const) expect(reader.allRows(entity).filter(row => row.client_contract_package_record_id == null), entity).toEqual([]);
      expect(reader.allRows('unit_pricing_revisions').map(row => row.source_record_id)).toContain(second.revision);
    } finally { reader.close(); }
  }, 120_000);

  it('still names an amount that lost only its configuration, or that is on an invoice', async () => {
    const { tenant: source, user, id } = await contracted(), second = await neverInvoiced(source, user, id);
    // Billing finds an amount by its line, so without the configuration it is money that stays behind.
    await db('contract_line_service_configuration').where({ tenant: source, config_id: second.usageConfig }).delete();
    await db('contract_recurring_unit_adjustments').where({ tenant: source, status: 'settled' }).update({ contract_line_id: randomUUID() });
    const { notes, rowCounts } = await exportPackage(source, 'lost-configuration');
    expect(notes.filter(note => note.code === 'PARENT_UNAVAILABLE').map(note => note.entity).sort()).toEqual(['unit_adjustments', 'usage_period_totals']);
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons.some(reason => reason.category === 'money')).toBe(true);
  }, 120_000);

  it('issues no block while the tenant is held', async () => {
    const { tenant: source, id } = await contracted();
    // Everything that could start a purchase is due: it is late, the block is nearly used up, and it has expired.
    await db('contract_line_block_issuances').where({ tenant: source, status: 'scheduled' }).update({ due_date: '2026-11-01' });
    await db('hour_blocks').where({ tenant: source, block_id: id.contractBlock }).update({ expiration_date: '2026-11-30' });
    const { path } = await exportPackage(source, 'held');
    const { target, own, activate } = await transfer(path);
    const TABLES = ['contract_line_block_issuances', 'hour_blocks', 'invoices', 'invoice_charges'];
    const state = () => rowsAsAtSource(db, target, true, TABLES), restored = await state();
    const scanned = () => vi.mocked(publishEvent).mock.calls.some(([event]) => (event.payload as { tenantId?: string }).tenantId === target);
    vi.mocked(publishEvent).mockResolvedValue(undefined as never);
    try {
      for (const job of ['prepaid-balance-alert-scan', 'expired-hour-blocks', 'process-renewal-queue']) await runMaintenanceJob(job);
      expect(scanned()).toBe(false);
      expect(await state()).toEqual(restored);
      expect(await own('contract_line_block_issuances').where({ status: 'scheduled' })).toHaveLength(1);

      // The same jobs do reach the tenant once it is active, so it is the hold that kept them away.
      expect((await activate()).state).toBe('activated');
      await runMaintenanceJob('prepaid-balance-alert-scan');
      await runMaintenanceJob('expired-hour-blocks');
      expect(scanned()).toBe(true);
      expect(await own('hour_blocks').where({ status: 'active' })).toEqual([]);
    } finally { vi.mocked(publishEvent).mockReset().mockImplementation(() => { throw new Error('event during transfer'); }); }
  }, 240_000);

  it('keeps the co-managed export as it was', async () => {
    const { tenant: source } = await contracted();
    const shared = await new AmpExportService(db, source).exportWorkspace(), reader = new AmpSqliteReader(shared.path);
    try {
      for (const entity of AMP_29_TABLES) expect(reader.allRows(entity), entity).toEqual([]);
    } finally { reader.close(); await shared.dispose(); }
  }, 120_000);
});
