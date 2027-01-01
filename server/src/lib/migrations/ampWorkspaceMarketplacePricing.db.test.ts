import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_212_TABLES, AMP_213_TABLES, AMP_ALLOWLISTED_TABLES, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader } from '@alga-psa/migration-sdk';

let storage: LocalStorageProvider, db: Knex, directory: string, migrationsDir: string;
vi.mock('@alga-psa/storage/StorageProviderFactory', async original => ({
  ...await original<typeof import('@alga-psa/storage/StorageProviderFactory')>(),
  StorageProviderFactory: { createProvider: async () => storage },
}));
vi.mock('@alga-psa/event-bus/publishers', async original => ({ ...await original<typeof import('@alga-psa/event-bus/publishers')>(),
  publishEvent: vi.fn(() => { throw new Error('event during transfer'); }), publishWorkflowEvent: vi.fn(() => { throw new Error('dispatch during transfer'); }) }));
vi.mock('@alga-psa/db', async original => ({
  ...await original<typeof import('@alga-psa/db')>(),
  getConnection: async () => db,
  createTenantKnex: async (tenant = session.tenant) => ({ knex: db, tenant }),
}));
vi.mock('@alga-psa/db/admin', async original => ({ ...await original<typeof import('@alga-psa/db/admin')>(), getAdminConnection: async () => db }));
vi.mock('@alga-psa/db/admin.js', async original => ({ ...await original<any>(), getAdminConnection: async () => db,
  withAdminTransactionRetryReadOnly: (run: (trx: Knex.Transaction) => Promise<unknown>) => db.transaction(run) }));
// Who is signed in, and what the actions queue, for the import from Settings.
const session = vi.hoisted(() => ({ tenant: '', userId: '' }));
const scheduled = vi.hoisted(() => [] as Array<{ name: string; data: Record<string, any> }>);
const runner = vi.hoisted(() => {
  const scheduleJob = async (name: string, data: Record<string, any>) => {
    scheduled.push({ name, data });
    return { jobId: data.runnerId ?? globalThis.crypto.randomUUID() };
  };
  return { scheduleJob, scheduleJobAt: scheduleJob };
});
vi.mock('@alga-psa/user-composition/actions', async original => ({ ...await original<any>(), getCurrentUser: async () => getUserWithRoles(session.userId, session.tenant) }));
vi.mock('@alga-psa/auth', async original => ({ ...await original<any>(),
  withAuth: (action: any) => async (...args: any[]) => action(await getUserWithRoles(session.userId, session.tenant), { tenant: session.tenant }, ...args) }));
vi.mock('@/lib/jobs/initializeJobRunner', () => ({ initializeJobRunner: async () => undefined }));
vi.mock('@/lib/jobs/JobRunnerFactory', () => ({ getJobRunner: async () => runner }));
vi.mock('@alga-psa/jobs/lib/jobRunnerAccessor', () => ({ getJobRunner: async () => runner }));
vi.mock('@alga-psa/jobs/runner', () => ({ getJobRunner: async () => runner }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_noStore: vi.fn() }));

