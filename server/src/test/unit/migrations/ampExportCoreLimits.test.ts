import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantDb } from '@alga-psa/db';
import { itilSqliteKnex } from '../../../../../shared/test-utils/itilSqliteKnex';

// Exercise real query paging around a small budget, without allocating half a
// million records. The production constant is independently checked in T019.
vi.mock('@alga-psa/jobs/lib/migrations/types', async importOriginal => ({
  ...await importOriginal<object>(), WORKSPACE_EXPORT_ROWS_PER_ENTITY: 1001,
}));
vi.mock('@alga-psa/jobs/lib/migrations/workspaceExport', async importOriginal => ({
  ...await importOriginal<object>(), exportWorkspaceRecords: vi.fn(),
}));
import { AmpExportService } from '@alga-psa/jobs/lib/migrations/AmpExportService';
import { CORE_DETAIL_MAPPING } from '@alga-psa/jobs/lib/migrations/apply/workspaceMapping';
import { exportWorkspaceRecords, WorkspaceExportCancelledError, WorkspaceExportLimitError } from '@alga-psa/jobs/lib/migrations/workspaceExport';

const sources = [
  ['exportOrganizations', 'organizations', 'clients', 'client_id', 'client_name url properties created_at updated_at default_currency_code is_tax_exempt is_inactive region_code billing_cycle payment_terms billing_email invoice_delivery_method preferred_payment_method billing_type credit_limit tax_id_number tax_exemption_certificate billing_contact_id invoice_template_id'],
  ['exportLocations', 'locations', 'client_locations', 'location_id', 'client_id location_name region_code default_billing_profile_id email is_active is_default is_billing_address address_line1 address_line2 city state_province postal_code country_code phone created_at updated_at'],
  ['exportContacts', 'contacts', 'contacts', 'contact_name_id', 'full_name email role client_id is_inactive created_at updated_at'],
  ['exportTickets', 'tickets', 'tickets', 'ticket_id', 'ticket_number board_id status_id priority_id category_id assigned_to attributes title client_id contact_name_id location_id billing_profile_id entered_at updated_at closed_at'],
  ['exportTicketComments', 'ticket_comments', 'comments', 'comment_id', 'ticket_id note is_internal contact_id thread_id user_id parent_comment_id actor_reference_id actor_display_name actor_organization_name publish_state scheduled_publish_at published_at created_at updated_at deleted_at'],
  ['exportAssets', 'assets', 'assets', 'asset_id', 'asset_tag warranty_end_date notes_document_id name asset_type serial_number client_id location_id billing_profile_id vendor_id service_id stock_unit_id status contact_name_id manufacturer model purchase_date attributes created_at updated_at'],
] as const;
let fixture: ReturnType<typeof itilSqliteKnex>;
let service: AmpExportService;
let queries: Array<{ sql: string; bindings: unknown[] }>;
beforeEach(() => {
  vi.clearAllMocks();
  fixture = itilSqliteKnex();
  service = new AmpExportService(fixture.db, 'tenant-a');
  for (const [, entity, table, key, columns] of sources) {
    fixture.sqlite.exec(`CREATE TABLE ${table} (tenant text, ${key} text, ${[...new Set([...columns.split(' '), ...Object.values(CORE_DETAIL_MAPPING[entity].columns)])].map(column => `${column} text`).join(', ')})`);
  }
  fixture.sqlite.exec('CREATE TABLE comment_threads (tenant text, thread_id text, conversation_id text)');
  fixture.sqlite.exec('CREATE TABLE statuses (tenant text, status_id text, name text); CREATE TABLE priorities (tenant text, priority_id text, priority_name text); CREATE TABLE categories (tenant text, category_id text, category_name text)');
  queries = [];
  fixture.db.on('query', query => { if (query.sql.startsWith('select')) queries.push(query); });
});
afterEach(async () => { vi.restoreAllMocks(); await fixture.close(); });

function seed(table: string, key: string, count: number, tenant = 'tenant-a') {
  const comment = table === 'comments';
  const insert = fixture.sqlite.prepare(`INSERT INTO ${table} (tenant, ${key}${comment ? ', note' : ''}) VALUES (?, ?${comment ? ", 'body'" : ''})`);
  for (let i = 0; i < count; i++) insert.run(tenant, String(i).padStart(5, '0'));
}

