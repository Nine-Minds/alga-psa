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
import { insertTestAssets } from '../../../../../shared/test-utils/assetFixtures';
import { getWarrantyAgingReport } from '../../../../../packages/reporting/src/actions/assetReportActions';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
import { createBillingProfile } from '../../../../test-utils/billingProfileTestHelpers';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import { setUserClientPortfolio } from '@alga-psa/authorization/portfolios/service';
import { TICKET_STATUS_FILTER_ALL } from '@alga-psa/tickets/lib';
import type { ITicketListFilters } from '@alga-psa/types';

const ref = vi.hoisted(() => ({ knex: null as Knex | null, tenant: '', user: null as any, deny: new Set<string>(), ticketReadDeniedFor: '' }));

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
  hasPermission: vi.fn(async (user: { user_id: string }, resource: string) =>
    !ref.deny.has(resource) && !(resource === 'ticket' && ref.ticketReadDeniedFor === user?.user_id),
  ),
  getApiKeyUserOverride: () => null,
  getSession: async () => null,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async (_user: unknown, resource: string) => !ref.deny.has(resource)) }));
vi.mock('@alga-psa/authorization/rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/authorization/rbac')>()),
  hasPermission: vi.fn(async (_user: unknown, resource: string) => !ref.deny.has(resource)),
}));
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
  hasPermission: vi.fn(async (_user: unknown, resource: string) => !ref.deny.has(resource)),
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
import { getTicketWorkloadReport, getTicketAgingReport, getTeamPerformanceReport, getEmailChannelHealthReport, getTimeUtilizationReport, getEmployeeUtilizationReport } from '../../../../../packages/reporting/src/actions/helpdeskReportActions';
import { getProjectHoursReport } from '../../../../../packages/reporting/src/actions/projectReportActions';
import { clientScopedTenantDb, resolveReportClientScope } from '../../../../../packages/reporting/src/lib/reports/clientScope';
import { searchClientsForPicker } from '../../../../../packages/clients/src/actions/clientPickerActions';
import { getDeferredRevenueReport } from '../../../../../packages/reporting/src/actions/report-actions/getDeferredRevenueReport';
import { getRecentClientInvoices } from '../../../../../packages/reporting/src/actions/report-actions/getRecentClientInvoices';
import { getRemainingBucketUnits } from '../../../../../packages/reporting/src/actions/report-actions/getRemainingBucketUnits';
import { exportClientsToCSV } from '../../../../../packages/clients/src/actions/clientActions';
import { exportTicketsToCSV } from '../../../../../packages/tickets/src/actions/ticketExportActions';
import { ContactService } from '../../../lib/api/services/ContactService';
import { TimeEntryService } from '../../../lib/api/services/TimeEntryService';

