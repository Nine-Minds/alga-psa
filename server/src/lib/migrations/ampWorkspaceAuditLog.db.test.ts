import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageProvider } from '@alga-psa/storage/providers/LocalStorageProvider';
import { AMP_213_TABLES, AMP_ALLOWLISTED_TABLES, type AmpTable } from '@alga-psa/migration-spec';
import { AmpPackageBuilder, AmpSqliteReader, extractZipEntry, readZipDirectory } from '@alga-psa/migration-sdk';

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
import { AUDIT_SECRETS, seedAuditLog } from '../../../test-utils/auditLogFixture';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { buildMergedEeMigrationsDir } from '../../../test-utils/eeMigrations';
import { handleMigrationApplyJob } from '@alga-psa/jobs/handlers/migrationApplyHandler';
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { writeCsvBundle } from '@alga-psa/jobs/lib/migrations/csvBundle';
import { estimateExportMemory } from '@alga-psa/jobs/lib/migrations/exportMemory';
import { exportRestoreVerdict } from '@alga-psa/jobs/lib/migrations/transferBlockers';
import { preflightWorkspaceTransfer } from '@alga-psa/jobs/lib/migrations/workspaceTransferPreflight';
import type { WorkspaceExclusionNote } from '@alga-psa/jobs/lib/migrations/workspaceExport';
import { listInvoiceAuditHistory } from '@alga-psa/db';
import { AmpWorkspaceImportService } from './AmpWorkspaceImportService';

type Row = Record<string, any>;

afterAll(() => { vi.unstubAllEnvs(); });

async function emptyTenant(): Promise<{ tenant: string; user: string }> {
  const tenant = randomUUID(), user = randomUUID();
  await db('tenants').insert({ tenant, client_name: 'Care MSP', email: `owner-${tenant}@example.invalid`, product_code: 'psa' });
  await db('users').insert({ tenant, user_id: user, username: user, email: `${user}@example.invalid`, hashed_password: 'not-a-login', user_type: 'internal', is_inactive: false, first_name: 'Robin', last_name: 'Operator' });
  return { tenant, user };
}
const audited = async () => {
  const owner = await emptyTenant();
  return { ...owner, ...await seedAuditLog(db, owner) };
};

/** One snapshot as both formats, the way an export from Settings writes them. */
async function exportBoth(tenant: string, name: string) {
  const path = join(directory, `${name}.amp`), csv = join(directory, `${name}.zip`), notes: WorkspaceExclusionNote[] = [];
  const service = new AmpExportService(db, tenant);
  let rowCounts: Record<string, number> = {};
  await service.withTenantOwnerSnapshot({ includeFiles: true, signals: { onExclusion: note => { notes.push(note); } } }, async snapshot => {
    const result = await service.writeAmpPackage(snapshot);
    rowCounts = result.rowCounts;
    try { await copyFile(result.path, path); } finally { await result.dispose(); }
    const bundle = await writeCsvBundle({ rows: snapshot.rows, attachments: snapshot.attachments, streamed: snapshot.streamed, includeFiles: true, manifest: {
      packageId: result.manifest.package_id, formatVersion: result.manifest.format_version, producerName: 'alga-export', producerVersion: '1.0.0',
      exportStartedAt: snapshot.window.startedAt, exportCompletedAt: snapshot.window.completedAt } });
    try { await copyFile(bundle.path, csv); } finally { await bundle.dispose(); }
  });
  return { path, csv, notes, rowCounts };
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
  const own = (table: string): any => db(table).where({ tenant: target });
  expect((await own('migration_record_outcomes').where({ action: 'failed' })).map((row: Row) => row.errors)).toEqual([]);
  const job = await own('migration_jobs').first();
  expect(job.state, job.error).toBe('completed');
  return { target, own, activate: () => installer.activate(target, migrationJobId, digest) };
}