describe.each(sources)('%s bounded core extraction', (method, entity, table, key) => {
  it('reads every row at the limit once, keeping tenant predicates on subsequent pages', async () => {
    seed(table, key, 1001);
    seed(table, key, 1002, 'tenant-b');
    const onProgress = vi.fn();
    const records = await (service as any)[method](tenantDb(fixture.db, 'tenant-a'), 'alga:test', { onProgress });
    expect(records).toHaveLength(1001);
    expect(new Set(records.map((row: any) => row.package_record_id)).size).toBe(1001);
    expect(records[1000].source_record_id).toBe('01000');
    expect(onProgress.mock.calls.map(([update]) => update.rows)).toEqual([0, 1000, 1001]);
    expect(onProgress).toHaveBeenLastCalledWith({ entity, rows: 1001 });
    expect(queries).toHaveLength(2);
    expect(queries[0].bindings).toContain(1000);
    expect(queries[1].bindings).toContain(2);
    expect(queries[1].sql).toMatch(/ > \$\d+/);
    for (const query of queries) {
      expect(query.sql).toContain('limit');
      expect(query.bindings).toContain('tenant-a');
    }
  });

  it('fails with the entity and writer budget when the overflow probe finds another row', async () => {
    seed(table, key, 1002);
    const error = await (service as any)[method](tenantDb(fixture.db, 'tenant-a'), 'alga:test').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkspaceExportLimitError);
    expect(error).toMatchObject({ limit: 'rowsPerEntity', entity, value: 1001 });
    expect(queries).toHaveLength(2);
    expect(queries[1].bindings).toContain(2);
  });
});

it('stops before the first core query when the snapshot is already cancelled', async () => {
  const write = vi.fn();
  // This test exercises callback wiring, not PostgreSQL isolation semantics.
  const transaction = vi.spyOn(fixture.db, 'transaction').mockImplementation(async (callback: any) => callback(fixture.db) as any);
  await expect(service.withTenantOwnerSnapshot({ includeFiles: false, signals: {
    assertNotCancelled: () => { throw new WorkspaceExportCancelledError(); },
  } }, write)).rejects.toBeInstanceOf(WorkspaceExportCancelledError);
  expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read' });
  expect(queries).toHaveLength(0);
  expect(exportWorkspaceRecords).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('cancels between core pages without querying later entities or invoking writers', async () => {
  seed('clients', 'client_id', 1001);
  let cancelled = false;
  const write = vi.fn();
  vi.spyOn(fixture.db, 'transaction').mockImplementation(async (callback: any) => callback(fixture.db) as any);
  await expect(service.withTenantOwnerSnapshot({ includeFiles: false, signals: {
    onProgress: update => { if (update.entity === 'organizations' && update.rows === 1000) cancelled = true; },
    assertNotCancelled: () => { if (cancelled) throw new WorkspaceExportCancelledError(); },
  } }, write)).rejects.toBeInstanceOf(WorkspaceExportCancelledError);
  expect(queries).toHaveLength(1);
  expect(exportWorkspaceRecords).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

it('checks cancellation after the database returns and before reporting mapped rows', async () => {
  seed('clients', 'client_id', 1);
  let cancelled = false;
  fixture.db.on('query', () => { cancelled = true; });
  const onProgress = vi.fn();
  await expect((service as any).exportOrganizations(tenantDb(fixture.db, 'tenant-a'), 'alga:test', {
    onProgress,
    assertNotCancelled: () => { if (cancelled) throw new WorkspaceExportCancelledError(); },
  })).rejects.toBeInstanceOf(WorkspaceExportCancelledError);
  expect(onProgress).toHaveBeenCalledExactlyOnceWith({ entity: 'organizations', rows: 0 });
});

it.each([false, true])('reports cumulative core progress across entity boundaries (includeBilling=%s)', async includeBilling => {
  seed('clients', 'client_id', 1);
  seed('contacts', 'contact_name_id', 2);
  const onProgress = vi.fn();
  await (service as any).exportSnapshot(tenantDb(fixture.db, 'tenant-a'), 'alga:test', { onProgress }, includeBilling);
  expect(onProgress).toHaveBeenCalledWith({ entity: 'contacts', rows: 1 });
  expect(onProgress).toHaveBeenLastCalledWith({ entity: 'assets', rows: 3 });
  expect(queries).toHaveLength(6);
});
