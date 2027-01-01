/**
 * T017 (alga-2026-0003213, S16): reports and exports honor client scope.
 *
 *  - F026: the report engine narrows every client-owned table a definition names (found through the S3 ownership
 *    declaration) to the subject's clients, and refuses a report it cannot narrow, with a typed reason. A subject
 *    nothing narrows runs every report exactly as before.
 *  - F027: the client, contact, time-entry and ticket CSV exports produce only records the subject may read.
 *
 * Fixture: clients A, B, C, each with a contact, a ticket and a project task; time entries on every ticket plus ad hoc
 * entries; one contact with no client. One internal user has a portfolio of {A, B} and a bundle that narrows by
 * `client_portfolio`; a second has no restriction. Real kernel, real bundle service, real DB; only the session seam
 * (withAuth), the DB handle and the coarse RBAC grant are stood in for.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import { TICKET_STATUS_FILTER_ALL } from '@alga-psa/tickets/lib';
import type { ITicketListFilters } from '@alga-psa/types';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any }));

vi.mock('next/cache', async (importOriginal) => ({ ...(await importOriginal<any>()), revalidatePath: vi.fn() }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
  getConnection: vi.fn(async () => ref.knex),
}));
vi.mock('@alga-psa/db/tenant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db/tenant')>()),
  createTenantKnex: vi.fn(async () => ({ knex: ref.knex, tenant: ref.tenant })),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(ref.user, { tenant: ref.tenant }, ...args),
  hasPermission: vi.fn(async () => true),
  getApiKeyUserOverride: () => null,
  getSession: async () => null,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
// The report catalog's gate reads the tenant's product and plan from the *admin* connection, which is the
// configured server database rather than this suite's test database — the one handle these mocks cannot
// point at the fixture. Both are stood in for so what this suite measures is the client-scope rule the
// gate then applies (deferred revenue's refusal still comes from the real assertion), not a product probe
// that cannot see the tenant it is asked about.
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa', surfaceKind: null })),
}));
vi.mock('@alga-psa/licensing', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  resolveTenantTier: vi.fn(async () => 'pro'),
}));
vi.mock('../../../../../packages/user-composition/src/lib/permissions', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  hasPermission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/tenancy/actions', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getHierarchicalLocaleAction: vi.fn(async () => 'en'),
}));
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  publishEvent: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/formatting/avatarUtils', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getContactAvatarUrl: vi.fn().mockResolvedValue(null),
  getContactAvatarUrlsBatch: vi.fn().mockResolvedValue(new Map()),
  getClientLogoUrl: vi.fn().mockResolvedValue(null),
  getUserAvatarUrl: vi.fn().mockResolvedValue(null),
  getClientLogoUrlsBatch: vi.fn().mockResolvedValue(new Map()),
  getEntityImageUrlsBatch: vi.fn().mockResolvedValue(new Map()),
}));

import { clientScopedTenantDb } from '@alga-psa/reporting/lib/reports/clientScope';
import { ghostTicketNarrowing } from '@alga-psa/inventory/lib/ghostUsageScope';
import { buildGhostTicketInputs, queryGhostUsageReport, selectClassifiableCandidates } from '@alga-psa/inventory/lib/ghostUsage';
import { getGhostUsageReport, setGhostUsageDisposition } from '@alga-psa/inventory/actions/ghostUsageActions';
import {
  getBucketUsageReport,
  getContractExpirationReport,
  getContractReportSummary,
  getContractRevenueReport,
  getHourBlockUsageReport,
} from '@alga-psa/billing/actions/contractReportActions';
import { ReportEngine } from '../../../../../packages/reporting/src/lib/reports/core/ReportEngine';
import { ReportClientScopeRefusedError, type ReportDefinition } from '../../../../../packages/reporting/src/lib/reports/core/types';
import { executeReport } from '../../../../../packages/reporting/src/lib/reports/actions/executeReport';
import { getTicketWorkloadReport, getEmailChannelHealthReport } from '../../../../../packages/reporting/src/actions/helpdeskReportActions';
import { getDeferredRevenueReport } from '../../../../../packages/reporting/src/actions/report-actions/getDeferredRevenueReport';
import { getRecentClientInvoices } from '../../../../../packages/reporting/src/actions/report-actions/getRecentClientInvoices';
import { clientListExport } from '@alga-psa/clients/lib/recordsExport/clientListExport';
import { contactApiExport } from '@alga-psa/clients/lib/recordsExport/contactApiExport';
import { contactListExport } from '@alga-psa/clients/lib/recordsExport/contactListExport';
import { timeEntryApiExport } from '@alga-psa/scheduling/lib/recordsExport/timeEntryApiExport';
import { timeSheetApiExport } from '@alga-psa/scheduling/lib/recordsExport/timeSheetApiExport';
import { ticketListExport } from '@alga-psa/tickets/lib/recordsExport/ticketListExport';
import { openExport } from '../../../../test-utils/recordsExportHarness';

const HOOK_TIMEOUT = 900_000;
const isRefusal = (value: unknown): value is { actionError: string; messageKey?: string } =>
  Boolean(value && typeof value === 'object' && (typeof (value as any).actionError === 'string' || typeof (value as any).permissionError === 'string'));

describe('T017: reports and exports honor client scope (real kernel, real DB)', () => {
  let db: Knex;
  let tenant: string;
  const mark = uuidv4().slice(0, 8);
  const clients = { a: uuidv4(), b: uuidv4(), c: uuidv4() };
  const contacts = { a: uuidv4(), b: uuidv4(), c: uuidv4(), orphan: uuidv4() };
  const ids = { admin: '', restricted: '', colleague: '', unrestricted: '', board: '', status: '', priority: '', projectStatus: '', period: uuidv4(), sheetRestricted: uuidv4(), sheetUnrestricted: uuidv4() };
  const tickets = { a: uuidv4(), b: uuidv4(), c: uuidv4() };
  const entry: Record<string, string> = {};
  const nameOf = (key: 'a' | 'b' | 'c') => `Client ${key.toUpperCase()} ${mark}`;

  const asUser = (userId: string) => {
    ref.tenant = tenant;
    ref.user = { user_id: userId, user_type: 'internal', tenant, roles: [{ role_name: 'admin' }], email: `${userId}@example.com` };
  };
  const subject = (userId: string) => ({ user_id: userId, user_type: 'internal', tenant }) as any;

  const insertEntry = async (key: string, userId: string, sheetId: string, workItemType: string, workItemId: string, hour: number) => {
    entry[key] = uuidv4();
    await db('time_entries').insert({
      tenant, entry_id: entry[key], user_id: userId, time_sheet_id: sheetId,
      work_item_type: workItemType, work_item_id: workItemId,
      start_time: new Date(Date.UTC(2026, 0, 6, hour, 0, 0)), end_time: new Date(Date.UTC(2026, 0, 6, hour + 1, 0, 0)),
      work_date: '2026-01-06', work_timezone: 'UTC', billable_duration: 60, notes: `${key}-${mark}`, approval_status: 'DRAFT',
    });
  };

  beforeAll(async () => {
    db = await createTestDbConnection();
    ref.knex = db;
    tenant = await createTenant(db, `Reports exports scope ${mark}`);
    ref.tenant = tenant;
    ids.admin = await createUser(db, tenant, { first_name: 'Ada', last_name: 'Admin' });
    ids.restricted = await createUser(db, tenant, { user_type: 'internal', first_name: 'Nora', last_name: 'Narrowed' });
    ids.colleague = await createUser(db, tenant, { user_type: 'internal', first_name: 'Cole', last_name: 'Colleague' });
    ids.unrestricted = await createUser(db, tenant, { user_type: 'internal', first_name: 'Uma', last_name: 'Unrestricted' });

    for (const key of ['a', 'b', 'c'] as const) {
      await db('clients').insert({ tenant, client_id: clients[key], client_name: nameOf(key), billing_cycle: 'monthly', is_tax_exempt: false });
      await db('contacts').insert({ tenant, contact_name_id: contacts[key], full_name: `Contact ${key.toUpperCase()} ${mark}`, client_id: clients[key], email: `${key}-${mark}@example.com`, is_inactive: false });
    }
    await db('contacts').insert({ tenant, contact_name_id: contacts.orphan, full_name: `Contact ORPHAN ${mark}`, client_id: null, email: `orphan-${mark}@example.com`, is_inactive: false });

    ids.board = uuidv4(); ids.status = uuidv4(); ids.priority = uuidv4(); ids.projectStatus = uuidv4();
    await db('boards').insert({ tenant, board_id: ids.board, board_name: 'Support', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant, priority_id: ids.priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: ids.admin });
    await db('statuses').insert({ tenant, status_id: ids.status, board_id: ids.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: ids.admin });
    await db('statuses').insert({ tenant, status_id: ids.projectStatus, name: 'Active', status_type: 'project', is_closed: false, is_default: true, order_number: 10, created_by: ids.admin });

    for (const [label, key] of [['A', 'a'], ['B', 'b'], ['C', 'c']] as const) {
      await db('tickets').insert({
        tenant, ticket_id: tickets[key], ticket_number: `T-${mark}-${label}`, title: `Ticket ${label} ${mark}`,
        client_id: clients[key], contact_name_id: contacts[key], board_id: ids.board, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin,
      });
      const projectId = uuidv4(); const phaseId = uuidv4(); const wbs = `1${label.charCodeAt(0) - 64}`;
      await db('projects').insert({ tenant, project_id: projectId, project_name: `Project ${label} ${mark}`, client_id: clients[key], status: ids.projectStatus, wbs_code: wbs, project_number: `P-${mark}-${label}`, is_inactive: false });
      await db('project_phases').insert({ tenant, phase_id: phaseId, project_id: projectId, phase_name: `Phase ${label}`, status: 'active', order_number: 1, wbs_code: `${wbs}.1` });
      await db('project_tasks').insert({ tenant, task_id: uuidv4(), phase_id: phaseId, task_name: `Task ${label} ${mark}`, wbs_code: `${wbs}.1.1` });
    }

    await db('time_periods').insert({ tenant, period_id: ids.period, start_date: '2026-01-05', end_date: '2026-01-12' });
    await db('time_sheets').insert({ tenant, id: ids.sheetRestricted, user_id: ids.restricted, period_id: ids.period, approval_status: 'DRAFT' });
    await db('time_sheets').insert({ tenant, id: ids.sheetUnrestricted, user_id: ids.unrestricted, period_id: ids.period, approval_status: 'DRAFT' });
    let hour = 0;
    for (const key of ['a', 'b', 'c'] as const) {
      await insertEntry(`ticket${key.toUpperCase()}`, ids.restricted, ids.sheetRestricted, 'ticket', tickets[key], hour++);
    }
    await insertEntry('adHocOwn', ids.restricted, ids.sheetRestricted, 'ad_hoc', uuidv4(), hour++);
    await insertEntry('adHocColleague', ids.colleague, ids.sheetRestricted, 'ad_hoc', uuidv4(), hour++);

    // The "starter" shape: a portfolio-driven bundle. The user's portfolio is {A, B}; the bundle narrows every read the
    // reports and exports touch by `client_portfolio`.
    const bundle = await createAuthorizationBundle(db, { tenant, name: `portfolio-${mark}`, actorUserId: ids.admin });
    for (const resourceType of ['client', 'contact', 'ticket', 'time_entry']) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType, action: 'read', templateKey: 'client_portfolio', actorUserId: ids.admin,
      });
    }
    await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: ids.restricted, actorUserId: ids.admin });
    await setUserClientPortfolio(db, { tenant, userId: ids.restricted, clientIds: [clients.a, clients.b] });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (!db) return;
    try {
      const { rows } = await db.raw(`SELECT c.table_name FROM information_schema.columns c JOIN information_schema.tables t
        ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name = 'tenant'`);
      let pending: string[] = rows.map((r: any) => r.table_name);
      for (let pass = 0; pass < 12 && pending.length; pass++) {
        const blocked: string[] = [];
        for (const table of pending) {
          try { await db.raw('DELETE FROM ?? WHERE tenant = ?::uuid', [table, tenant]); } catch { blocked.push(table); }
        }
        if (blocked.length === pending.length) break;
        pending = blocked;
      }
    } catch {
      // best-effort cleanup of a disposable tenant
    }
    await db.destroy();
  }, 120_000);

  // ------------------------------------------------------------------ F026: reports

  const metric = (id: string, query: ReportDefinition['metrics'][number]['query']) => ({ id, name: id, type: 'count' as const, query });
  const reportOf = (id: string, metrics: ReportDefinition['metrics']): ReportDefinition => ({
    id, name: id, description: id, category: 'operations', version: '1.0.0', metrics,
    permissions: { roles: ['admin'], resources: [] },
  });
  const countOf = async (definition: ReportDefinition, userId: string | null) => {
    const result = await ReportEngine.execute(definition, {}, userId ? { scopeSubject: subject(userId) } : {}, tenant);
    return Object.fromEntries(Object.entries(result.metrics).map(([key, value]) => [key, Number(value)]));
  };

  const ownedTablesReport = () => reportOf('test.owned', [
    // column ownership
    metric('tickets', { table: 'tickets', aggregation: 'count', filters: [{ field: 'ticket_number', operator: 'like', value: `T-${mark}-%` }] }),
    metric('clients', { table: 'clients', aggregation: 'count', filters: [{ field: 'client_name', operator: 'like', value: `%${mark}` }] }),
    // parent-chain ownership (project_tasks -> project_phases -> projects)
    metric('tasks', { table: 'project_tasks', aggregation: 'count', filters: [{ field: 'task_name', operator: 'like', value: `%${mark}` }] }),
    // resolver ownership (time_entries -> work item -> client); ad hoc entries are visible to their own user only
    metric('timeEntries', { table: 'time_entries', aggregation: 'count', filters: [{ field: 'notes', operator: 'like', value: `%-${mark}` }] }),
    // a join: every inner-joined client-owned table is narrowed, so the join cannot bring C back in
    metric('ticketsWithClient', {
      table: 'tickets', aggregation: 'count',
      joins: [{ type: 'inner', table: 'clients', on: [{ left: 'tickets.client_id', right: 'clients.client_id' }, { left: 'tickets.tenant', right: 'clients.tenant' }] }],
      filters: [{ field: 'tickets.ticket_number', operator: 'like', value: `T-${mark}-%` }],
    }),
  ]);

  it('narrows every client-owned table of an engine report for a restricted user (column, chain, resolver, join)', async () => {
    const restricted = await countOf(ownedTablesReport(), ids.restricted);
    expect(restricted).toEqual({
      tickets: 2, clients: 2, tasks: 2, ticketsWithClient: 2,
      // tickets A and B (own entries) + the restricted user's own ad hoc entry; the colleague's ad hoc entry and C are out
      timeEntries: 3,
    });
  }, HOOK_TIMEOUT);

  it('leaves an unrestricted user, and a system caller, with every row', async () => {
    const everything = { tickets: 3, clients: 3, tasks: 3, ticketsWithClient: 3, timeEntries: 5 };
    expect(await countOf(ownedTablesReport(), ids.unrestricted)).toEqual(everything);
    expect(await countOf(ownedTablesReport(), null)).toEqual(everything);
  }, HOOK_TIMEOUT);

  it('refuses a report it cannot narrow for the restricted user, naming the reason, and still runs it for others', async () => {
    const undeclared = reportOf('test.undeclared', [metric('lines', { table: 'contract_lines', aggregation: 'count' })]);
    const raw = reportOf('test.raw', [metric('raw', { table: 'raw_sql', fields: ['SELECT 1 AS one'] })]);

    const refusalOf = async (definition: ReportDefinition) => {
      try {
        await ReportEngine.execute(definition, {}, { scopeSubject: subject(ids.restricted) }, tenant);
      } catch (error) {
        return error;
      }
      return null;
    };
    const undeclaredRefusal = await refusalOf(undeclared);
    expect(undeclaredRefusal).toBeInstanceOf(ReportClientScopeRefusedError);
    expect((undeclaredRefusal as ReportClientScopeRefusedError).refusal).toMatchObject({ code: 'undeclared_table', table: 'contract_lines', reportId: 'test.undeclared', metricId: 'lines' });
    expect(((await refusalOf(raw)) as ReportClientScopeRefusedError).refusal).toMatchObject({ code: 'raw_sql', metricId: 'raw' });

    // Not run at all: one refused metric refuses the report; there is no partial, un-narrowed answer.
    const mixed = reportOf('test.mixed', [...ownedTablesReport().metrics, ...undeclared.metrics]);
    expect(await refusalOf(mixed)).toBeInstanceOf(ReportClientScopeRefusedError);

    // The same reports run for the unrestricted user.
    expect(await countOf(undeclared, ids.unrestricted)).toHaveProperty('lines');
    expect(await countOf(raw, ids.unrestricted)).toHaveProperty('raw');
  }, HOOK_TIMEOUT);

  it('shows the refusal through the reporting error path for a registered report, and runs it for the unrestricted user', async () => {
    asUser(ids.restricted);
    const refused = await executeReport({ reportId: 'contracts.revenue' });
    expect(isRefusal(refused)).toBe(true);
    expect((refused as any).messageKey).toMatch(/^msp\/reports:errors\.report\.clientScopeRefused\./);
    expect((refused as any).actionError).toMatch(/cannot be limited to your clients/);

    asUser(ids.unrestricted);
    const ran = await executeReport({ reportId: 'contracts.revenue' });
    expect(isRefusal(ran)).toBe(false);
    expect((ran as any).reportId).toBe('contracts.revenue');
  }, HOOK_TIMEOUT);

  it('narrows the hand-written ticket workload report and refuses reports it cannot narrow', async () => {
    asUser(ids.restricted);
    const restricted: any = await getTicketWorkloadReport(90);
    expect(isRefusal(restricted)).toBe(false);
    expect(restricted.summary.open).toBe(2);
    expect(isRefusal(await getEmailChannelHealthReport(90))).toBe(true);
    expect(isRefusal(await getDeferredRevenueReport({ month: '2026-01' }))).toBe(true);

    asUser(ids.unrestricted);
    expect(((await getTicketWorkloadReport(90)) as any).summary.open).toBe(3);
    expect(isRefusal(await getEmailChannelHealthReport(90))).toBe(false);
    expect(isRefusal(await getDeferredRevenueReport({ month: '2026-01' }))).toBe(false);
  }, HOOK_TIMEOUT);

  it('refuses a per-client report for a client outside the scope', async () => {
    asUser(ids.restricted);
    expect(isRefusal(await getRecentClientInvoices({ clientId: clients.c }))).toBe(true);
    expect(isRefusal(await getRecentClientInvoices({ clientId: clients.a }))).toBe(false);

    asUser(ids.unrestricted);
    expect(isRefusal(await getRecentClientInvoices({ clientId: clients.c }))).toBe(false);
  }, HOOK_TIMEOUT);

  describe('Contract Reports and Ghost Usage', () => {
    const clientKeys = ['a', 'b', 'c'] as const;
    const closedFilter = { closedFrom: '2031-01-01', closedTo: '2031-01-31', timeZone: 'UTC' };
    const amounts = { a: 1100, b: 2200, c: 9900 };
    let emptyUser: string;

    beforeAll(async () => {
      emptyUser = await createUser(db, tenant, { user_type: 'internal', first_name: 'Empty', last_name: 'Portfolio' });
      const bundle = await createAuthorizationBundle(db, { tenant, name: 'Empty portfolio', actorUserId: ids.admin });
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType: 'client', action: 'read', templateKey: 'client_portfolio', actorUserId: ids.admin,
      });
      await publishBundleRevision(db as any, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: emptyUser, actorUserId: ids.admin });

      const [{ id: serviceTypeId }] = await db('service_types').insert({ tenant, name: 'Report materials' }).returning('id');
      const [{ service_id: serviceId }] = await db('service_catalog').insert({
        tenant, service_name: 'Report material', billing_method: 'fixed', custom_service_type_id: serviceTypeId,
      }).returning('service_id');

      const now = new Date();
      const today = now.toISOString().slice(0, 10);
      const yearStart = `${now.getUTCFullYear()}-01-01`;
      const assignments = { a: uuidv4(), b: uuidv4(), c: uuidv4() };
      for (const [index, key] of clientKeys.entries()) {
        const clientId = clients[key];
        const contractId = uuidv4();
        const invoiceId = uuidv4();
        await db('contracts').insert({
          tenant, contract_id: contractId, contract_name: `Agreement ${key}`, owner_client_id: clientId,
          is_template: false, status: 'active', currency_code: 'USD',
        });
        await db('client_contracts').insert({
          tenant, client_contract_id: assignments[key], client_id: clientId, contract_id: contractId,
          is_active: true, start_date: '2020-01-01', end_date: '2099-01-01', decision_due_date: today,
        });
        const [{ contract_line_id: lineId }] = await db('contract_lines').insert({
          tenant, contract_id: contractId, contract_line_name: `Fixed ${key}`, contract_line_type: 'Fixed',
          is_template: false, custom_rate: amounts[key],
        }).returning('contract_line_id');
        if (key !== 'a') {
          await db('contract_lines').insert({
            tenant, contract_id: contractId, contract_line_name: `Usage ${key}`, contract_line_type: 'Usage',
            is_template: false,
          });
        }
        const [{ bucket_id: bucketId }] = await db('contract_line_buckets').insert({
          tenant, contract_line_id: lineId, total_minutes: 600,
        }).returning('bucket_id');
        await db('bucket_usage').insert({
          tenant, contract_line_id: lineId, bucket_id: bucketId, client_id: clientId,
          period_start: today, period_end: today, minutes_used: 60 * (index + 1), overage_minutes: 0,
        });
        const [{ issuance_id: issuanceId }] = await db('contract_line_block_issuances').insert({
          tenant, client_id: clientId, contract_line_id: lineId, client_contract_id: assignments[key],
          trigger_kind: 'contract_start', due_date: yearStart, status: 'invoiced',
        }).returning('issuance_id');
        await db('hour_blocks').insert({
          tenant, client_id: clientId, service_id: serviceId, contract_line_id: lineId, client_contract_id: assignments[key],
          issuance_id: issuanceId, source_type: 'contract', status: 'active', purchased_at: yearStart,
          total_minutes: 600, remaining_minutes: 600 - 60 * (index + 1), hourly_rate: amounts[key],
        });
        await db('invoices').insert({
          tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: `scope-${mark}-${key}`,
          invoice_date: yearStart, due_date: today, status: 'sent', total_amount: amounts[key],
        });
        await db('invoice_charges').insert({
          tenant, invoice_id: invoiceId, client_contract_id: assignments[key], description: `Charge ${key}`,
          quantity: 1, unit_price: amounts[key], total_price: amounts[key], net_amount: amounts[key],
        });
        // This reference has no foreign key tying the billed client's invoice to the assignment's client.
        if (key === 'a') {
          await db('invoice_charges').insert({
            tenant, invoice_id: invoiceId, client_contract_id: assignments.c, description: 'Legacy mismatched assignment',
            quantity: 1, unit_price: 700, total_price: 700, net_amount: 700,
          });
        }

        for (const [offset, kind] of ['candidate', 'consumed', 'confirmed'].entries()) {
          const [ticket] = await db('tickets').insert({
            tenant, client_id: clientId, title: `Ghost ${kind} ${key}`, board_id: ids.board,
            status_id: ids.status, ticket_number: `ghost-${mark}-${kind}-${key}`, entered_by: ids.admin,
            is_closed: true, closed_at: `2031-01-${10 + index * 3 + offset}T12:00:00Z`,
          }).returning('ticket_id');
          if (kind === 'consumed') {
            await db('ticket_materials').insert({ tenant, ticket_id: ticket.ticket_id, client_id: clientId, service_id: serviceId, rate: 0 });
          }
          if (kind === 'confirmed') {
            await db('ghost_usage_reviews').insert({
              tenant, ticket_id: ticket.ticket_id, disposition: 'confirmed', ai_classification: 'hardware_missing',
            });
          }
        }
      }
    }, HOOK_TIMEOUT);

    it('narrows a contract assignment query before SQL pagination and intersects explicit client filters', async () => {
      const scoped = await clientScopedTenantDb(db, tenant, subject(ids.restricted), { reportId: 'contract-reports' });
      const assignments = scoped.table('client_contracts as cc').select('cc.client_id')
        .join('contracts as c', function () {
          this.on('c.tenant', 'cc.tenant').andOn('c.contract_id', 'cc.contract_id');
        })
        .orderBy('c.contract_name', 'desc');
      expect(await assignments.clone().limit(1)).toEqual([{ client_id: clients.b }]);
      expect(await assignments.clone().offset(1).limit(1)).toEqual([{ client_id: clients.a }]);
      expect(await assignments.clone().where('cc.client_id', clients.c)).toEqual([]);
    }, HOOK_TIMEOUT);

    it('uses ghostTicketNarrowing before limiting candidates, even when the newest ticket is out of scope', async () => {
      const narrow = await ghostTicketNarrowing(db, tenant, subject(ids.restricted));
      const limited = await queryGhostUsageReport(db, tenant, closedFilter, 1, narrow);
      expect(limited.candidates.map((row) => row.title)).toEqual(['Ghost candidate b']);
      expect(limited.funnel).toEqual({ closed_in_scope: 6, hardware_scoped: 6, with_consumption: 2, candidates: 4 });
    }, HOOK_TIMEOUT);

    it.each([
      ['restricted', ['a', 'b'], 3300, 3300],
      ['unrestricted', ['a', 'b', 'c'], 13200, 13900],
      ['empty', [], 0, 0],
    ] as const)('returns the %s user’s contract rows and aggregates', async (viewer, keys, mrr, billed) => {
      asUser(viewer === 'empty' ? emptyUser : ids[viewer]);
      const revenue = await getContractRevenueReport();
      expect(revenue).toEqual(expect.any(Array));
      if (!Array.isArray(revenue)) throw new Error(JSON.stringify(revenue));
      expect(revenue.map((row) => [row.contract_name, row.monthly_recurring, row.total_billed_ytd]).sort()).toEqual(keys.map(
        (key) => [`Agreement ${key}`, amounts[key], amounts[key] + (key === 'c' ? 700 : 0)],
      ));

      const summary = await getContractReportSummary();
      expect(summary).toEqual({
        fixedMrrByCurrency: keys.length ? [{ currencyCode: 'USD', totalCents: mrr }] : [],
        ytdRevenueByCurrency: keys.length ? [{ currencyCode: 'USD', totalCents: billed }] : [],
        activeContractCount: keys.length,
        atRiskDecisionCount: keys.length,
        variableUsageContractCount: keys.filter((key) => key !== 'a').length,
      });

      const expirations = await getContractExpirationReport();
      const buckets = await getBucketUsageReport();
      const blocks = await getHourBlockUsageReport();
      if (!Array.isArray(expirations) || !Array.isArray(buckets) || !Array.isArray(blocks)) {
        throw new Error('Expected contract expiration, bucket usage and hour-block rows');
      }
      expect(expirations.map((row) => row.contract_name).sort()).toEqual(keys.map((key) => `Agreement ${key}`));
      expect(buckets.map((row) => [row.contract_name, row.used_hours]).sort()).toEqual(keys.map(
        (key) => [`Agreement ${key}`, clientKeys.indexOf(key) + 1],
      ));
      expect(blocks.map((row) => [row.client_name, row.used_hours]).sort()).toEqual(keys.map(
        (key) => [nameOf(key), clientKeys.indexOf(key) + 1],
      ));
    }, HOOK_TIMEOUT);

    it('excludes conflicting contract ownership from all restricted report values', async () => {
      const trx = await db.transaction();
      ref.knex = trx;
      try {
        // Simulate an imported assignment whose client disagrees with the contract owner.
        await trx('contracts').where({ tenant, contract_name: 'Agreement b' }).update({ owner_client_id: clients.c });
        asUser(ids.restricted);
        expect(await getContractRevenueReport()).toEqual([expect.objectContaining({ contract_name: 'Agreement a' })]);
        expect(await getContractExpirationReport()).toEqual([expect.objectContaining({ contract_name: 'Agreement a' })]);
        expect(await getBucketUsageReport()).toEqual([expect.objectContaining({ contract_name: 'Agreement a' })]);
        expect(await getHourBlockUsageReport()).toEqual([expect.objectContaining({ contract_name: 'Agreement a' })]);
        expect(await getContractReportSummary()).toEqual({
          fixedMrrByCurrency: [{ currencyCode: 'USD', totalCents: amounts.a }],
          ytdRevenueByCurrency: [{ currencyCode: 'USD', totalCents: amounts.a }],
          activeContractCount: 1,
          atRiskDecisionCount: 1,
          variableUsageContractCount: 0,
        });
      } finally {
        ref.knex = db;
        await trx.rollback();
      }
    }, HOOK_TIMEOUT);

    it('excludes out-of-scope candidates from AI counts and ticket text assembly', async () => {
      const narrow = await ghostTicketNarrowing(db, tenant, subject(ids.restricted));
      const all = await selectClassifiableCandidates(db, tenant, closedFilter, 10);
      const scoped = await selectClassifiableCandidates(db, tenant, closedFilter, 10, narrow);
      expect(scoped).toEqual(all.slice(1));
      expect(scoped).toHaveLength(2);
      expect(await selectClassifiableCandidates(db, tenant, closedFilter, 1, narrow)).toEqual(scoped.slice(0, 1));
      const inputs = await buildGhostTicketInputs(db, tenant, all, narrow);
      expect(inputs.map((input) => input.ticket_id)).toEqual(scoped);
      expect(inputs.map((input) => input.text.split('\n')[0])).toEqual(['Title: Ghost candidate b', 'Title: Ghost candidate a']);
    }, HOOK_TIMEOUT);

    it('returns an empty Ghost Usage funnel when the filter matches only another client', async () => {
      asUser(ids.restricted);
      const report = await getGhostUsageReport({ ...closedFilter, closedFrom: '2031-01-16' });
      expect(report).toMatchObject({
        candidates: [], worklist: [],
        funnel: { closed_in_scope: 0, hardware_scoped: 0, with_consumption: 0, candidates: 0 },
      });
    }, HOOK_TIMEOUT);

    it('requires client scope to change a review disposition through Ghost Usage', async () => {
      const [{ review_id: reviewId }] = await db('ghost_usage_reviews as gr')
        .join('tickets as t', function () {
          this.on('gr.tenant', 't.tenant').andOn('gr.ticket_id', 't.ticket_id');
        })
        .where({ 't.tenant': tenant, 't.client_id': clients.c })
        .select('gr.review_id');
      const trx = await db.transaction();
      ref.knex = trx;
      try {
        asUser(ids.restricted);
        expect(await setGhostUsageDisposition({ review_id: reviewId, disposition: 'dismissed' })).toMatchObject({
          messageKey: 'features/inventory:errors.ghostUsage.reviewNotFound',
        });
        expect(await trx('ghost_usage_reviews').where({ tenant, review_id: reviewId }).first('disposition'))
          .toEqual({ disposition: 'confirmed' });
        asUser(ids.unrestricted);
        expect(await setGhostUsageDisposition({ review_id: reviewId, disposition: 'dismissed' })).toBeUndefined();
        expect(await trx('ghost_usage_reviews').where({ tenant, review_id: reviewId }).first('disposition'))
          .toEqual({ disposition: 'dismissed' });
      } finally {
        ref.knex = db;
        await trx.rollback();
      }
    }, HOOK_TIMEOUT);

    it.each([
      ['restricted', ['b', 'a']],
      ['unrestricted', ['c', 'b', 'a']],
      ['empty', []],
    ] as const)('returns the %s user’s Ghost Usage titles, worklist and funnel', async (viewer, keys) => {
      asUser(viewer === 'empty' ? emptyUser : ids[viewer]);
      const report = await getGhostUsageReport(closedFilter);
      if (!('funnel' in report)) throw new Error(JSON.stringify(report));
      expect(report.candidates.map((row) => row.title)).toEqual(keys.map((key) => `Ghost candidate ${key}`));
      expect(report.worklist.map((row) => row.title).sort()).toEqual(keys.map((key) => `Ghost confirmed ${key}`).sort());
      expect(report.funnel).toEqual({
        closed_in_scope: keys.length * 3, hardware_scoped: keys.length * 3,
        with_consumption: keys.length, candidates: keys.length * 2,
      });
    }, HOOK_TIMEOUT);
  });

  // ------------------------------------------------------------------ F027: exports

  describe('F027 exports', () => {
    it('client export: no C rows, even when the caller names C', async () => {
      const names = async (userId: string, params: Record<string, unknown>) =>
        (await openExport(db, clientListExport, subject(userId), params)).rows.map((row) => row.client_name as string)
          .filter((name) => (['a', 'b', 'c'] as const).some((key) => name === nameOf(key))).sort();
      const all = (['a', 'b', 'c'] as const).map(nameOf).sort();
      for (const params of [{ mode: 'matching', filters: {} }, { mode: 'selected', clientIds: [clients.a, clients.b, clients.c] }]) {
        expect(await names(ids.restricted, params)).toEqual(all.filter((name) => name !== nameOf('c')));
        expect(await names(ids.unrestricted, params)).toEqual(all);
      }
    }, HOOK_TIMEOUT);

    it('contact list export: no C contacts and no contact without a client', async () => {
      const names = async (userId: string) =>
        (await openExport(db, contactListExport, subject(userId), { filters: { status: 'all' } })).rows
          .map((row) => row.full_name as string).filter((name) => name.endsWith(mark)).sort();
      expect(await names(ids.restricted)).toEqual([`Contact A ${mark}`, `Contact B ${mark}`]);
      expect(await names(ids.unrestricted)).toEqual([`Contact A ${mark}`, `Contact B ${mark}`, `Contact C ${mark}`, `Contact ORPHAN ${mark}`]);
    }, HOOK_TIMEOUT);

    it('contact export: no C contacts and no contact without a client', async () => {
      const names = async (userId: string) =>
        (await openExport(db, contactApiExport, subject(userId), {})).rows
          .map((row) => row['Full Name'] as string).filter((name) => name.endsWith(mark)).sort();

      expect(await names(ids.restricted)).toEqual([`Contact A ${mark}`, `Contact B ${mark}`]);
      expect(await names(ids.unrestricted)).toEqual([`Contact A ${mark}`, `Contact B ${mark}`, `Contact C ${mark}`, `Contact ORPHAN ${mark}`]);
    }, HOOK_TIMEOUT);

    it('time-entry export: nothing on C, and ad hoc entries only for their own user', async () => {
      const keys = async (userId: string) => {
        const { records } = await openExport(db, timeEntryApiExport, subject(userId), {}, { format: 'json' });
        const byId = new Map(Object.entries(entry).map(([key, id]) => [id, key]));
        return records.map((row) => byId.get(row.entry_id)).filter(Boolean).sort();
      };

      expect(await keys(ids.restricted)).toEqual(['adHocOwn', 'ticketA', 'ticketB']);
      expect(await keys(ids.unrestricted)).toEqual(['adHocColleague', 'adHocOwn', 'ticketA', 'ticketB', 'ticketC']);
    }, HOOK_TIMEOUT);

    it('time sheet export: lists and counts the same entries as the time-entry export', async () => {
      const sheet = async (userId: string) => {
        const { records } = await openExport(db, timeSheetApiExport, subject(userId), { include_time_entries: true }, { format: 'json' });
        const row = records.find((record) => record.id === ids.sheetRestricted)!;
        return [Number(row.entry_count), row.time_entries.map((item: { entry_id: string }) => item.entry_id).sort()];
      };
      const own = [entry.ticketA, entry.ticketB, entry.adHocOwn];
      expect(await sheet(ids.restricted)).toEqual([3, [...own].sort()]);
      expect(await sheet(ids.unrestricted)).toEqual([5, [...own, entry.ticketC, entry.adHocColleague].sort()]);
    }, HOOK_TIMEOUT);

    it('ticket export: no C tickets for the restricted user, all of them for the unrestricted one', async () => {
      const filters: ITicketListFilters = { boardFilterState: 'all', statusId: TICKET_STATUS_FILTER_ALL, showOpenOnly: false, bundleView: 'individual' } as any;
      const numbers = async (userId: string, params: Record<string, unknown>) =>
        (await openExport(db, ticketListExport, subject(userId), params)).rows.map((row) => row['Ticket Number'] as string)
          .filter((number) => number.startsWith(`T-${mark}`)).sort();
      const all = ['A', 'B', 'C'].map((label) => `T-${mark}-${label}`);
      for (const params of [{ mode: 'matching', filters }, { mode: 'selected', ticketIds: Object.values(tickets) }]) {
        expect(await numbers(ids.restricted, params)).toEqual(all.slice(0, 2));
        expect(await numbers(ids.unrestricted, params)).toEqual(expect.arrayContaining(all));
      }
    }, HOOK_TIMEOUT);
  });
});