const NAMES: Record<string, string> = { invoices: 'number', organizations: 'name', client_contracts: 'starts_on' };
/** The entries of a package as an auditor reads them, with what each link leads to instead of its id. */
function entriesOf(path: string): Row[] {
  const reader = new AmpSqliteReader(path);
  try {
    const people = new Map(reader.allRows('people').map((row: Row) => [row.package_record_id, row.first_name]));
    return reader.allRows('audit_entries').map((row: Row) => ({
      at: row.occurred_at, operation: row.operation, type: row.record_type, record: row.record_source_id, entity: row.record_entity, actor: row.actor_source_id, name: row.actor_name,
      changes: JSON.parse(row.changes), details: JSON.parse(row.details), person: row.actor_package_record_id && people.get(row.actor_package_record_id),
      about: row.record_package_record_id && (reader.allRows(row.record_entity) as Row[]).find(target => target.package_record_id === row.record_package_record_id)?.[NAMES[row.record_entity]],
    })).sort((left, right) => `${left.at}${left.operation}`.localeCompare(`${right.at}${right.operation}`));
  } finally { reader.close(); }
}

/** The bytes of every file inside a package or a bundle. */
async function contents(path: string): Promise<Map<string, Buffer>> {
  const found = new Map<string, Buffer>();
  for (const [index, entry] of readZipDirectory(path, 50_000).entries()) {
    const file = join(directory, `entry-${index}-${randomUUID()}`);
    extractZipEntry(path, entry, file, { maxBytes: 256 * 1024 * 1024 });
    found.set(entry.name, await readFile(file));
  }
  return found;
}