import { recordManualSupplierCost, upsertSupplierOffer } from '@ee/lib/integrations/marketplace/catalogMappingRepository';
import { evaluateClientBillingHoldsForPeriod } from '@ee/lib/integrations/marketplace/reconciliationEngine';
import { applyMarketplaceSpreadsheetImport, type MarketplaceSpreadsheetJobConfig } from '@ee/lib/integrations/marketplace/spreadsheetImportService';
import { rowsAsAtSource } from '../../../test-utils/commerceFixture';
import { CONNECTION_SECRET, CONNECTION_SETTING, MARKETPLACE_PRICING_TABLES, seedMarketplacePricing, type MarketplacePricingIds } from '../../../test-utils/marketplacePricingFixture';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { publishEvent, publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { ownRows } from '@alga-psa/jobs/lib/migrations/ownRows';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import { uncarriedBillingColumns } from '@alga-psa/jobs/lib/migrations/workspaceTableCoverage';
import { WORKSPACE_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { getUserWithRoles, runWithTenant, tenantDb } from '@alga-psa/db';
import { completeUploadSession, createUploadSession, receiveChunk } from '@alga-psa/documents/lib/documentUploadSessions';
import { handleMigrationPrepareJob } from '@alga-psa/jobs/handlers/migrationPrepareHandler';
import { signUp } from '../../../test-utils/signedUpWorkspace';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';
import { createMigrationJob } from './migrationJobCreation';
import { confirmTenantImport, getTenantImport, startTenantImport } from './tenantImportActions';

const DATABASE = 'amp_marketplace_pricing_test';
// The tables are Enterprise ones, so the suite has a database of its own.
beforeAll(async () => {
  migrationsDir = buildMergedEeMigrationsDir();
  db = await createTestDbConnection({ databaseName: DATABASE, migrationsDir, runSeeds: false });
  directory = await mkdtemp(join(tmpdir(), 'amp-marketplace-pricing-'));
  storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  vi.stubEnv('STORAGE_DEFAULT_PROVIDER', 'local');
  vi.stubEnv('NEXTAUTH_SECRET', 'marketplace-pricing-test-secret-for-sign-up');
  vi.stubEnv('DB_NAME_SERVER', DATABASE);
  vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
  vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
}, 600_000);
afterAll(async () => {
  for (const path of [directory, migrationsDir]) if (path) await rm(path, { recursive: true, force: true });
  vi.unstubAllEnvs();
  await db?.destroy();
});

async function emptyTenant(): Promise<{ tenant: string; user: string }> {
  const tenant = randomUUID(), user = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Reseller MSP', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await db('users').insert({ tenant, user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  return { tenant, user };
}
const priced = async (options = { stays: false }) => {
  const owner = await emptyTenant();
  return { ...owner, id: await seedMarketplacePricing(db, owner, options) };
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
  const { package: { sha256: digest } } = await preflightWorkspaceTransfer(db, path, target);
  const { migrationJobId } = await installer.importPackage({ packagePath: path, targetTenant: target, name: 'Restored', email: 'admin@example.invalid', transfer: true, acceptNotCarried: true, expectedDigest: digest });
  await installer.dispatch(target, migrationJobId, digest, async data => {
    const id = randomUUID();
    await handleMigrationApplyJob({ id, data } as Parameters<typeof handleMigrationApplyJob>[0]);
    return id;
  });
  const own = (table: string): any => ownRows(tenantDb(db, target), table);
  expect((await own('migration_record_outcomes').where({ action: 'failed' })).map((row: any) => row.errors)).toEqual([]);
  const job = await own('migration_jobs').first();
  expect(job.state, job.error).toBe('completed');
  return { target, own, activate: () => installer.activate(target, migrationJobId, digest),
    report: async () => (await own('migration_reports').where({ report_type: 'transfer' }).first()).summary };
}

/** Settings > Import/Export > Imports: the upload and the job it creates, checked in the background. */
async function uploadPackage({ tenant, admin }: { tenant: string; admin: string }, bytes: Buffer): Promise<string> {
  Object.assign(session, { tenant, userId: admin });
  const uploader = { knex: db, tenant, user: await db('users').where({ tenant, user_id: admin }).first() };
  const { sessionId } = await createUploadSession({ ...uploader, purpose: 'migration-source', fileName: 'export.amp', mimeType: null, size: bytes.length, entityType: null, entityId: null } as any);
  await receiveChunk({ knex: db, tenant, userId: admin, sessionId, contentLength: String(bytes.length), contentRange: `bytes 0-${bytes.length - 1}/${bytes.length}`, body: new Response(bytes as any).body } as any);
  const { file } = await runWithTenant(tenant, () => completeUploadSession({ ...uploader, sessionId } as any));
  const { migrationJobId } = await createMigrationJob(db, tenant, admin, { fileIds: [file!.file_id], sourceType: 'amp', sourceAccountKey: null, entityType: null } as any);
  await work();
  return migrationJobId;
}

/** Runs what the actions and jobs queued, as the runners do. */
async function work(): Promise<void> {
  for (let job = scheduled.shift(); job; job = scheduled.shift()) {
    const id = (await db('migration_jobs').where({ migration_job_id: job.data.migrationJobId }).first('job_id')).job_id ?? randomUUID();
    if (job.name === 'migration_prepare') await handleMigrationPrepareJob(id, job.data as any);
    else await handleMigrationApplyJob({ id, data: job.data } as any);
  }
}

/** Uploads, starts and finishes the import in this workspace as its admin does. */
async function importInto(workspace: { tenant: string; admin: string }, path: string) {
  vi.mocked(publishEvent).mockClear(); vi.mocked(publishWorkflowEvent).mockClear();
  const migrationJobId = await uploadPackage(workspace, await readFile(path)), { review } = (await getTenantImport(migrationJobId))!;
  expect(review!.state, JSON.stringify([review!.blockers, review!.found])).toBe('ready');
  expect(await startTenantImport(migrationJobId, { fingerprint: review!.fingerprint, acceptGaps: true, acceptReplacements: true })).toEqual({ ok: true });
  await work();
  const own = (table: string): any => db(table).where({ tenant: workspace.tenant });
  expect((await own('migration_record_outcomes').where({ action: 'failed' })).map((row: any) => row.errors)).toEqual([]);
  const job = await own('migration_jobs').first();
  expect(job.state, job.error).toBe('completed');
  return { migrationJobId, review: review!, own, report: (await getTenantImport(migrationJobId))!.report! };
}
/** A workspace that is set up and already sells the seat. The sign-up itself announces things; an import may not. */
async function workspaceSelling(name: string, sku: string) {
  vi.mocked(publishEvent).mockImplementation(async () => undefined as any); vi.mocked(publishWorkflowEvent).mockImplementation(async () => undefined as any);
  const workspace = await signUp(db, 'enterprise', name), product = randomUUID();
  const type = (await db('service_types').where({ tenant: workspace.tenant }).first()).id;
  await db('service_catalog').insert({ tenant: workspace.tenant, service_id: product, service_name: 'Seat', sku, custom_service_type_id: type, billing_method: 'fixed', item_kind: 'product' });
  return { workspace, product, put: (table: string, row: object) => db(table).insert({ ...row, tenant: workspace.tenant }) };
}
/** The product's own import of a price list with one line. */
const applyPriceList = (tenant: string, user: string, line: { sku: string; vendorName: string; wholesaleCost: string }) => applyMarketplaceSpreadsheetImport(db, tenant, user, {
  sourceDigest: `digest-${line.vendorName}`, defaultEffectiveDate: '2026-09-01', monetaryDestinations: [],
  rows: [{ sourceRow: 2, itemRef: null, name: null, offerCode: null, offerName: null, billingTerm: null, commitmentTerm: null, unitOfMeasure: 'seat', effectiveDate: null, effectiveDateError: null, wholesaleCostRaw: line.wholesaleCost,
    wholesaleCostError: null, wholesaleCurrency: 'USD', wholesaleCurrencyError: null, suggestedRetail: null, suggestedRetailRaw: null, suggestedRetailCurrency: null, sellPrices: [], ...line }],
} satisfies MarketplaceSpreadsheetJobConfig);
/** What the hold check of billing says about September: each link with the quantity of the contract, whether its charge is held, and the cost it was calculated from. */
async function holds(tenant: string): Promise<unknown[]> {
  const client = await db('clients').where({ tenant, client_name: 'Harbor Dental' }).first('client_id');
  const result = await evaluateClientBillingHoldsForPeriod(db, tenant, { clientId: client.client_id, periodStart: '2026-09-01', periodEnd: '2026-10-01' });
  return result.holds.filter(hold => hold.quantityAuthority === 'contracted').map(hold => [hold.measure, hold.isHeld, hold.lastGoodEvidence.price?.unitCost ?? null, hold.holdReasons.map(reason => reason.message)]);
}

const NATIVE_TABLES = AMP_212_TABLES.map(entity => WORKSPACE_MAPPING[entity].table);
const keyOf = (table: string) => Object.values(WORKSPACE_MAPPING).find(mapping => mapping.table === table)!.key;

/** Marketplace records the provider reported, or that are nothing without it. */
const LEFT_BEHIND = ['providerOffer', 'providerCost', 'costForProvider', 'providerDecision', 'providerPublication', 'procured', 'openReview', 'openIssue', 'openOpened', 'providerIssue',
  'draftEvidence', 'connectionWindow', 'providerOfferWindow'];
const OFFER = { provider_key: 'example_provider', account_scope: 'partner-1', namespace: 'example', family: 'offer', external_id: 'OFFER-9', display_name: 'Backup, yearly', vendor_sku: 'BKP-Y' };
const SUBSCRIPTION = { provider_key: 'example_provider', account_scope: 'partner-1', namespace: 'example', family: 'subscription_term', external_id: 'SUB-4711', display_name: 'Harbor Dental seats' };

/** The rows of the source as they have to arrive: without what stays, and with what is switched off. */
async function expectedRows(source: string, id: MarketplacePricingIds): Promise<Record<string, any[]>> {
  const rows = await rowsAsAtSource(db, source, false, MARKETPLACE_PRICING_TABLES), left = new Set(LEFT_BEHIND.map(name => id[name]));
  const changed: Record<string, (row: any) => object> = {
    [id.providerRule]: row => ({ status: 'inactive', metadata: { ...row.metadata, held_by_import: { status_at_source: 'active', waits_for: { offer: OFFER } } } }),
    [id.endedProviderRule]: () => ({ metadata: { held_by_import: { status_at_source: 'archived', waits_for: { offer: OFFER } } } }),
    [id.costOnly]: () => ({ status: 'inactive', metadata: { held_by_import: { status_at_source: 'active', waits_for: { offer: OFFER } } } }),
    [id.watched]: () => ({ metadata: { held_by_import: { status_at_source: 'inactive', waits_for: { subscription: SUBSCRIPTION } } } }),
    [id.tenantWindow]: row => ({ status: 'disabled', metadata: { ...row.metadata, status_at_source: 'active' } }),
    [id.offerWindow]: () => ({ status: 'disabled', metadata: { status_at_source: 'active' } }),
    [id.resolvedIssue]: row => ({ connection_id: null, source_id: null, details: { ...row.details, observationIds: [] }, provenance: { ...row.provenance, connectionId: null } }),
    [id.recurring]: () => ({ observation_ids: [], share_ids: [] }),
    [id.procuredSegment]: () => ({ binding_id: id.procuredSegment }),
  };
  return Object.fromEntries(Object.entries(rows).map(([table, records]) => [table, records.filter(row => !left.has(row[keyOf(table)])).map(row => ({
    ...Object.fromEntries(Object.entries(row).map(([column, value]) => [column, column === 'subject_mapping_id' || left.has(value as string) ? null : value])), ...changed[row[keyOf(table)]]?.(row),
  }))]));
}

/** Neither the secret of a connection, nor its settings, nor an id it is known by here. */
function expectNothingOfTheConnection(path: string, id: MarketplacePricingIds): void {
  const reader = new AmpSqliteReader(path);
  try {
    const contents = JSON.stringify(AMP_ALLOWLISTED_TABLES.filter(table => table !== 'amp_manifest' && table !== 'protected_files').map(table => reader.allRows(table as AmpTable)));
    for (const secret of [CONNECTION_SECRET, CONNECTION_SETTING, id.connection, id.offerIdentity, id.subscriptionIdentity, id.subscription, id.source, id.providerOffer]) expect(contents.includes(secret), secret).toBe(false);
  } finally { reader.close(); }
}

async function expectRestored(source: string, target: string, id: MarketplacePricingIds, changed: Record<string, object> = {}): Promise<void> {
  const expected = await expectedRows(source, id), actual = await rowsAsAtSource(db, target, true, MARKETPLACE_PRICING_TABLES);
  for (const table of MARKETPLACE_PRICING_TABLES) {
    const byKey = (rows: any[]) => rows.sort((left, right) => String(left[keyOf(table)]).localeCompare(right[keyOf(table)]));
    expect(byKey(actual[table]), table).toEqual(byKey(expected[table]).map(row => ({ ...row, ...changed[row[keyOf(table)]] })));
  }
}

describe('marketplace pricing of a full transfer', () => {
  // Community's schema has none of these tables, so the suites that check the columns of the others cannot see them.
  it('maps real columns, and accounts for every other one', async () => {
    for (const entity of AMP_212_TABLES) {
      const { table, key, columns } = WORKSPACE_MAPPING[entity], native = Object.keys(await db(table).columnInfo());
      expect([key, ...Object.values(columns)].filter(column => !native.includes(column)), table).toEqual([]);
      expect(uncarriedBillingColumns(entity, native), table).toEqual([]);
    }
  });

  it('restores every row, field by field, with the rules that name the provider switched off', async () => {
    const { tenant: source, id } = await priced();
    expect([...NATIVE_TABLES].sort()).toEqual([...MARKETPLACE_PRICING_TABLES].sort());
    const { path, notes, rowCounts } = await exportPackage(source, 'pricing');

    expect(notes).toEqual([]);
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).reasons).toEqual([expect.objectContaining({ category: 'changed', code: 'ARRIVES_OFF', entity: 'marketplace_renewal_rules' })]);

    for (const entity of AMP_212_TABLES) expect(rowCounts[entity], entity).toBeGreaterThan(0);
    expectNothingOfTheConnection(path, id);

    const { target, own, activate, report } = await transfer(path);
    await expectRestored(source, target, id);

    expect((await report()).marketplacePricing).toEqual({
      policies: { active: 1, archived: 1 }, assignments: { on: 2, held: 1 }, quantityLinks: { on: 1, held: 1 },
      waitsFor: { count: 1, names: ['Backup, yearly (example_provider)'] }, // not the ones that were off or ended before
      calculations: 2, publications: 2, invoices: 1, disagreements: 0,
    });
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
    for (const table of ['internal_notifications', 'notification_logs', 'email_sending_logs', 'marketplace_connections', 'marketplace_quantity_applications', 'marketplace_subject_mappings']) expect(await own(table), table).toEqual([]);

    // Nothing the restored contract has keeps its client from being billed.
    const period = { periodStart: '2026-09-01', periodEnd: '2026-10-01' }, client = (await own('clients').where({ client_name: 'Harbor Dental' }).first()).client_id;
    const there = await evaluateClientBillingHoldsForPeriod(db, source, { clientId: id.client, ...period });
    expect(there.heldBindings.map(hold => hold.bindingId)).not.toContain(id.contracted);
    expect(await evaluateClientBillingHoldsForPeriod(db, target, { clientId: client, ...period })).toMatchObject({ bindingCount: 1, heldCount: 0 });

    // Reconciliation reads the rows as they are: a price, a state or a link that changed stops the activation.
    const spoiled: Array<[string, Record<string, unknown>, Record<string, unknown>, RegExp]> = [
      ['marketplace_supplier_offers', { offer_key: 'wholesale:seat' }, { offer_name: 'Other' }, /marketplace_supplier_offers\.name/],
      ['marketplace_offer_costs', { source_revision: '2' }, { unit_cost: '9.123457' }, /marketplace_offer_costs\.unit_cost/],
      ['marketplace_pricing_policy_versions', { version_number: 2, pricing_mode: 'target_margin' }, { rate_decimal: '0.336' }, /marketplace_pricing_policy_versions\.rate/],
      ['marketplace_pricing_policy_assignments', { assignment_note: 'Whole catalog' }, { supplier_offer_id: null }, /relationship mismatch for marketplace_pricing_assignments/],
      ['marketplace_pricing_policy_assignments', { status: 'inactive' }, { status: 'active' }, /Rule mismatch for marketplace_pricing_assignments/],
      ['marketplace_pricing_policy_assignments', { status: 'inactive' }, { metadata: '{}' }, /marketplace_pricing_assignments\.metadata/],
      ['marketplace_pricing_decisions', { pricing_mode: 'target_margin' }, { decision_payload: '{}' }, /marketplace_pricing_decisions\.payload/],
      ['marketplace_pricing_publications', { status: 'applied', scope_kind: 'contract_item' }, { sell_unit_rate_minor_units: 1 }, /marketplace_pricing_publications\.sell_unit_rate_minor/],
      ['marketplace_invoice_evidence_snapshot_segments', { segment_ordinal: 0 }, { cost_unit_rate: '1' }, /marketplace_invoice_evidence_segments\.cost_unit_rate/],
      ['marketplace_renewal_window_rules', { scope_kind: 'tenant' }, { status: 'active' }, /Rule mismatch for marketplace_renewal_rules/],
    ];
    for (const [table, where, change, message] of spoiled) {
      const row = await own(table).where(where).first(), at = { [keyOf(table)]: row[keyOf(table)] };
      const back = Object.fromEntries(Object.keys(change).map(column => [column, row[column] !== null && typeof row[column] === 'object' ? JSON.stringify(row[column]) : row[column]]));
      expect(await own(table).where(at).update(change), table).toBe(1);
      await expect(activate(), `${table} ${Object.keys(change)}`).rejects.toThrow(message);
      await own(table).where(at).update(back);
    }
    expect((await activate()).state).toBe('activated');
  }, 300_000);

  it('imports from Settings without what needs the provider, and names that by count', async () => {
    const { tenant: source, id } = await priced({ stays: true });
    await db('service_catalog').where({ tenant: source, service_id: id.seat }).update({ sku: 'SEAT-1' });
    const { path, notes, rowCounts } = await exportPackage(source, 'connected');
    const inOrder = (statements: unknown[]) => statements.map(statement => JSON.stringify(statement)).sort();
    expect(inOrder(notes.map(({ code, entity, count, fields }) => [code, entity, count, fields]))).toEqual(inOrder([
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_quantity_updates', undefined, undefined],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_offer_costs', 1, 'provider_offer_costs'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_pricing_decisions', 1, 'provider_cost_calculations'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_pricing_publications', 1, 'provider_cost_calculations'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_quantity_links', 1, 'subscription_quantity_links'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_pricing_review_issues', 1, 'open_marketplace_issues'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_reconciliation_issues', 1, 'open_marketplace_issues'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_reconciliation_issues', 1, 'subscription_quantity_links'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_invoice_evidence', 1, 'draft_invoice_evidence'],
      ['FINANCIAL_HISTORY_UNSUPPORTED', 'marketplace_renewal_rules', 2, 'provider_renewal_rules'],
    ]));
    expectNothingOfTheConnection(path, id);
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts, exclusions: notes }).verdict).toBe('partial');

    // The new workspace already sells the product, by a policy of that key and from the same price list.
    const { workspace, product, put } = await workspaceSelling('Reseller MSP, new', 'SEAT-1'), here = { policy: randomUUID(), rule: randomUUID(), offer: randomUUID() };
    await put('marketplace_pricing_policies', { policy_id: here.policy, policy_key: 'standard-margin', policy_name: 'Mine' });
    await put('marketplace_pricing_policy_assignments', { assignment_id: here.rule, scope_kind: 'product', service_id: product, policy_id: here.policy, effective_start: '2026-09-01T00:00:00Z' });
    await put('marketplace_supplier_offers', { supplier_offer_id: here.offer, offer_key: 'wholesale:seat', offer_name: 'Seat from a list', mapping_status: 'mapped', service_id: product });
    const { migrationJobId, review, own, report } = await importInto(workspace, path);
    expect(review.duplicates).toContainEqual({ area: 'marketplace_pricing_policies', count: 1, names: ['Standard margin'] });
    expect(review.gaps.filter(gap => gap.entity?.startsWith('marketplace_')).map(gap => [gap.entity, gap.category])).toEqual(expect.arrayContaining([
      ['marketplace_quantity_updates', 'money'], ['marketplace_quantity_links', 'money'], ['marketplace_invoice_evidence', 'money'], ['marketplace_renewal_rules', 'money']]));

    // What gives way here was on the list that was agreed to: the product with its own rule, and the offer.
    expect(review.replaces).toEqual({ codes: [], records: [
      expect.objectContaining({ entity: 'services', id: product, incoming: 'Business seat', code: 'sku', pricing: true }),
      expect.objectContaining({ entity: 'marketplace_supplier_offers', id: here.offer, name: 'Seat from a list', incoming: 'Seat, monthly' })] });

    // Both policies are here, neither changed by the other. The product is priced as at the source.
    const mine = own('marketplace_pricing_policies').where({ policy_id: here.policy }), replaced = own('marketplace_pricing_policy_assignments').where({ assignment_id: here.rule });
    expect(await mine).toEqual([expect.objectContaining({ policy_key: 'standard-margin', policy_name: 'Mine', status: 'active' })]);
    expect(await replaced).toEqual([expect.objectContaining({ status: 'inactive', policy_id: here.policy })]);
    expect(await own('marketplace_supplier_offers').where({ offer_key: 'wholesale:seat' })).toEqual([expect.objectContaining({ supplier_offer_id: here.offer, offer_name: 'Seat, monthly' })]);
    await replaced.clone().delete();
    await mine.clone().delete();
    await expectRestored(source, workspace.tenant, id, { [id.policy]: { policy_key: 'standard-margin-2' }, [id.offer]: { created_at: expect.any(String) } });
    expect(report).toMatchObject({ partial: true, gaps: review.gaps, adjustments: { PRODUCT_PRICING_REPLACED: ['Business seat'] }, marketplacePricing: { assignments: { on: 2, held: 1 }, quantityLinks: { on: 1, held: 1 }, calculations: 2, publications: 2, invoices: 1, disagreements: 0 } });
    expect(await confirmTenantImport(migrationJobId)).toEqual({ ok: true });
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  }, 300_000);

  /** The margin rule of the fixture waits for the renewal of a contract that has none. */
  const everyMonth = (source: string, id: MarketplacePricingIds, values = {}) => db('marketplace_pricing_policy_versions').where({ tenant: source, policy_version_id: id.margin })
    .update({ repricing_timing: 'next_service_period_boundary', ...values });
  const reportedCost = (source: string, id: MarketplacePricingIds, offer: string, unit_cost: string) => db('marketplace_offer_costs').insert({ tenant: source, cost_entry_id: randomUUID(), supplier_offer_id: offer, connection_id: id.connection,
    source_kind: 'provider_api', finality: 'final', unit: 'seat', currency_code: 'USD', unit_cost, effective_start: '2026-09-01T00:00:00Z', effective_date_basis: 'source_effective', observed_at: '2026-09-01T00:00:00Z', source_evidence_ref: 'reported', content_fingerprint: 'reported' });

  /** The seat is priced by the margin rule, and neither the rule nor the quantity link says from which offer. */
  async function calculatesWithoutNaming(source: string, id: MarketplacePricingIds): Promise<void> {
    const change = (table: string, where: object, values: object) => db(table).where({ tenant: source, ...where }).update(values);
    await everyMonth(source, id);
    await change('service_catalog', { service_id: id.seat }, { sku: 'SEAT-1' });
    await change('marketplace_pricing_policy_assignments', { assignment_id: id.itemRule }, { status: 'archived' });
    await change('marketplace_pricing_policy_assignments', { assignment_id: id.productRule }, { supplier_offer_id: null, cost_authority_policy: null });
    await change('marketplace_contract_item_bindings', { binding_id: id.contracted }, { supplier_offer_id: null, cost_authority_policy: null, stale_after_ms: null });
  }

  it.each(['product', 'contract_item'] as const)('calculates from the offer of the source when the product had offers and a rule of its own here (rule of the source: %s)', async scope_kind => {
    const { tenant: source, id } = await priced();
    await calculatesWithoutNaming(source, id);
    if (scope_kind === 'contract_item') {
      await db('marketplace_pricing_policy_assignments').where({ tenant: source, assignment_id: id.productRule }).update({ scope_kind, client_contract_id: id.assignment, contract_line_id: id.line, config_id: id.seatConfig });
    }
    const { workspace, product, put } = await workspaceSelling('Reseller MSP, own list', 'SEAT-1');
    // Another distributor sells it too, and the offer both workspaces have costs something else here.
    const { rows: [other] } = await applyPriceList(workspace.tenant, workspace.admin, { sku: 'SEAT-1', vendorName: 'Other distributor', wholesaleCost: '7.10' });
    const same = await upsertSupplierOffer(db, workspace.tenant, { offerKey: 'wholesale:seat', offerName: 'Seat here', serviceId: product });
    await recordManualSupplierCost(db, workspace.tenant, { supplierOfferId: same.supplier_offer_id, unit: 'seat', currencyCode: 'USD', unitCost: '5', finality: 'final', effectiveStart: '2026-09-10T00:00:00Z', attributedBy: workspace.admin, attributionNote: 'Typed here', sourceEvidenceRef: 'typed' });
    const policy_id = randomUUID();
    await put('marketplace_pricing_policies', { policy_id, policy_key: 'mine', policy_name: 'Mine' });
    await put('marketplace_pricing_policy_assignments', { assignment_id: randomUUID(), scope_kind: 'product', service_id: product, policy_id, supplier_offer_id: other.supplierOfferId, effective_start: '2026-09-12T00:00:00Z' });
    const { own, report, review } = await importInto(workspace, (await exportPackage(source, `own-list-${scope_kind}`)).path);
    expect(review.replaces!.records.map(({ entity, id: replaced, pricing }) => [entity, replaced, pricing])).toEqual([['services', product, true], ['marketplace_supplier_offers', same.supplier_offer_id, undefined]]);

    expect(await holds(source)).toEqual([['seats', false, '9.123456', []]]);
    expect(await holds(workspace.tenant)).toEqual(await holds(source));
    // What was set up here is still here, but no longer decides anything, and the result says so.
    expect(await own('marketplace_pricing_policy_assignments').where({ policy_id })).toEqual([expect.objectContaining({ status: 'inactive', supplier_offer_id: other.supplierOfferId })]);
    expect(await own('marketplace_supplier_offers').where({ service_id: null, mapping_status: 'unmapped' }).whereLike('offer_key', 'csv:%')).toHaveLength(1);
    expect(await own('marketplace_offer_costs').where({ supplier_offer_id: same.supplier_offer_id, source_evidence_ref: 'typed' })).toEqual([expect.objectContaining({ status: 'superseded', unit_cost: '5.000000' })]);
    expect({ ...report.adjustments, PRODUCT_PRICING_REPLACED: [...new Set(report.adjustments.PRODUCT_PRICING_REPLACED)] }).toEqual({ PRODUCT_PRICING_REPLACED: ['Business seat'], OFFER_COSTS_REPLACED: ['Seat, monthly'] });
    expect(publishEvent).not.toHaveBeenCalled();
    expect(publishWorkflowEvent).not.toHaveBeenCalled();
  }, 300_000);

  it('lists a matched offer without its product, and starts nothing that was not agreed to', async () => {
    const { tenant: source, id } = await priced();
    await db('service_catalog').where({ tenant: source, service_id: id.seat }).update({ sku: 'SEAT-1' });
    const vendor = (await db('marketplace_supplier_offers').where({ tenant: source, supplier_offer_id: id.unmapped }).first('vendor_id')).vendor_id;
    const { vendor_name } = await db('vendors').where({ tenant: source, vendor_id: vendor }).first('vendor_name');
    const { path } = await exportPackage(source, 'offer-only');
    // The seat has another SKU here, so it is another product; the price list and the typed offer are the same.
    const { workspace, product, put } = await workspaceSelling('Reseller MSP, other SKU', 'OTHER-1'), mine = randomUUID();
    await put('vendors', { vendor_id: mine, vendor_name });
    const listed = await upsertSupplierOffer(db, workspace.tenant, { offerKey: 'wholesale:seat', offerName: 'Seat here', serviceId: product });
    const typed = await upsertSupplierOffer(db, workspace.tenant, { offerKey: `manual:${mine}:mail-archive:standard`, offerName: 'Archive here', vendorId: mine });
    await upsertSupplierOffer(db, workspace.tenant, { offerKey: `manual:${mine}:other:standard`, offerName: 'Only here', vendorId: mine });

    const migrationJobId = await uploadPackage(workspace, await readFile(path)), reviewed = async () => (await getTenantImport(migrationJobId))!.review!;
    const listing = async () => (await reviewed()).replaces!.records.map(({ entity, id: replaced, pricing }) => [entity, replaced, pricing]);
    const both = [['suppliers', mine, undefined], ['marketplace_supplier_offers', typed.supplier_offer_id, undefined], ['marketplace_supplier_offers', listed.supplier_offer_id, undefined]];
    expect(await listing()).toEqual(both);
    const start = async (acceptReplacements: boolean) => startTenantImport(migrationJobId, { fingerprint: (await reviewed()).fingerprint, acceptGaps: true, acceptReplacements });
    expect(await start(false)).toEqual({ ok: false, code: 'NOT_ACCEPTED' });

    // The product gets the SKU after the start: it and its rule are not on the list, so nothing is imported.
    const policy_id = randomUUID();
    expect(await start(true)).toEqual({ ok: true });
    await db('service_catalog').where({ tenant: workspace.tenant, service_id: product }).update({ sku: 'SEAT-1' });
    await work();
    expect(await reviewed()).toMatchObject({ replacesChanged: true });
    expect(await listing()).toEqual([['services', product, undefined], ...both]);
    expect(await start(true)).toEqual({ ok: true });
    await put('marketplace_pricing_policies', { policy_id, policy_key: 'mine', policy_name: 'Mine' });
    await put('marketplace_pricing_policy_assignments', { assignment_id: randomUUID(), scope_kind: 'product', service_id: product, policy_id, effective_start: '2026-09-12T00:00:00Z' });
    await work();
    expect(await listing()).toEqual([['services', product, true], ...both]);
    const own = (table: string): any => db(table).where({ tenant: workspace.tenant });
    expect(await own('marketplace_pricing_policy_assignments')).toEqual([expect.objectContaining({ policy_id, status: 'active' })]);
    expect((await own('marketplace_supplier_offers').orderBy('offer_name')).map((row: any) => row.offer_name)).toEqual(['Archive here', 'Only here', 'Seat here']);

    // Agreed to as it is now, the import writes over the listed records and leaves the other offer alone.
    expect(await start(true)).toEqual({ ok: true });
    await work();
    expect((await own('migration_record_outcomes').where({ action: 'failed' })).map((row: any) => row.errors)).toEqual([]);
    const names = Object.fromEntries((await own('marketplace_supplier_offers')).map((row: any) => [row.supplier_offer_id, row.offer_name]));
    expect(names).toMatchObject({ [typed.supplier_offer_id]: 'Mail archive', [listed.supplier_offer_id]: 'Seat, monthly' });
    expect(Object.values(names).filter(name => name === 'Only here')).toHaveLength(1);
    expect(await own('marketplace_pricing_policy_assignments').where({ policy_id })).toEqual([expect.objectContaining({ status: 'inactive' })]);
  }, 300_000);

  // The rule of the backup, and whether it and the quantity link need the offer the provider reported.
  it.each([
    ['none of the two names an offer', { supplier_offer_id: null }, true],
    ['only the rule of the product names it', { assignment_note: 'Names it' }, true],
    ['the contract item has a fixed price', { status: 'inactive', supplier_offer_id: null }, false],
  ] as const)('holds nothing back for a cost that stayed with the provider: %s', async (_name, rule, needed) => {
    const { tenant: source, id } = await priced(), put = (table: string, row: object) => db(table).insert({ ...row, tenant: source });
    await db('marketplace_pricing_policy_assignments').where({ tenant: source, assignment_id: id.providerRule }).update(rule);
    const item = { client_contract_id: id.assignment, contract_line_id: id.line, service_id: id.backup, config_id: id.backupConfig, effective_start: '2026-09-01T00:00:00Z' }, link = randomUUID();
    if (!needed) await put('marketplace_pricing_policy_assignments', { ...item, assignment_id: randomUUID(), scope_kind: 'contract_item', pricing_override_mode: 'fixed_rate', fixed_unit_price: '4.5', fixed_unit_rate_minor_units: 450, fixed_currency_code: 'USD', assignment_note: 'Fixed' });
    await put('marketplace_contract_item_bindings', { ...item, binding_id: link, quantity_authority: 'contracted', measure: 'backups', unit_of_measure: 'seat', binding_note: 'Names no offer' });
    await everyMonth(source, id, { cost_authority_policy: 'provider_api' });
    await reportedCost(source, id, id.providerOffer, '3');
    const seat = ['seats', false, null, []];
    expect(new Set(await holds(source))).toEqual(new Set([seat, ['backups', false, needed ? '3.000000' : null, []]]));

    const { path } = await exportPackage(source, `unnamed-${id.contract}`);
    expectNothingOfTheConnection(path, id);
    const { target, own, report, activate } = await transfer(path);
    expect(new Set(await holds(target))).toEqual(new Set(needed ? [seat] : [seat, ['backups', false, null, []]]));
    const restored = await own('marketplace_contract_item_bindings').where({ binding_note: 'Names no offer' }).first();
    const waits = { held_by_import: { status_at_source: 'active', waits_for: { offer: { ...OFFER, implied: true } } } };
    expect(restored).toMatchObject(needed ? { status: 'inactive', supplier_offer_id: null, metadata: waits } : { status: 'active', metadata: {} });
    if (needed) expect((await report()).marketplacePricing).toMatchObject({ assignments: { held: 1 }, quantityLinks: { held: 2 }, waitsFor: { count: 1, names: ['Backup, yearly (example_provider)'] } });
    else expect(await own('marketplace_pricing_policy_assignments').where({ assignment_note: 'Fixed' })).toEqual([expect.objectContaining({ status: 'active', metadata: {} })]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('switches off a rule whose offer comes across and whose costs stay with the provider', async () => {
    const { tenant: source, id } = await priced();
    await calculatesWithoutNaming(source, id);
    await everyMonth(source, id, { cost_authority_policy: 'provider_api' });
    await reportedCost(source, id, id.offer, '6');
    expect(await holds(source)).toEqual([['seats', false, '6.000000', []]]);
    const { target, own, report } = await transfer((await exportPackage(source, 'reported-costs')).path);
    expect(await holds(target)).toEqual([]);
    expect(await own('marketplace_pricing_policy_assignments').where({ assignment_note: 'Whole catalog' }).first()).toMatchObject({ status: 'inactive', supplier_offer_id: null,
      metadata: { held_by_import: { waits_for: { offer: { provider_key: 'example_provider', display_name: 'Seat, monthly', external_id: null, implied: true } } } } });
    expect((await report()).marketplacePricing.waitsFor.names).toContain('Seat, monthly (example_provider)');
  }, 240_000);

  it.each([true, false])('knows a price list and a typed cost again when they are entered once more (list applied here before: %s)', async before => {
    const { tenant: source, user, id } = await priced(), list = { sku: 'SEAT-1', vendorName: 'Wholesale Cloud', wholesaleCost: '9.50' };
    await db('service_catalog').where({ tenant: source, service_id: id.seat }).update({ sku: 'SEAT-1' });
    expect(await applyPriceList(source, user, list)).toMatchObject({ appliedWholesaleCount: 1 });
    // As the screen writes it: the author is in the text the cost is found by.
    const typed = (tenant: string, author: string, supplierOfferId: string) => recordManualSupplierCost(db, tenant, { supplierOfferId, unit: 'seat', currencyCode: 'USD', unitCost: '9.75', effectiveStart: '2026-09-15T00:00:00.000Z',
      attributedBy: author, attributionNote: 'Typed', sourceEvidenceRef: `manual:${author}:2026-09-15T00:00:00.000Z` });
    expect(await typed(source, user, id.unmapped)).toMatchObject({ created: true });
    const { workspace } = await workspaceSelling('Reseller MSP, same list', 'SEAT-1');
    if (before) expect(await applyPriceList(workspace.tenant, workspace.admin, list)).toMatchObject({ appliedWholesaleCount: 1 });
    const { own, report } = await importInto(workspace, (await exportPackage(source, `list-${before}`)).path);

    const listed = () => own('marketplace_offer_costs').where({ source_kind: 'csv_import' });
    expect(await listed()).toEqual([expect.objectContaining({ status: 'active', unit_cost: '9.500000' })]);
    expect(report.adjustments).toEqual({});
    expect(await applyPriceList(workspace.tenant, workspace.admin, list)).toMatchObject({ appliedWholesaleCount: 0, reusedWholesaleCount: 1 });
    expect(await listed()).toEqual([expect.objectContaining({ status: 'active', unit_cost: '9.500000' })]);
    const author = await own('users').where({ email: `${user}@example.invalid` }).first('user_id'), vendor = await own('vendors').where({ vendor_name: 'Wholesale Cloud' });
    expect(vendor).toHaveLength(1);
    const offer = await own('marketplace_supplier_offers').where({ offer_key: `manual:${vendor[0].vendor_id}:mail-archive:standard` }).first('supplier_offer_id');
    expect(await typed(workspace.tenant, author.user_id, offer.supplier_offer_id)).toMatchObject({ created: false });
  }, 300_000);

  it('copies what contradicts itself at the source, and says how much does', async () => {
    const { tenant: source, id } = await priced();
    await db('marketplace_pricing_publications').where({ tenant: source, publication_id: id.catalogPublication }).update({ decision_fingerprint: 'an earlier calculation' });
    await db('marketplace_invoice_evidence_snapshots').where({ tenant: source, snapshot_id: id.evidence }).update({ segment_count: 7 });
    const { own, activate, report } = await transfer((await exportPackage(source, 'contradiction')).path);
    expect((await report()).marketplacePricing).toMatchObject({ disagreements: 2 });
    expect(await own('marketplace_pricing_publications').where({ decision_fingerprint: 'an earlier calculation' })).toHaveLength(1);
    expect(await own('marketplace_invoice_evidence_snapshots')).toEqual([expect.objectContaining({ segment_count: 7 })]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('leaves a tenant without any of this as it was', async () => {
    const { tenant: source } = await emptyTenant();
    await db('clients').insert({ tenant: source, client_id: randomUUID(), client_name: 'Only client', default_currency_code: 'USD' });
    const { path, notes, rowCounts } = await exportPackage(source, 'plain');
    expect(notes).toEqual([]);
    for (const entity of AMP_212_TABLES) expect(rowCounts[entity] ?? 0, entity).toBe(0);
    expect(await preflightWorkspaceTransfer(db, path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });
    const { report, activate } = await transfer(path);
    expect(await report()).not.toHaveProperty('marketplacePricing');
    expect((await activate()).state).toBe('activated');
  }, 120_000);

  it('still restores a package written before marketplace pricing travelled', async () => {
    const { tenant: source } = await priced();
    const { path } = await exportPackage(source, 'current'), older = join(directory, 'older.amp'), reader = new AmpSqliteReader(path);
    try {
      const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
      for (const table of AMP_ALLOWLISTED_TABLES) if (table !== 'amp_manifest' && table !== 'protected_files' && !([...AMP_212_TABLES, ...AMP_213_TABLES] as string[]).includes(table)) rows[table] = reader.allRows(table as AmpTable);
      new AmpPackageBuilder(older).write({ ...manifest, format_version: '2.11.0' }, rows);
    } finally { reader.close(); }
    const { own, report, activate } = await transfer(older);
    for (const table of NATIVE_TABLES) expect(await own(table), table).toEqual([]);
    expect(await report()).not.toHaveProperty('marketplacePricing');
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('keeps the co-managed export as it was', async () => {
    const { tenant: source } = await priced();
    const shared = await new AmpExportService(db, source).exportWorkspace(), reader = new AmpSqliteReader(shared.path);
    try {
      for (const entity of AMP_212_TABLES) expect(reader.allRows(entity), entity).toEqual([]);
    } finally { reader.close(); await shared.dispose(); }
  }, 120_000);
});