import { getSurveyResponsesPage } from '../../../../../packages/surveys/src/actions/survey-actions/surveyAnalyticsActions';
import { getSurveyDashboardData } from '../../../../../packages/surveys/src/actions/survey-actions/surveyDashboardActions';
import { getSurveyFilterOptions } from '../../../../../packages/surveys/src/actions/survey-actions/surveyResponseFilterActions';
import { checkScheduledReportAccess } from '../../../../../packages/reporting/src/lib/schedulable/reportAccess';
import { findReport } from '../../../../../packages/reporting/src/catalog/reportCatalog';
import { findSchedulableReport } from '../../../../../packages/reporting/src/lib/schedulable/catalog';
import { qualifyRecipients } from '../../../../../packages/reporting/src/lib/schedulable/recipients';
import { buildGhostUsageCsv } from '../../../../../packages/inventory/src/lib/GhostUsageReportCsv';
import {
  getAverageTimesMetrics,
  getBreachRateByClient,
  getBreachRateByPriority,
  getBreachRateByTechnician,
  getRecentBreaches,
  getSlaComplianceRate,
  getSlaOverview,
  getSlaTrend,
  getTicketsAtRisk,
} from '../../../../../packages/sla/src/actions/slaReportingActions';
import { getSlaBreachedTickets } from '../../../../../packages/sla/src/actions/slaBreachReportActions';
import { getProfitabilitySummary, getTicketProfitability } from '../../../../../packages/billing/src/actions/profitabilityReportActions';
import { getChargesForBillingProfile, getSpendByBillingProfile } from '../../../../../packages/billing/src/actions/billingProfileReportActions';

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
  const projectTasks: Record<string, string> = {};
  const resourceReaders: Record<string, string> = {};
  const nameOf = (key: 'a' | 'b' | 'c') => `Client ${key.toUpperCase()} ${mark}`;

  const asUser = (userId: string) => {
    ref.tenant = tenant;
    ref.deny.clear();
    ref.ticketReadDeniedFor = '';
    ref.user = { user_id: userId, user_type: 'internal', tenant, roles: [{ role_name: 'admin' }], email: `${userId}@example.com` };
  };
  const subject = (userId: string) => ({ user_id: userId, user_type: 'internal', tenant }) as any;
  const serviceContext = (userId: string) => ({ tenant, userId, user: subject(userId) }) as any;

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
    for (const clientId of [clients.a, clients.b]) {
      await createBillingProfile({ db, tenantId: tenant }, clientId, 'Secondary');
    }

    ids.board = uuidv4(); ids.status = uuidv4(); ids.priority = uuidv4(); ids.projectStatus = uuidv4();
    await db('boards').insert({ tenant, board_id: ids.board, board_name: 'Support', is_default: true, is_inactive: false });
    await db('priorities').insert({ tenant, priority_id: ids.priority, priority_name: 'High', item_type: 'ticket', color: '#EF4444', order_number: 10, created_by: ids.admin });
    await db('statuses').insert({ tenant, status_id: ids.status, board_id: ids.board, name: 'Open', status_type: 'ticket', is_closed: false, is_default: true, order_number: 10, created_by: ids.admin });
    await db('statuses').insert({ tenant, status_id: ids.projectStatus, name: 'Active', status_type: 'project', is_closed: false, is_default: true, order_number: 10, created_by: ids.admin });

    for (const [label, key] of [['A', 'a'], ['B', 'b'], ['C', 'c']] as const) {
      await db('tickets').insert({
        tenant, ticket_id: tickets[key], ticket_number: `T-${mark}-${label}`, title: `Ticket ${label} ${mark}`,
        client_id: clients[key], contact_name_id: contacts[key], board_id: ids.board, status_id: ids.status, priority_id: ids.priority, entered_by: ids.admin, assigned_to: ids.admin, entered_at: db.fn.now(),
      });
      const projectId = uuidv4(); const phaseId = uuidv4(); const wbs = `1${label.charCodeAt(0) - 64}`;
      await db('projects').insert({ tenant, project_id: projectId, project_name: `Project ${label} ${mark}`, client_id: clients[key], status: ids.projectStatus, wbs_code: wbs, project_number: `P-${mark}-${label}`, is_inactive: false });
      await db('project_phases').insert({ tenant, phase_id: phaseId, project_id: projectId, phase_name: `Phase ${label}`, status: 'active', order_number: 1, wbs_code: `${wbs}.1` });
      projectTasks[key] = uuidv4();
      await db('project_tasks').insert({ tenant, task_id: projectTasks[key], phase_id: phaseId, task_name: `Task ${label} ${mark}`, wbs_code: `${wbs}.1.1` });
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

    for (const resourceType of ['ticket', 'time_entry', 'project', 'billing', 'asset', 'contracts', 'contractsAndBilling']) {
      const userId = await createUser(db, tenant, { user_type: 'internal' });
      resourceReaders[resourceType] = userId;
      const bundle = await createAuthorizationBundle(db, { tenant, name: `${resourceType}-only-${mark}`, actorUserId: ids.admin });
      const resources = resourceType === 'contractsAndBilling' ? ['contracts', 'billing'] : [resourceType];
      for (const resource of resources) {
        await upsertBundleRule(db, {
          tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: resource,
          action: 'read', templateKey: 'selected_clients', actorUserId: ids.admin,
          ...(resource === 'ticket' ? { constraintKey: 'hide_sensitive_fields' } : {}),
          config: {
            selectedClientIds: [resourceType === 'contractsAndBilling' && resource === 'billing' ? clients.b : clients.a],
            ...(resource === 'ticket' ? { redactedFields: ['title', 'client_name'] } : {}),
          },
        });
      }
      await publishBundleRevision(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
      await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: ids.admin });
    }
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
    dataResources: { tickets: ['ticket'], clients: ['client'], project_tasks: ['project'], time_entries: ['time_entry'] },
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

    // A missing declaration is refused even when the user has no bundle rules.
    await expect(countOf(undeclared, ids.unrestricted)).rejects.toMatchObject({
      refusal: { code: 'undeclared_table', table: 'contract_lines' },
    });
    const unregisteredTable = 'unregistered_report_table';
    await expect(countOf({
      ...reportOf('test.unregistered', [metric('missing', { table: unregisteredTable, aggregation: 'count' })]),
      dataResources: { [unregisteredTable]: ['ticket'] },
    }, ids.unrestricted)).rejects.toMatchObject({
      refusal: { code: 'undeclared_table', table: unregisteredTable },
    });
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

  it('retains client restrictions on native reports', async () => {
    asUser(ids.restricted);
    const restricted: any = await getTicketWorkloadReport(90);
    expect(isRefusal(restricted)).toBe(false);
    expect(restricted.summary.open).toBe(2);
    expect(isRefusal(await getEmailChannelHealthReport(90))).toBe(false);
    expect(isRefusal(await getDeferredRevenueReport({ month: '2026-01' }))).toBe(false);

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


  it('T011 keeps the replacement credits picker internal, permission-checked and bundle-scoped', async () => {
    asUser(ids.restricted);
    ref.user.user_type = 'client';
    await expect(searchClientsForPicker({ search: mark })).rejects.toThrow();
    asUser(ids.unrestricted);
    ref.deny.add('client');
    await expect(searchClientsForPicker({ search: mark })).rejects.toThrow();
    asUser(ids.restricted);
    expect((await searchClientsForPicker({ search: mark })).clients.map((row) => row.client_id).sort())
      .toEqual([clients.a, clients.b].sort());
    asUser(ids.unrestricted);
    expect((await searchClientsForPicker({ search: mark })).clients.map((row) => row.client_id).sort())
      .toEqual(Object.values(clients).sort());
  });

  it('T013/T015 applies ticket-only restrictions to aging, workload and team aggregates and redacts details', async () => {
    asUser(resourceReaders.ticket);
    const aging = await getTicketAgingReport(90);
    expect(aging).toMatchObject({
      summary: { open: 1 },
      oldestOpenTickets: [{ ticketId: tickets.a }],
    });
    if (!('byAge' in aging)) throw new Error('Expected ticket aging');
    expect(aging.oldestOpenTickets[0]).not.toHaveProperty('title');
    expect(aging.oldestOpenTickets[0]).not.toHaveProperty('clientName');
    expect(aging.byAge.reduce((total, row) => total + row.count, 0)).toBe(1);
    expect(aging.byResponseState.reduce((total, row) => total + row.count, 0)).toBe(1);
    expect(await getTicketWorkloadReport(90)).toMatchObject({ summary: { open: 1 }, byAssignee: [{ count: 1 }] });
    expect(await getTeamPerformanceReport(90)).toMatchObject({
      summary: { openAssignedTickets: 1 },
      openByAssignee: [{ count: 1 }],
    });
    ref.deny.add('ticket');
    expect(await getTicketAgingReport(90)).toHaveProperty('permissionError');
    asUser(ids.unrestricted);
    expect(await getTicketAgingReport(90)).toMatchObject({ summary: { open: 3 } });
    expect(await getTeamPerformanceReport(90)).toMatchObject({ summary: { openAssignedTickets: 3 } });
  });

  it('T014 intersects the ticket relation and the client scope, and refuses unmapped roots even on the fast path', async () => {
    expect(await countOf(ownedTablesReport(), resourceReaders.ticket)).toMatchObject({ tickets: 1, clients: 3, ticketsWithClient: 1 });
    const conflicting = await createUser(db, tenant, { user_type: 'internal' });
    const bundle = await createAuthorizationBundle(db, { tenant, name: `intersection-${mark}`, actorUserId: ids.admin });
    for (const [resourceType, clientId] of [['ticket', clients.a], ['client', clients.b]] as const) {
      await upsertBundleRule(db, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
        resourceType, action: 'read', templateKey: 'selected_clients', config: { selectedClientIds: [clientId] },
        actorUserId: ids.admin,
      });
    }
    await publishBundleRevision(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: ids.admin });
    await createBundleAssignment(db, { tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: conflicting, actorUserId: ids.admin });
    expect(await countOf(ownedTablesReport(), conflicting)).toMatchObject({ tickets: 0, clients: 1, ticketsWithClient: 0 });

    asUser(ids.unrestricted);
    const reportDb = await clientScopedTenantDb(db, tenant, ref.user, {
      reportId: 'test.missing-resource',
      dataResources: { tickets: ['ticket'] },
    });
    expect(() => reportDb.table('time_entries')).toThrow(/no applicable report resource/);
  });

  it('T014 rejects an unknown resource and shares one tenant probe on the unrestricted path', async () => {
    const unbundledTenant = await createTenant(db, `Unbundled reports ${mark}`);
    const userId = await createUser(db, unbundledTenant, { user_type: 'internal' });
    const user = { user_id: userId, user_type: 'internal' };
    const statements: string[] = [];
    const record = ({ sql }: { sql: string }) => statements.push(sql);
    db.on('query', record);
    try {
      const reportDb = await clientScopedTenantDb(db, unbundledTenant, user, {
        reportId: 'test.unbundled',
        dataResources: { tickets: ['ticket'], time_entries: ['time_entry'] },
      });
      expect(statements).toHaveLength(1);
      expect(reportDb.table('tickets').toSQL().bindings).toEqual([unbundledTenant]);
      expect(reportDb.table('time_entries').toSQL().bindings).toEqual([unbundledTenant]);
      expect(statements).toHaveLength(1);

      await expect(clientScopedTenantDb(db, unbundledTenant, user, {
        reportId: 'test.unknown-resource',
        dataResources: { tickets: ['unknown' as 'ticket'] },
      })).rejects.toMatchObject({ refusal: { code: 'not_client_attributable' } });
      expect(statements).toHaveLength(1);
    } finally {
      db.removeListener('query', record);
      await db('users').where({ tenant: unbundledTenant, user_id: userId }).del();
      await db('tenants').where({ tenant: unbundledTenant }).del();
    }
  });

  it('refuses omitted roots and unapproved empty mappings before planning SQL', async () => {
    asUser(ids.unrestricted);
    const reportId = 'test.missing-declaration';
    await expect(clientScopedTenantDb(db, tenant, ref.user, {
      reportId, dataResources: undefined as never,
    })).rejects.toMatchObject({ refusal: { code: 'undeclared_table', reportId } });
    for (const table of ['assets', 'survey_responses', 'no_such_config_table']) {
      await expect(clientScopedTenantDb(db, tenant, ref.user, {
        reportId, dataResources: { [table]: [] },
      })).rejects.toMatchObject({ refusal: { code: 'undeclared_table', table, reportId } });
    }
    const identity = await resolveReportClientScope(db, { tenant, user: ref.user });
    expect(await identity.permitsClient(db, tenant, clients.a)).toBe(true);
    expect(identity.narrowTable(db.queryBuilder(), 'assets')).toMatchObject({ ok: false });

    const reportDb = await clientScopedTenantDb(db, tenant, ref.user, {
      reportId, dataResources: { email_providers: [] },
    });
    expect(reportDb.table('email_providers').toSQL().bindings).toEqual([tenant]);
    expect(() => reportDb.subquery('assets')).toThrow(/no applicable report resource/);

    await expect(countOf({
      ...reportOf(reportId, [metric('assets', { table: 'assets', aggregation: 'count' })]),
      dataResources: { assets: [] },
    }, ids.unrestricted)).rejects.toMatchObject({ refusal: { code: 'undeclared_table', table: 'assets' } });
  });

  it('applies an asset-only rule to warranty rows, counts and client totals', async () => {
    for (const key of ['a', 'b'] as const) {
      await insertTestAssets(db, {
        tenant, asset_type: 'workstation', client_id: clients[key],
        name: nameOf(key), asset_tag: `WAR-${key}-${mark}`,
        status: 'active', warranty_end_date: new Date(),
      });
    }
    asUser(resourceReaders.asset);
    const identity = await resolveReportClientScope(db, { tenant, user: ref.user });
    expect(identity.narrowed).toBe(false);
    expect(await getWarrantyAgingReport()).toMatchObject({
      rows: [{ clientId: clients.a }],
      summary: { withWarranty: 1, clients: 1 },
    });
    expect(await getWarrantyAgingReport({ clientId: clients.b })).toMatchObject({
      rows: [], summary: { withWarranty: 0, clients: 0 },
    });

    asUser(ids.unrestricted);
    expect(await getWarrantyAgingReport()).toMatchObject({ summary: { withWarranty: 2, clients: 2 } });
  });

  it('intersects project scope for CSAT details, metrics and technician filters', async () => {
    const [allowedProject, hiddenProject] = await Promise.all([
      db('projects').where({ tenant, client_id: clients.a }).first('project_id', 'project_number'),
      db('projects').where({ tenant, client_id: clients.b }).first('project_id', 'project_number'),
    ]);
    await db('projects').where({ tenant, project_id: allowedProject.project_id }).update({ assigned_to: ids.restricted });
    await db('projects').where({ tenant, project_id: hiddenProject.project_id }).update({ assigned_to: ids.colleague });
    const templateId = uuidv4();
    await db('survey_templates').insert({ tenant, template_id: templateId, template_name: 'CSAT project scope' });
    const surveys = [
      { client_id: clients.a, project_id: allowedProject.project_id, rating: 5 },
      { client_id: clients.b, project_id: hiddenProject.project_id, rating: 1 },
      { client_id: clients.b, ticket_id: tickets.b, rating: 4 },
    ];
    for (const { rating, ...subject } of surveys) {
      const survey = { tenant, ...subject, template_id: templateId, survey_token_hash: uuidv4(), token_expires_at: db.fn.now() };
      await db('survey_invitations').insert({ ...survey, responded: true });
      await db('survey_responses').insert({ ...survey, rating });
    }

    asUser(resourceReaders.project);
    expect((await resolveReportClientScope(db, { tenant, user: ref.user })).narrowed).toBe(false);
    const responses = await getSurveyResponsesPage({ filters: { templateId } });
    expect(responses).toMatchObject({
      totalCount: 2,
      items: expect.arrayContaining([
        expect.objectContaining({ projectId: allowedProject.project_id, projectNumber: allowedProject.project_number }),
        expect.objectContaining({ ticketId: tickets.b, projectId: null }),
      ]),
    });
    expect(JSON.stringify(responses)).not.toContain(hiddenProject.project_id);
    expect(JSON.stringify(responses)).not.toContain(hiddenProject.project_number);
    expect(await getSurveyDashboardData({ templateId })).toMatchObject({
      metrics: { totalInvitations: 2, totalResponses: 2, averageRating: 4.5, recentNegativeResponses: 0 },
      topIssues: [],
    });
    expect(await getSurveyDashboardData({ templateId, technicianId: ids.restricted })).toMatchObject({
      metrics: { totalInvitations: 1, totalResponses: 1 },
    });
    expect(await getSurveyDashboardData({ templateId, technicianId: ids.colleague })).toMatchObject({
      metrics: { totalInvitations: 0, totalResponses: 0 },
    });
    expect((await getSurveyFilterOptions()).technicians.map(({ value }) => value).sort())
      .toEqual([ids.admin, ids.restricted].sort());

    asUser(ids.unrestricted);
    expect(await getSurveyDashboardData({ templateId })).toMatchObject({
      metrics: { totalInvitations: 3, totalResponses: 3 },
    });
    ref.deny.add('project');
    expect(await getSurveyResponsesPage({ filters: { templateId } })).toMatchObject({
      totalCount: 1, items: [{ ticketId: tickets.b, projectId: null }],
    });
    expect(await getSurveyDashboardData({ templateId })).toMatchObject({
      metrics: { totalInvitations: 1, totalResponses: 1 },
    });
    expect((await getSurveyFilterOptions()).technicians.map(({ value }) => value)).toEqual([ids.admin]);
    ref.deny.clear();
  });

  it.each(['csat-dashboard', 'csat-analytics'])('refuses scheduled %s when project data is restricted', async (id) => {
    const report = findSchedulableReport(id)!;
    const check = () => checkScheduledReportAccess(db, {
      tenant, user: ref.user, report, dataOwnerId: ids.unrestricted,
      entitlement: { productCode: 'psa', tier: 'pro' },
    });
    asUser(resourceReaders.project);
    expect(await check()).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
    asUser(ids.unrestricted);
    expect(await check()).toEqual({ ok: true });
    ref.deny.add('project');
    expect(await check()).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
    ref.deny.clear();
  });

  it('T019 scopes both utilization reports to time-entry bundle rules without a client rule', async () => {
    const range = { from: '2026-01-05', to: '2026-01-12' };
    asUser(resourceReaders.time_entry);
    expect(await getTimeUtilizationReport(range)).toMatchObject({ summary: { entries: 1, totalHours: 1 }, byUser: [{ totalHours: 1 }] });
    expect(await getEmployeeUtilizationReport(range)).toMatchObject({ summary: { totalWorkedHours: 1 } });
    asUser(ids.unrestricted);
    expect(await getTimeUtilizationReport(range)).toMatchObject({ summary: { entries: 5, totalHours: 5 } });
    expect(await getEmployeeUtilizationReport(range)).toMatchObject({ summary: { totalWorkedHours: 5 } });
  });

  it('T020 scopes email aggregates and channel stats through tickets while preserving providers', async () => {
    const provider = uuidv4();
    await db('email_providers').insert({
      id: provider, tenant, provider_type: 'microsoft', provider_name: 'Support inbox', mailbox: 'inbox@example.test',
    });
    await db('email_processed_messages').insert([
      { tenant, provider_id: provider, message_id: uuidv4(), ticket_id: tickets.a, processing_status: 'success', processed_at: db.fn.now() },
      { tenant, provider_id: provider, message_id: uuidv4(), ticket_id: tickets.b, processing_status: 'failed', processed_at: db.fn.now() },
    ]);
    asUser(resourceReaders.ticket);
    expect(await getEmailChannelHealthReport(90)).toMatchObject({
      summary: { totalChannels: 1, processedEmails: 1, failedEmails: 0 },
      channels: [{ processedEmails: 1, failedEmails: 0 }],
    });
    asUser(ids.unrestricted);
    expect(await getEmailChannelHealthReport(90)).toMatchObject({ summary: { totalChannels: 1, processedEmails: 2, failedEmails: 1 } });
    await db('email_processed_messages').where({ tenant, provider_id: provider }).del();
    await db('email_providers').where({ tenant, id: provider }).del();
  });

  it('T021 scopes project and phase results and separately scopes their time entries', async () => {
    await insertEntry('projectA', ids.restricted, ids.sheetRestricted, 'project_task', projectTasks.a, 10);
    await insertEntry('projectB', ids.restricted, ids.sheetRestricted, 'project_task', projectTasks.b, 11);
    try {
      asUser(resourceReaders.project);
      expect(await getProjectHoursReport()).toMatchObject({ summary: { projects: 1, actualHours: 1 }, projects: [{ phases: [{ actualHours: 1 }] }] });
      asUser(resourceReaders.time_entry);
      expect(await getProjectHoursReport()).toMatchObject({ summary: { projects: 3, actualHours: 1 } });
      asUser(ids.unrestricted);
      expect(await getProjectHoursReport()).toMatchObject({ summary: { projects: 3, actualHours: 2 } });
    } finally {
      await db('time_entries').where({ tenant }).whereIn('entry_id', [entry.projectA, entry.projectB]).del();
    }
  });

  it('T022 scopes deferred revenue billing and prepaid time independently', async () => {
    for (const [clientId, amount] of [[clients.a, 500], [clients.b, 1300]] as const) {
      const transactionId = uuidv4();
      await db('transactions').insert({
        tenant, client_id: clientId, transaction_id: transactionId, type: 'credit_issuance', amount,
        created_at: '2026-01-05T10:00:00Z', status: 'completed', currency_code: 'USD',
      });
      await db('credit_tracking').insert({
        tenant, client_id: clientId, transaction_id: transactionId, amount, remaining_amount: amount,
        created_at: '2026-01-05T10:00:00Z', currency_code: 'USD',
      });
    }
    const serviceTypeId = uuidv4();
    const serviceId = uuidv4();
    const blockId = uuidv4();
    await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Prepaid service type' });
    await db('service_catalog').insert({
      tenant, service_id: serviceId, service_name: 'Prepaid service', custom_service_type_id: serviceTypeId,
      billing_method: 'hourly', default_rate: 6000,
    });
    await db('hour_blocks').insert({
      tenant, block_id: blockId, client_id: clients.b, service_id: serviceId, status: 'active', total_minutes: 120,
      remaining_minutes: 60, hourly_rate: 6000, purchase_amount: 12000,
      purchased_at: '2026-01-01T10:00:00Z', currency_code: 'USD',
    });
    await db('hour_block_time_allocations').insert({
      tenant, block_id: blockId, time_entry_id: entry.ticketB, minutes: 60, created_at: '2026-02-01T10:00:00Z',
    });

    try {
      asUser(ids.unrestricted);
      ref.deny.add('time_entry');
      expect(await getDeferredRevenueReport({ month: '2026-01' })).toHaveProperty('permissionError');

      asUser(resourceReaders.billing);
      const restricted = await getDeferredRevenueReport({ month: '2026-01' });
      expect(restricted).toMatchObject({
        sections: [{ totals: { credits: { closing: 500 } }, clients: [{ clientId: clients.a }] }],
      });
      asUser(resourceReaders.time_entry);
      expect(await getDeferredRevenueReport({ month: '2026-01' })).toMatchObject({
        sections: [{ totals: { credits: { closing: 1800 }, hours: { applied: 0 } } }],
      });
      asUser(resourceReaders.contracts);
      expect(await getDeferredRevenueReport({ month: '2026-01' })).toMatchObject({
        sections: [{ totals: { credits: { closing: 1800 }, hours: { opening: 0, issued: 0, applied: 0, closing: 0 } } }],
      });

      asUser(ids.unrestricted);
      const unrestricted = await getDeferredRevenueReport({ month: '2026-01' });
      expect(unrestricted).toMatchObject({
        sections: [{
          totals: { credits: { closing: 1800 }, hours: { applied: -6000 } },
          clients: expect.arrayContaining([expect.objectContaining({ clientId: clients.b })]),
        }],
      });
    } finally {
      await db('hour_block_time_allocations').where({ tenant, block_id: blockId }).del();
      await db('hour_blocks').where({ tenant, block_id: blockId }).del();
      await db('service_catalog').where({ tenant, service_id: serviceId }).del();
      await db('service_types').where({ tenant, id: serviceTypeId }).del();
      await db('credit_tracking').where({ tenant }).whereIn('client_id', [clients.a, clients.b]).del();
      await db('transactions').where({ tenant }).whereIn('client_id', [clients.a, clients.b]).del();
    }
  });

  const scheduleAccess = (
    reportId: 'profitability' | 'spend-by-billing-profile' | 'inventory-ghost-usage' | 'contract-reports' | 'deferred-revenue',
    clientId?: string,
    dataOwnerId?: string,
  ) => {
    const report = findSchedulableReport(reportId)!;
    const entitlement = { productCode: 'psa', tier: 'pro' } as const;
    if (!dataOwnerId) {
      return checkScheduledReportAccess(db, { tenant, user: ref.user, report, entitlement, clientId });
    }
    return qualifyRecipients(db, {
      tenant, report, entitlement, clientId: clientId ?? null, dataOwnerId,
      userIds: [ref.user.user_id], contactIds: [],
    });
  };

  it('requires ticket read for live Ghost Usage', async () => {
    asUser(ids.unrestricted);
    ref.deny.add('ticket');
    expect(await getGhostUsageReport()).toHaveProperty('permissionError');
    asUser(ids.unrestricted);
    ref.deny.add('inventory');
    expect(await getGhostUsageReport()).toHaveProperty('permissionError');
  });

  it.each(['owner', 'recipient'])('requires ticket read for a scheduled Ghost Usage %s', async (reader) => {
    asUser(ids.unrestricted);
    expect(await scheduleAccess('inventory-ghost-usage')).toEqual({ ok: true });
    ref.deny.add('ticket');
    expect(await scheduleAccess('inventory-ghost-usage', undefined, reader === 'recipient' ? ids.admin : undefined))
      .toMatchObject(reader === 'recipient'
        ? { users: [], refused: [{ id: ids.unrestricted, code: 'missing_permission' }] }
        : { ok: false, reason: 'missing_permission' });
    ref.deny.clear();
    ref.deny.add('inventory');
    expect(await scheduleAccess('inventory-ghost-usage')).toMatchObject({ ok: false, reason: 'missing_permission' });
  });

  it('projects Ghost Usage candidates and worklists independently of funnel scope', async () => {
    const closedStatus = uuidv4();
    await db('statuses').insert({
      tenant, status_id: closedStatus, board_id: ids.board, name: 'Resolved hardware',
      status_type: 'ticket', is_closed: true, order_number: 20, created_by: ids.admin,
    });
    const confirmedTicket = uuidv4();
    const [base] = await db('tickets').where({ tenant, ticket_id: tickets.a });
    const closed = { is_closed: true, closed_at: '2026-01-10T12:00:00Z', status_id: closedStatus };
    await db('tickets').insert({
      tenant, ticket_id: confirmedTicket, ticket_number: `G-${mark}`, title: `Confirmed ${mark}`,
      client_id: clients.a, board_id: ids.board, entered_by: ids.admin, entered_at: base.entered_at,
      ...closed,
    });
    await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b]).update(closed);
    await db('ghost_usage_reviews').insert({
      tenant, ticket_id: confirmedTicket, disposition: 'confirmed', ai_classification: 'hardware_missing',
      ai_reason: `Confirmed ${mark}`,
    });
    try {
      asUser(resourceReaders.ticket);
      const restricted = await getGhostUsageReport();
      expect(restricted).toMatchObject({
        funnel: { closed_in_scope: 2, candidates: 2 },
        candidates: [{ ticket_id: tickets.a, ticket_number: `T-${mark}-A` }],
        worklist: [{ ticket_id: confirmedTicket, disposition: 'confirmed' }],
      });
      for (const hidden of [`Ticket A ${mark}`, nameOf('a'), `Confirmed ${mark}`, tickets.b]) {
        expect(JSON.stringify(restricted)).not.toContain(hidden);
      }
      if (!('funnel' in restricted)) throw new Error('Expected Ghost Usage');
      const csv = buildGhostUsageCsv(restricted, { from: '', to: '' }, (_key, fallback) => fallback, (iso) => iso ?? '');
      expect(JSON.stringify(csv)).not.toContain(nameOf('a'));
      expect(JSON.stringify(csv)).not.toContain(`Ticket A ${mark}`);
      expect(await scheduleAccess('inventory-ghost-usage', undefined, ids.unrestricted))
        .toMatchObject({ users: [], refused: [{ id: resourceReaders.ticket, code: 'client_narrowed_user' }] });

      asUser(ids.unrestricted);
      expect(await scheduleAccess('inventory-ghost-usage')).toEqual({ ok: true });
      expect(await getGhostUsageReport()).toMatchObject({
        funnel: { closed_in_scope: 3, candidates: 3 },
        candidates: expect.arrayContaining([expect.objectContaining({ title: `Ticket A ${mark}`, client_name: nameOf('a') })]),
        worklist: [{ title: `Confirmed ${mark}`, ai_reason: `Confirmed ${mark}` }],
      });
    } finally {
      await db('ghost_usage_reviews').where({ tenant, ticket_id: confirmedTicket }).delete();
      await db('tickets').where({ tenant, ticket_id: confirmedTicket }).delete();
      await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b])
        .update({ is_closed: false, closed_at: null, status_id: ids.status });
    }
  });

  it('projects SLA breach drill-down without dropping permitted tickets', async () => {
    const policy = uuidv4();
    await db('sla_policies').insert({ tenant, sla_policy_id: policy, policy_name: 'Repair SLA' });
    await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b]).update({
      sla_policy_id: policy, sla_response_met: false,
    });
    const drill = { dimension: 'technician' as const, dimensionId: ids.admin };
    asUser(resourceReaders.ticket);
    const restricted = await getSlaBreachedTickets(drill);
    expect(restricted).toMatchObject({
      rows: [{ ticketId: tickets.a, ticketNumber: `T-${mark}-A`, responseBreached: true, priorityName: 'High' }],
      truncated: false,
    });
    for (const hidden of [`Ticket A ${mark}`, nameOf('a'), tickets.b]) {
      expect(JSON.stringify(restricted)).not.toContain(hidden);
    }
    asUser(ids.unrestricted);
    expect(await getSlaBreachedTickets(drill)).toMatchObject({
      rows: expect.arrayContaining([
        expect.objectContaining({ ticketId: tickets.a, title: `Ticket A ${mark}`, clientName: nameOf('a') }),
        expect.objectContaining({ ticketId: tickets.b }),
      ]),
    });
  });

  describe('SLA dashboard ticket field authorization', () => {
    const startedAt = new Date(Date.now() - 60 * 60_000);
    const dueAt = new Date(Date.now() + 15 * 60_000);
    const atRiskTickets = { a: uuidv4(), b: uuidv4() };
    let policy: string;

    beforeAll(async () => {
      policy = uuidv4();
      await db('sla_policies').insert({ tenant, sla_policy_id: policy, policy_name: 'Dashboard SLA' });
      await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b]).update({
        sla_policy_id: policy, sla_response_met: false, sla_started_at: startedAt,
        sla_response_due_at: dueAt, sla_resolution_due_at: dueAt,
      });
      const baseRows = await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b]);
      for (const key of ['a', 'b'] as const) {
        const base = baseRows.find((row: any) => row.ticket_id === tickets[key]);
        await db('tickets').insert({
          tenant,
          ticket_id: atRiskTickets[key],
          ticket_number: `T-${mark}-${key.toUpperCase()}-RISK`,
          title: `Ticket ${key.toUpperCase()} Risk ${mark}`,
          client_id: clients[key],
          board_id: base.board_id,
          status_id: base.status_id,
          priority_id: base.priority_id,
          assigned_to: base.assigned_to,
          entered_by: base.entered_by,
          entered_at: startedAt,
          sla_policy_id: policy,
          sla_response_met: null,
          sla_resolution_met: null,
          sla_started_at: startedAt,
          sla_response_due_at: dueAt,
          sla_resolution_due_at: dueAt,
        });
      }
    });

    it.each([
      ['recent breach', getRecentBreaches, () => [{ ticketId: tickets.a, responseBreached: true }], () => [
        { ticketId: tickets.a, ticketTitle: `Ticket A ${mark}`, companyName: nameOf('a') },
        { ticketId: tickets.b, ticketTitle: `Ticket B ${mark}`, companyName: nameOf('b') },
      ]],
      ['at risk', getTicketsAtRisk, () => [{ ticketId: atRiskTickets.a, slaType: 'response' }], () => [
        { ticketId: atRiskTickets.a, ticketTitle: `Ticket A Risk ${mark}`, companyName: nameOf('a') },
        { ticketId: atRiskTickets.b, ticketTitle: `Ticket B Risk ${mark}`, companyName: nameOf('b') },
      ]],
    ] as const)('projects %s rows before renaming fields', async (_name, run, expectedRows, expectedUnrestricted) => {
      asUser(resourceReaders.ticket);
      const restricted = await run();
      expect(restricted).toMatchObject(expectedRows());
      for (const hidden of [`Ticket A ${mark}`, `Ticket A Risk ${mark}`, nameOf('a'), tickets.b, atRiskTickets.b]) {
        expect(JSON.stringify(restricted)).not.toContain(hidden);
      }
      asUser(ids.unrestricted);
      expect(await run()).toEqual(expect.arrayContaining(
        expectedUnrestricted().map((row) => expect.objectContaining(row)),
      ));
    });

    it('suppresses grouping by a restricted client field', async () => {
      asUser(resourceReaders.ticket);
      expect(await getBreachRateByClient()).toEqual([]);
      asUser(ids.unrestricted);
      expect(await getBreachRateByClient()).toEqual(expect.arrayContaining(['a', 'b'].map((key) => expect.objectContaining({
        dimensionName: nameOf(key as 'a' | 'b'), totalTickets: 1, breachedCount: 1, breachRate: 100,
      }))));
    });

    it('keeps SLA overview working without leaking redacted ticket fields', async () => {
      asUser(resourceReaders.ticket);
      const restricted = await getSlaOverview();
      expect(restricted).toMatchObject({ activeTicketsCount: 2, breachedCount: 1, atRiskCount: 1 });
      for (const hidden of [`Ticket A ${mark}`, `Ticket A Risk ${mark}`, nameOf('a'), tickets.b, atRiskTickets.b]) {
        expect(JSON.stringify(restricted)).not.toContain(hidden);
      }
      asUser(ids.unrestricted);
      expect(await getSlaOverview()).toMatchObject({ activeTicketsCount: 4, breachedCount: 2, atRiskCount: 2 });
    });

    it('enforces ticket hidden-field checks across SLA aggregates, breach drill-down, and team performance', async () => {
      const closedSlaTickets = { a: uuidv4(), b: uuidv4() };
      const respondedAt = new Date(startedAt.getTime() + 15 * 60_000);
      const closedAt = new Date(startedAt.getTime() + 30 * 60_000);
      const targetId = uuidv4();

      const createRedactedTicketReader = async (label: string, redactedFields: string[]) => {
        const userId = await createUser(db, tenant, { user_type: 'internal' });
        const bundle = await createAuthorizationBundle(db, {
          tenant,
          name: `ticket-redact-${label}-${mark}`,
          actorUserId: ids.admin,
        });
        await upsertBundleRule(db, {
          tenant,
          bundleId: bundle.bundleId,
          revisionId: bundle.revisionId,
          resourceType: 'ticket',
          action: 'read',
          templateKey: 'selected_clients',
          constraintKey: 'hide_sensitive_fields',
          config: { selectedClientIds: [clients.a, clients.b], redactedFields },
          actorUserId: ids.admin,
        });
        await publishBundleRevision(db as any, {
          tenant,
          bundleId: bundle.bundleId,
          revisionId: bundle.revisionId,
          actorUserId: ids.admin,
        });
        await createBundleAssignment(db, {
          tenant,
          bundleId: bundle.bundleId,
          targetType: 'user',
          targetId: userId,
          actorUserId: ids.admin,
        });
        return userId;
      };

      await db('sla_policy_targets').insert({
        tenant,
        target_id: targetId,
        sla_policy_id: policy,
        priority_id: ids.priority,
        response_time_minutes: 60,
        resolution_time_minutes: 240,
      });
      await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b]).update({
        sla_response_at: respondedAt,
      });
      for (const key of ['a', 'b'] as const) {
        await db('tickets').insert({
          tenant,
          ticket_id: closedSlaTickets[key],
          ticket_number: `T-${mark}-${key.toUpperCase()}-CLOSED`,
          title: `Ticket ${key.toUpperCase()} Closed ${mark}`,
          client_id: clients[key],
          board_id: ids.board,
          status_id: ids.status,
          priority_id: ids.priority,
          assigned_to: ids.admin,
          entered_by: ids.admin,
          entered_at: startedAt,
          is_closed: true,
          closed_at: closedAt,
          sla_policy_id: policy,
          sla_started_at: startedAt,
          sla_response_met: false,
          sla_resolution_met: true,
          sla_response_at: respondedAt,
          sla_resolution_at: closedAt,
        });
      }

      try {
        const readers = {
          priorityId: await createRedactedTicketReader('priority-id', ['priority_id']),
          assignedTo: await createRedactedTicketReader('assigned-to', ['assigned_to']),
          clientId: await createRedactedTicketReader('client-id', ['client_id']),
          enteredAt: await createRedactedTicketReader('entered-at', ['entered_at']),
          closedAt: await createRedactedTicketReader('closed-at', ['closed_at']),
          slaPolicyId: await createRedactedTicketReader('sla-policy-id', ['sla_policy_id']),
          slaResponseMet: await createRedactedTicketReader('sla-response-met', ['sla_response_met']),
          slaResolutionMet: await createRedactedTicketReader('sla-resolution-met', ['sla_resolution_met']),
          statusId: await createRedactedTicketReader('status-id', ['status_id']),
          wholeTicket: await createRedactedTicketReader('whole-ticket', ['ticket.*']),
        };

        // Unrestricted reader receives populated results from every covered action.
        asUser(ids.unrestricted);
        expect(await getAverageTimesMetrics()).toMatchObject({ avgResponseMinutes: 15, avgTargetResponseMinutes: 60 });
        expect(await getBreachRateByPriority()).toEqual([expect.objectContaining({ dimensionId: ids.priority })]);
        expect(await getBreachRateByTechnician()).toEqual([expect.objectContaining({ dimensionId: ids.admin })]);
        expect(await getBreachRateByClient()).toEqual(expect.arrayContaining([
          expect.objectContaining({ dimensionId: clients.a }),
          expect.objectContaining({ dimensionId: clients.b }),
        ]));
        expect(await getSlaTrend()).toEqual([expect.objectContaining({ ticketCount: 2, breachCount: 2 })]);
        expect(await getSlaBreachedTickets({ dimension: 'technician', dimensionId: ids.admin })).toMatchObject({
          rows: expect.arrayContaining([expect.objectContaining({ ticketId: tickets.a })]),
        });
        expect(await getSlaBreachedTickets({ dimension: 'client', dimensionId: clients.a })).toMatchObject({
          rows: expect.arrayContaining([expect.objectContaining({ ticketId: tickets.a })]),
        });
        expect(await getTeamPerformanceReport(90)).toMatchObject({
          summary: { createdTickets: expect.any(Number), closedTickets: 2 },
        });

        // resourceReaders.ticket (redacts only title + client_name) keeps non-client SLA aggregates and team performance working,
        // suppresses getBreachRateByClient, and blocks client dimension/filter probes.
        asUser(resourceReaders.ticket);
        expect(await getSlaComplianceRate()).toMatchObject({ totalTickets: 2 });
        expect(await getAverageTimesMetrics()).toMatchObject({ avgResponseMinutes: 15 });
        expect(await getBreachRateByPriority()).toEqual([expect.objectContaining({ dimensionId: ids.priority })]);
        expect(await getBreachRateByTechnician()).toEqual([expect.objectContaining({ dimensionId: ids.admin })]);
        expect(await getBreachRateByClient()).toEqual([]);
        expect(await getSlaTrend()).toEqual([expect.objectContaining({ ticketCount: 1 })]);
        expect(await getSlaBreachedTickets({ dimension: 'technician', dimensionId: ids.admin })).toMatchObject({
          rows: expect.arrayContaining([expect.objectContaining({ ticketId: tickets.a })]),
        });
        expect(await getSlaBreachedTickets({ dimension: 'client', dimensionId: clients.a })).toHaveProperty('permissionError');
        expect(await getTeamPerformanceReport(90)).toMatchObject({ summary: { closedTickets: 1 } });
        for (const probe of [
          () => getSlaOverview({ clientId: clients.a }),
          () => getSlaComplianceRate({ clientId: clients.a }),
          () => getAverageTimesMetrics({ clientId: clients.a }),
          () => getBreachRateByPriority({ clientId: clients.a }),
          () => getBreachRateByTechnician({ clientId: clients.a }),
          () => getBreachRateByClient({ clientId: clients.a }),
          () => getSlaTrend({ clientId: clients.a }),
        ]) {
          expect(await probe()).toHaveProperty('permissionError');
        }

        // Hiding priority_id refuses all SLA aggregate actions.
        asUser(readers.priorityId);
        for (const run of [
          () => getAverageTimesMetrics(),
          () => getBreachRateByPriority(),
          () => getBreachRateByTechnician(),
          () => getBreachRateByClient(),
          () => getSlaTrend(),
        ]) {
          expect(await run()).toHaveProperty('permissionError');
        }

        // Hiding assigned_to refuses SLA aggregates, technician breach drill-down, and team performance.
        asUser(readers.assignedTo);
        for (const run of [
          () => getAverageTimesMetrics(),
          () => getBreachRateByPriority(),
          () => getBreachRateByTechnician(),
          () => getBreachRateByClient(),
          () => getSlaTrend(),
          () => getSlaBreachedTickets({ dimension: 'technician', dimensionId: ids.admin }),
          () => getTeamPerformanceReport(90),
        ]) {
          expect(await run()).toHaveProperty('permissionError');
        }

        // Hiding client_id suppresses client grouping and refuses client drill-down and clientId filter probes.
        asUser(readers.clientId);
        expect(await getBreachRateByClient()).toEqual([]);
        expect(await getSlaBreachedTickets({ dimension: 'client', dimensionId: clients.a })).toHaveProperty('permissionError');
        for (const probe of [
          () => getAverageTimesMetrics({ clientId: clients.a }),
          () => getBreachRateByPriority({ clientId: clients.a }),
          () => getBreachRateByTechnician({ clientId: clients.a }),
          () => getSlaTrend({ clientId: clients.a }),
        ]) {
          expect(await probe()).toHaveProperty('permissionError');
        }

        // Hiding SLA or date fields (or whole ticket.*) refuses SLA aggregates and both breach drill-down dimensions.
        for (const readerId of [
          readers.enteredAt,
          readers.slaPolicyId,
          readers.slaResponseMet,
          readers.slaResolutionMet,
          readers.wholeTicket,
        ]) {
          asUser(readerId);
          for (const run of [
            () => getAverageTimesMetrics(),
            () => getBreachRateByPriority(),
            () => getBreachRateByTechnician(),
            () => getBreachRateByClient(),
            () => getSlaTrend(),
            () => getSlaBreachedTickets({ dimension: 'technician', dimensionId: ids.admin }),
            () => getSlaBreachedTickets({ dimension: 'client', dimensionId: clients.a }),
          ]) {
            expect(await run()).toHaveProperty('permissionError');
          }
        }

        // Hiding closed_at refuses SLA aggregates (including trend) and team performance; hiding entered_at/status_id/ticket.* refuses team performance.
        asUser(readers.closedAt);
        for (const run of [
          () => getAverageTimesMetrics(),
          () => getBreachRateByPriority(),
          () => getBreachRateByTechnician(),
          () => getBreachRateByClient(),
          () => getSlaTrend(),
          () => getTeamPerformanceReport(90),
        ]) {
          expect(await run()).toHaveProperty('permissionError');
        }
        for (const readerId of [readers.enteredAt, readers.statusId, readers.wholeTicket]) {
          asUser(readerId);
          expect(await getTeamPerformanceReport(90)).toHaveProperty('permissionError');
        }
      } finally {
        await db('tickets').where({ tenant }).whereIn('ticket_id', [closedSlaTickets.a, closedSlaTickets.b]).del();
        await db('tickets').where({ tenant }).whereIn('ticket_id', [tickets.a, tickets.b]).update({ sla_response_at: null });
        await db('sla_policy_targets').where({ tenant, target_id: targetId }).del();
      }
    });

    afterAll(async () => {
      await db('tickets').where({ tenant }).whereIn('ticket_id', [atRiskTickets.a, atRiskTickets.b]).del();
      await db('tickets').where({ tenant, sla_policy_id: policy }).update({
        sla_policy_id: null, sla_response_met: null, sla_started_at: null, sla_response_due_at: null, sla_resolution_due_at: null,
      });
    });
  });

  describe('contract reports enforce both contracts and billing scope', () => {
    const seeded = { a: uuidv4(), b: uuidv4() };
    const seededBlocks = { a: uuidv4(), b: uuidv4() };
    const seededAssignments: string[] = [];
    const seededLines: string[] = [];
    const seededInvoices: string[] = [];
    let blockServiceTypeId = '';
    let blockServiceId = '';
    const today = new Date().toISOString().slice(0, 10);
    const expires = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const execute = (id: string) => executeReport({
      reportId: `contracts.${id}`,
      parameters: { today, in_30_days: expires, in_90_days: expires },
      options: { skipCache: true, locale: 'en' },
    });

    beforeAll(async () => {
      blockServiceTypeId = uuidv4();
      blockServiceId = uuidv4();
      await db('service_types').insert({ tenant, id: blockServiceTypeId, name: `Block type ${mark}` });
      await db('service_catalog').insert({
        tenant, service_id: blockServiceId, service_name: `Block service ${mark}`,
        custom_service_type_id: blockServiceTypeId, billing_method: 'hourly', default_rate: 10000,
      });
      for (const key of ['a', 'b'] as const) {
        const contractId = seeded[key];
        const lineId = uuidv4();
        const bucketId = uuidv4();
        const assignmentId = uuidv4();
        const invoiceId = uuidv4();
        seededLines.push(lineId);
        seededAssignments.push(assignmentId);
        seededInvoices.push(invoiceId);
        const billed = key === 'a' ? 12000 : 45000;
        await db('contracts').insert({
          tenant, contract_id: contractId, owner_client_id: clients[key], contract_name: `Report contract ${key} ${mark}`,
          status: 'active', is_template: false, currency_code: 'USD',
        });
        await db('client_contracts').insert({
          tenant, client_contract_id: assignmentId, contract_id: contractId, client_id: clients[key],
          start_date: today, end_date: expires, is_active: true,
        });
        await db('contract_lines').insert({
          tenant, contract_line_id: lineId, contract_id: contractId, contract_line_name: 'Test bucket line',
          contract_line_type: 'Bucket', custom_rate: billed, billing_frequency: 'monthly', is_active: true,
        });
        await db('contract_line_buckets').insert({
          tenant, contract_line_id: lineId, bucket_id: bucketId, total_minutes: key === 'a' ? 120 : 300,
        });
        await db('bucket_usage').insert({
          tenant, contract_line_id: lineId, bucket_id: bucketId, client_id: clients[key],
          period_start: today, period_end: expires, minutes_used: key === 'a' ? 60 : 180, overage_minutes: 0,
        });
        await db('hour_blocks').insert({
          tenant, block_id: seededBlocks[key], client_id: clients[key], service_id: blockServiceId,
          status: 'active', total_minutes: 120, remaining_minutes: 60,
          hourly_rate: 10000, purchase_amount: 20000, purchased_at: `${today}T10:00:00Z`, currency_code: 'USD',
        });
        await db('invoices').insert({
          tenant, invoice_id: invoiceId, client_id: clients[key], invoice_number: `CONTRACT-${key}-${mark}`,
          status: 'sent', invoice_date: today, due_date: today, subtotal: billed, tax: 0, total_amount: billed,
        });
        await db('invoice_charges').insert({
          tenant, item_id: uuidv4(), invoice_id: invoiceId, client_contract_id: assignmentId,
          description: 'Contract charge', quantity: 1, unit_price: billed, net_amount: billed, tax_amount: 0, total_price: billed,
        });
      }
    });

    it('enforces contracts and billing scope on billing.overview', async () => {
      asUser(ids.unrestricted);
      expect(await executeReport({
        reportId: 'billing.overview',
        options: { skipCache: true, locale: 'en' },
      })).toMatchObject({
        reportId: 'billing.overview',
        metrics: {
          active_plans_count: { raw: '2' },
          active_clients_count: { raw: '2' },
        },
      });
      for (const resource of ['contracts', 'billing', 'contractsAndBilling']) {
        asUser(resourceReaders[resource]);
        expect(await executeReport({
          reportId: 'billing.overview',
          options: { skipCache: true, locale: 'en' },
        })).toHaveProperty('actionError');
      }
    });

    it.each([
      ['revenue', { active_contracts_count: { raw: '2' }, ytd_total_billed: { raw: '57000' } }],
      ['bucket_usage', { bucket_contracts_count: { raw: '2' }, total_used_minutes: { formatted: '4.0 hours' } }],
    ] as const)('refuses narrowed registry %s when it has an unsupported metric', async (id, metrics) => {
      asUser(ids.unrestricted);
      expect(await execute(id)).toMatchObject({ metrics });
      for (const resource of ['contracts', 'billing', 'contractsAndBilling']) {
        asUser(resourceReaders[resource]);
        expect(await execute(id)).toHaveProperty('actionError');
      }
    });

    it.each([
      ['contracts', '1'],
      ['billing', '1'],
      ['contractsAndBilling', '0'],
    ])('intersects registry expiration scopes for %s', async (resource, count) => {
      asUser(ids.unrestricted);
      expect(await execute('expiration')).toMatchObject({ metrics: { expiring_contracts_count: { raw: '2' }, expiring_contracts_revenue: { raw: '57000' } } });
      asUser(resourceReaders[resource]);
      expect(await execute('expiration')).toMatchObject({
        metrics: { expiring_contracts_count: { raw: count }, expiring_contracts_revenue: { formatted: count === '1' ? '$120.00' : '$0.00' } },
      });
    });

    it('narrows hosted contract details, hour blocks, and year-to-date billing', async () => {
      for (const resource of ['contracts', 'billing', 'contractsAndBilling', 'unrestricted']) {
        asUser(resource === 'unrestricted' ? ids.unrestricted : resourceReaders[resource]);
        const expected = resource === 'unrestricted' ? [clients.a, clients.b]
          : resource === 'contractsAndBilling' ? [] : [clients.a];
        for (const action of [getContractRevenueReport, getContractExpirationReport, getBucketUsageReport]) {
          const rows = await action();
          expect(Array.isArray(rows)).toBe(true);
          if (Array.isArray(rows)) expect(rows.map((row) => row.client_id).sort()).toEqual([...expected].sort());
        }
        const blockRows = await getHourBlockUsageReport();
        expect(Array.isArray(blockRows)).toBe(true);
        if (Array.isArray(blockRows)) {
          expect(Array.from(new Set(blockRows.map((row) => row.client_id))).sort()).toEqual([...expected].sort());
          const expectedBlockIds = resource === 'unrestricted' ? [seededBlocks.a, seededBlocks.b]
            : resource === 'contractsAndBilling' ? [] : [seededBlocks.a];
          for (const blockId of expectedBlockIds) {
            expect(blockRows.map((row) => row.block_id)).toContain(blockId);
          }
          if (!expected.includes(clients.b)) {
            expect(blockRows.map((row) => row.block_id)).not.toContain(seededBlocks.b);
          }
        }
        expect(await getContractReportSummary()).toMatchObject({
          ytdRevenueByCurrency: expected.length ? [{ currencyCode: 'USD', totalCents: expected.length === 2 ? 57000 : 12000 }] : [],
        });
      }
    });

    it('enforces contracts-only bundle scope on getRemainingBucketUnits', async () => {
      asUser(resourceReaders.contracts);
      expect(await getRemainingBucketUnits({ clientId: clients.a, currentDate: today })).toEqual([
        expect.objectContaining({ total_minutes: 120, minutes_used: 60, remaining_minutes: 60 }),
      ]);
      expect(await getRemainingBucketUnits({ clientId: clients.b, currentDate: today })).toMatchObject({
        permissionError: expect.any(String),
        messageKey: 'msp/reports:errors.report.clientOutOfScope',
      });

      asUser(ids.unrestricted);
      expect(await getRemainingBucketUnits({ clientId: clients.b, currentDate: today })).toEqual([
        expect.objectContaining({ total_minutes: 300, minutes_used: 180, remaining_minutes: 120 }),
      ]);
    });

    it.each(['owner', 'recipient'])('refuses scheduled contract-derived report %s restricted on contracts alone', async (reader) => {
      for (const reportId of ['contract-reports', 'deferred-revenue'] as const) {
        asUser(resourceReaders.contracts);
        expect(await scheduleAccess(reportId, undefined, reader === 'recipient' ? ids.unrestricted : undefined))
          .toMatchObject(reader === 'recipient'
            ? { users: [], refused: [{ id: resourceReaders.contracts, code: 'client_narrowed_user' }] }
            : { ok: false, reason: 'client_narrowed_user' });
        asUser(ids.unrestricted);
        expect(await scheduleAccess(reportId)).toEqual({ ok: true });
      }
    });

    afterAll(async () => {
      await db('invoice_charges').where({ tenant }).whereIn('invoice_id', seededInvoices).del();
      await db('invoices').where({ tenant }).whereIn('invoice_id', seededInvoices).del();
      await db('hour_blocks').where({ tenant }).whereIn('block_id', Object.values(seededBlocks)).del();
      await db('bucket_usage').where({ tenant }).whereIn('contract_line_id', seededLines).del();
      await db('contract_line_buckets').where({ tenant }).whereIn('contract_line_id', seededLines).del();
      await db('contract_lines').where({ tenant }).whereIn('contract_line_id', seededLines).del();
      await db('client_contracts').where({ tenant }).whereIn('client_contract_id', seededAssignments).del();
      await db('contracts').where({ tenant }).whereIn('contract_id', Object.values(seeded)).del();
      await db('service_catalog').where({ tenant, service_id: blockServiceId }).del();
      await db('service_types').where({ tenant, id: blockServiceTypeId }).del();
    });
  });

  it('requires ticket read for live Profitability ticket details even with unrestricted scope', async () => {
    asUser(ids.unrestricted);
    const dates = { startDate: '2026-01-01', endDate: '2026-02-01' };
    expect(await getTicketProfitability(dates)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ticketId: tickets.a,
        ticketNumber: `T-${mark}-A`,
        title: `Ticket A ${mark}`,
        clientName: nameOf('a'),
      }),
    ]));

    expect((await resolveReportClientScope(db, {
      tenant, user: ref.user, dataResources: findReport('profitability')!.dataResources,
    })).narrowed).toBe(false);
    ref.ticketReadDeniedFor = ids.unrestricted;
    expect(await getTicketProfitability(dates)).toHaveProperty('permissionError');
  });

  it('refuses a scheduled Profitability owner without ticket read', async () => {
    asUser(ids.unrestricted);
    expect(await scheduleAccess('profitability')).toEqual({ ok: true });
    ref.ticketReadDeniedFor = ids.unrestricted;
    expect(await scheduleAccess('profitability')).toMatchObject({ ok: false, reason: 'missing_permission' });
  });

  it('refuses a scheduled Profitability recipient without ticket read independently of the owner', async () => {
    asUser(ids.admin);
    ref.ticketReadDeniedFor = ids.unrestricted;
    expect(await scheduleAccess('profitability')).toEqual({ ok: true });
    const { users, refused } = await qualifyRecipients(db, {
      tenant,
      report: findSchedulableReport('profitability')!,
      entitlement: { productCode: 'psa', tier: 'pro' },
      clientId: null,
      dataOwnerId: ids.admin,
      userIds: [ids.unrestricted, ids.colleague],
      contactIds: [],
    });
    expect(users.map(({ userId }) => userId)).toEqual([ids.colleague]);
    expect(refused).toMatchObject([{ id: ids.unrestricted, code: 'missing_permission' }]);
  });

  it('refuses live Profitability on billing-only scope', async () => {
    asUser(resourceReaders.billing);
    expect((await resolveReportClientScope(db, { tenant, user: ref.user })).narrowed).toBe(false);
    const dates = { startDate: '2026-01-01', endDate: '2026-02-01' };
    expect(await getProfitabilitySummary(dates)).toHaveProperty('actionError');
    asUser(ids.unrestricted);
    expect(isRefusal(await getProfitabilitySummary(dates))).toBe(false);
  });

  it.each(['owner', 'recipient'])('refuses a scheduled Profitability %s with billing-only scope', async (reader) => {
    asUser(resourceReaders.billing);
    expect(await scheduleAccess('profitability', undefined, reader === 'recipient' ? ids.unrestricted : undefined))
      .toMatchObject(reader === 'recipient'
        ? { users: [], refused: [{ id: resourceReaders.billing, code: 'client_narrowed_user' }] }
        : { ok: false, reason: 'client_narrowed_user' });
    asUser(ids.unrestricted);
    expect(await scheduleAccess('profitability')).toEqual({ ok: true });
  });

  it('keeps billing hide_sensitive_fields (own) narrowed for non-profitability schedules while profitability delegates to resolveProfitabilityFigures', async () => {
    const redactedReader = await createUser(db, tenant, { user_type: 'internal' });
    const bundle = await createAuthorizationBundle(db, {
      tenant,
      name: `billing-hide-margin-${mark}`,
      actorUserId: ids.admin,
    });
    await upsertBundleRule(db, {
      tenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'billing',
      action: 'read',
      templateKey: 'own',
      constraintKey: 'hide_sensitive_fields',
      config: { redactedFields: ['margin'] },
      actorUserId: ids.admin,
    });
    await publishBundleRevision(db as any, {
      tenant,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: ids.admin,
    });
    await createBundleAssignment(db, {
      tenant,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: redactedReader,
      actorUserId: ids.admin,
    });

    asUser(redactedReader);

    // Non-profitability billing reports (e.g. ar-aging, deferred-revenue) stay narrowed by default.
    for (const reportId of ['ar-aging', 'deferred-revenue'] as const) {
      const entry = findReport(reportId)!;
      const scope = await resolveReportClientScope(db, {
        tenant,
        user: ref.user,
        resources: ['client', 'billing'],
        dataResources: entry.dataResources,
      });
      expect(scope.narrowed).toBe(true);
    }

    // Scheduled delivery of non-profitability tenant-wide billing reports refuses both owner and recipient.
    for (const reportId of ['deferred-revenue', 'contract-reports'] as const) {
      expect(await scheduleAccess(reportId)).toMatchObject({ ok: false, reason: 'client_narrowed_user' });
      expect(await scheduleAccess(reportId, undefined, ids.unrestricted)).toMatchObject({
        users: [],
        refused: [{ id: redactedReader, code: 'client_narrowed_user' }],
      });
    }

    // Profitability opts into allowBillingFieldRedaction and delegates to resolveProfitabilityFigures:
    // margin-hidden owner is admitted, while receiving an unrestricted owner's full file is refused.
    expect(await scheduleAccess('profitability')).toEqual({ ok: true });
    expect(await scheduleAccess('profitability', undefined, ids.unrestricted)).toMatchObject({
      users: [],
      refused: [{ id: redactedReader, code: 'missing_permission' }],
    });
  });

  it('guards live Spend totals and charges against billing-only scope', async () => {
    const dates = { periodStart: '2026-01-01', periodEnd: '2026-02-01' };
    asUser(resourceReaders.billing);
    expect(await getSpendByBillingProfile({ ...dates, clientId: clients.a })).toHaveProperty('rows');
    expect(await getChargesForBillingProfile({ ...dates, clientId: clients.a, billingProfileId: uuidv4() })).toEqual([]);
    expect(await getSpendByBillingProfile({ ...dates, clientId: clients.b })).toHaveProperty('permissionError');
    expect(await getChargesForBillingProfile({ ...dates, clientId: clients.b, billingProfileId: uuidv4() }))
      .toHaveProperty('permissionError');
    asUser(ids.unrestricted);
    expect(await getSpendByBillingProfile({ ...dates, clientId: clients.b })).toHaveProperty('rows');
  });

  it.each(['owner', 'recipient'])('checks the selected Spend client for a scheduled %s', async (reader) => {
    asUser(resourceReaders.billing);
    const ownerId = reader === 'recipient' ? ids.unrestricted : undefined;
    expect(await scheduleAccess('spend-by-billing-profile', clients.a, ownerId)).toMatchObject(reader === 'recipient'
      ? { users: [{ userId: resourceReaders.billing }], refused: [] }
      : { ok: true });
    expect(await scheduleAccess('spend-by-billing-profile', clients.b, ownerId)).toMatchObject(reader === 'recipient'
      ? { users: [], refused: [{ id: resourceReaders.billing, code: 'client_not_in_scope' }] }
      : { ok: false, reason: 'client_not_in_scope' });
    asUser(ids.unrestricted);
    expect(await scheduleAccess('spend-by-billing-profile', clients.b)).toEqual({ ok: true });
  });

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
      const scoped = await clientScopedTenantDb(db, tenant, subject(ids.restricted), {
        reportId: 'contract-reports',
        dataResources: { client_contracts: ['billing', 'contracts'] },
      });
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
    const asInput = (...keys: Array<'a' | 'b' | 'c'>) => keys.map((key) => ({ client_id: clients[key], client_name: `FORGED ${key}` })) as any;

    it('client export: no C rows, even when the caller passes C; values come from the database, not the browser', async () => {
      asUser(ids.restricted);
      const csv = (await exportClientsToCSV(asInput('a', 'b', 'c'))) as string;
      expect(csv).toContain(nameOf('a'));
      expect(csv).toContain(nameOf('b'));
      expect(csv).not.toContain(nameOf('c'));
      expect(csv).not.toContain('FORGED');
      expect(((await exportClientsToCSV(asInput('c'))) as string)).not.toContain(nameOf('c'));

      asUser(ids.unrestricted);
      const all = (await exportClientsToCSV(asInput('a', 'b', 'c'))) as string;
      for (const key of ['a', 'b', 'c'] as const) expect(all).toContain(nameOf(key));
    }, HOOK_TIMEOUT);

    it('contact export: no C contacts and no contact without a client', async () => {
      const service = new ContactService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
      const names = async (userId: string) =>
        ((JSON.parse(await service.exportContacts({}, 'json', serviceContext(userId))) as any[]).map((row) => row.full_name as string))
          .filter((name) => name.endsWith(mark)).sort();

      expect(await names(ids.restricted)).toEqual([`Contact A ${mark}`, `Contact B ${mark}`]);
      expect(await names(ids.unrestricted)).toEqual([`Contact A ${mark}`, `Contact B ${mark}`, `Contact C ${mark}`, `Contact ORPHAN ${mark}`]);
      const csv = await service.exportContacts({}, 'csv', serviceContext(ids.restricted));
      expect(csv).not.toContain(`Contact C ${mark}`);
      expect(csv).not.toContain(`Contact ORPHAN ${mark}`);
    }, HOOK_TIMEOUT);

    it('time-entry export: nothing on C, and ad hoc entries only for their own user', async () => {
      const service = new TimeEntryService();
      vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
      const keys = async (userId: string) => {
        const rows = (await service.exportTimeEntries({ format: 'json' } as any, serviceContext(userId))) as any[];
        const byId = new Map(Object.entries(entry).map(([key, id]) => [id, key]));
        return rows.map((row) => byId.get(row.entry_id)).filter(Boolean).sort();
      };

      expect(await keys(ids.restricted)).toEqual(['adHocOwn', 'ticketA', 'ticketB']);
      expect(await keys(ids.unrestricted)).toEqual(['adHocColleague', 'adHocOwn', 'ticketA', 'ticketB', 'ticketC']);
    }, HOOK_TIMEOUT);

    it('ticket export: no C tickets for the restricted user, all of them for the unrestricted one', async () => {
      const filters: ITicketListFilters = { boardFilterState: 'all', statusId: TICKET_STATUS_FILTER_ALL, showOpenOnly: false, bundleView: 'individual' } as any;
      asUser(ids.restricted);
      const restricted: any = await exportTicketsToCSV(filters);
      expect(restricted.csv).toContain(`T-${mark}-A`);
      expect(restricted.csv).toContain(`T-${mark}-B`);
      expect(restricted.csv).not.toContain(`T-${mark}-C`);

      asUser(ids.unrestricted);
      const all: any = await exportTicketsToCSV(filters);
      expect(all.csv).toContain(`T-${mark}-C`);
    }, HOOK_TIMEOUT);
  });
});