describe.each(['community', 'enterprise'])('the audit log of a full transfer, on the %s schema', schema => {
  let migrationsDir: string | undefined;
  beforeAll(async () => {
    if (schema === 'enterprise') {
      migrationsDir = buildMergedEeMigrationsDir();
      db = await createTestDbConnection({ databaseName: 'amp_audit_log_test', migrationsDir, runSeeds: false });
    } else {
      // The Citus lane has no database of its own for a suite; every suite there builds one.
      db = process.env.TEST_DB_BACKEND === 'citus' ? await createTestDbConnection({ runSeeds: false }) : openAmpTestDatabase(ampTestDatabaseName());
    }
    directory = await mkdtemp(join(tmpdir(), 'amp-audit-log-'));
    vi.stubEnv('DB_HOST_ADMIN', String(db.client.connectionSettings.host));
    vi.stubEnv('DB_PORT_ADMIN', String(db.client.connectionSettings.port));
    storage = new LocalStorageProvider({ type: 'local', basePath: join(directory, 'storage'), maxFileSize: 50_000_000, allowedMimeTypes: ['*/*'], retentionDays: 7 });
  }, 600_000);
  afterAll(async () => {
    for (const path of [directory, migrationsDir]) if (path) await rm(path, { recursive: true, force: true });
    await db?.destroy();
  });

  it('keeps every entry as it was, over two moves', async () => {
    const { tenant: source, user, id, carried, withheld } = await audited();
    const first = await exportBoth(source, 'first'), entries = entriesOf(first.path);
    expect(first.rowCounts.audit_entries).toBe(carried);
    expect(entries).toHaveLength(carried);
    const of = (operation: string) => entries.find(entry => entry.operation === operation);
    expect(of('invoice_finalized')).toMatchObject({ type: 'invoices', record: id.invoice, about: 'INV-1', actor: user, name: 'Robin Operator', person: 'Robin', changes: { status: 'sent' }, details: { invoiceNumber: 'INV-1', before: { status: 'draft' } } });
    // The invoice is gone, and so is the person: both keep their original id, and lead nowhere.
    expect(of('invoice_deleted')).toMatchObject({ record: id.deletedInvoice, entity: 'invoices', about: null, actor: user, details: { invoiceNumber: 'INV-0' } });
    expect(of('invoice_unfinalized')).toMatchObject({ at: '2026-10-02T09:00:00.123456Z', about: 'INV-1', actor: id.deletedUser, name: null, person: null, details: { before: { status: 'sent' } } });
    expect(of('contract_auto_renewal_extension')).toMatchObject({ entity: 'client_contracts', about: expect.stringContaining('2026-01-01'), actor: null, name: null });
    expect(of('UPDATE')).toMatchObject({ type: 'clients', entity: 'organizations', about: 'Harbor Dental' });
    // Stored against the run; the client and the contract are named in the changes.
    expect(of('workflow_action:clients.delete')).toMatchObject({ type: 'workflow_runs', record: id.run, entity: null, about: null, changes: { client_id: id.deletedClient, deleted: true } });
    expect(of('workflow_action:crm.convert_quote')).toMatchObject({ record: id.run, changes: { quote_id: id.quote, target: 'contract', contract_id: id.contract } });

    const stated = first.notes.filter(note => note.code.startsWith('AUDIT_')).map(({ packageRecordId, reason, code, entity, count, fields }) => ({ packageRecordId, reason, code, entity, count, fields }));
    expect(stated).toEqual([
      { packageRecordId: 'audit-entries-withheld:security', reason: 'secret', code: 'AUDIT_SECURITY_WITHHELD', entity: 'audit_entries', ...withheld.security },
      { packageRecordId: 'audit-entries-withheld:other', reason: 'deferred', code: 'AUDIT_ENTRIES_NOT_CARRIED', entity: 'audit_entries', ...withheld.other },
      { packageRecordId: 'audit-entries-withheld:details', reason: 'deferred', code: 'AUDIT_DETAILS_WITHHELD', entity: 'audit_entries', ...withheld.details, fields: undefined },
    ]);
    // None of that stands in the way of a complete transfer.
    expect(exportRestoreVerdict({ formats: ['amp'], rowCounts: first.rowCounts, exclusions: first.notes })).toMatchObject({ reasons: [{ category: 'changed', code: 'ARRIVES_AS_AUDIT_HISTORY', entity: 'audit_entries', count: carried }] });
    expect(await preflightWorkspaceTransfer(db, first.path, randomUUID())).toMatchObject({ state: 'ready', issues: [] });

    const { target, own, activate } = await transfer(first.path);
    const kept: Row[] = await own('audit_logs').where({ operation: 'amp_audit_history_imported' }), people: Row[] = await own('users');
    expect(kept).toHaveLength(carried);
    for (const row of kept) {
      expect(row).toMatchObject({ user_id: null, table_name: 'audit_logs', record_id: row.audit_id, changed_data: {} });
      expect(new Date(row.timestamp).toISOString()).toBe(new Date(row.details.amp_record.occurred_at).toISOString());
    }
    const invoice = await own('invoices').where({ invoice_number: 'INV-1' }).first('invoice_id');
    expect(kept.find(row => row.details.amp_record.operation === 'invoice_finalized')!.details.amp_references)
      .toEqual({ actor: { entityType: 'people', id: people.find(person => person.first_name === 'Robin')!.user_id }, record: { entityType: 'invoices', id: invoice.invoice_id } });
    // No screen of the new workspace takes an old entry for something that happened there.
    expect(await listInvoiceAuditHistory(db, target, invoice.invoice_id)).toEqual([]);
    expect(await own('audit_logs').whereIn('user_id', people.map(person => person.user_id)).whereNot({ operation: 'amp_audit_history_imported' }).whereIn('table_name', ['invoices', 'clients', 'client_contracts'])).toEqual([]);

    const second = await exportBoth(target, 'second');
    expect(entriesOf(second.path)).toEqual(entries);
    expect(second.notes.filter(note => note.code.startsWith('AUDIT_'))).toEqual([]);
    const reader = new AmpSqliteReader(second.path);
    try {
      expect(reader.allRows('audit_entries').map((row: Row) => JSON.parse(row.extension_json)['amp:source_identity'].namespace)).toEqual(Array(carried).fill(`alga:${source}`));
    } finally { reader.close(); }

    // Reconciliation reads the history back: an entry somebody changed or took over stops the activation.
    const row = kept[0], spoiled: Array<[Record<string, unknown>, RegExp]> = [
      [{ user_id: people[0].user_id }, /Missing audit history/],
      [{ details: JSON.stringify({ ...row.details, amp_record: { ...row.details.amp_record, operation: 'other' } }) }, /Audit history mismatch/],
      [{ details: JSON.stringify({ ...row.details, amp_references: { actor: null, record: { entityType: 'invoices', id: randomUUID() } } }) }, /Audit history reference mismatch/],
    ];
    for (const [change, message] of spoiled) {
      await own('audit_logs').where({ audit_id: row.audit_id }).update(change);
      await expect(activate()).rejects.toThrow(message);
      await own('audit_logs').where({ audit_id: row.audit_id }).update({ user_id: null, details: JSON.stringify(row.details) });
    }
    expect((await activate()).state).toBe('activated');
  }, 300_000);

  it('lets no secret and nothing of another workspace into a package or a bundle', async () => {
    const { tenant: source } = await audited(), other = await audited();
    await db('clients').where({ tenant: other.tenant }).update({ client_name: 'Neighbour Ltd' });
    const { path, csv, rowCounts } = await exportBoth(source, 'safe');
    expect(rowCounts.audit_entries).toBe(other.carried);
    const files = new Map([...await contents(path), ...await contents(csv)]);
    expect([...files.keys()]).toEqual(expect.arrayContaining(['data.sqlite', 'audit_entries.csv', 'exclusions.csv', 'README.txt']));
    const strangers = [...await db('audit_logs').where({ tenant: other.tenant }).pluck('audit_id'), other.tenant, other.user, ...Object.values(other.id)];
    for (const [name, bytes] of files) for (const text of [...Object.values(AUDIT_SECRETS), ...strangers]) expect(bytes.includes(text), `${text} in ${name}`).toBe(false);
    // The search has to be able to find something.
    expect(files.get('data.sqlite')!.includes('workflow_action:clients.delete')).toBe(true);
    expect(files.get('audit_entries.csv')!.includes('invoice_deleted')).toBe(true);
    expect(files.get('exclusions.csv')!.toString()).toContain('passwords, sign-in and mobile devices (2)');
  }, 240_000);

  it('reads the log page by page without counting it as memory', async () => {
    const { tenant: source, user, id, carried } = await audited(), more = 4_500;
    const before = await estimateExportMemory(db, source, { includeBilling: true });
    await db.batchInsert('audit_logs', Array.from({ length: more }, () => ({ tenant: source, audit_id: randomUUID(), user_id: user, operation: 'invoice_finalized', table_name: 'invoices',
      record_id: id.invoice, changed_data: '{"status":"sent"}', details: '{"invoiceNumber":"INV-1"}', timestamp: '2026-10-03T00:00:00Z' })), 500);
    expect(await estimateExportMemory(db, source, { includeBilling: true })).toEqual(before);
    const { path, rowCounts } = await exportBoth(source, 'pages'), entries = entriesOf(path).length;
    expect([rowCounts.audit_entries, entries]).toEqual([carried + more, carried + more]);
  }, 240_000);

  it('still restores a package written before the audit log travelled', async () => {
    const { tenant: source } = await audited();
    const { path } = await exportBoth(source, 'current'), older = join(directory, 'older.amp'), reader = new AmpSqliteReader(path);
    try {
      const { content_sha256: _content, ...manifest } = reader.manifestRows()[0], rows: Record<string, Record<string, unknown>[]> = {};
      for (const table of AMP_ALLOWLISTED_TABLES) if (table !== 'amp_manifest' && table !== 'protected_files' && !(AMP_213_TABLES as readonly string[]).includes(table)) rows[table] = reader.allRows(table as AmpTable);
      new AmpPackageBuilder(older).write({ ...manifest, format_version: '2.12.0' }, rows);
    } finally { reader.close(); }
    const { own, activate } = await transfer(older);
    expect(await own('audit_logs').where({ operation: 'amp_audit_history_imported' })).toEqual([]);
    expect((await activate()).state).toBe('activated');
  }, 240_000);

  it('keeps the co-managed export as it was', async () => {
    const { tenant: source } = await audited();
    const read = async () => {
      const shared = await new AmpExportService(db, source).exportWorkspace(), reader = new AmpSqliteReader(shared.path);
      try { return { entries: reader.allRows('audit_entries'), exclusions: reader.allRows('exclusions') }; } finally { reader.close(); await shared.dispose(); }
    };
    const withLog = await read();
    expect(withLog.entries).toEqual([]);
    await db('audit_logs').where({ tenant: source }).delete();
    expect(await read()).toEqual(withLog);
  }, 120_000);
});
