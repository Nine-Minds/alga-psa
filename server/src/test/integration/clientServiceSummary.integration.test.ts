/**
 * Client service summary against a real database.
 *
 * What this file proves:
 *  - the numbers the summary reports for a seeded client and window are the
 *    seeded numbers (tickets opened/closed/open-at-period-end, SLA met vs
 *    missed, hours total/billable and by service including time logged against
 *    project tasks, prepaid pool bought against what is left, open and
 *    completed projects, satisfaction),
 *  - a second client's tickets, hours, pools, projects and ratings never leak
 *    into the first client's report,
 *  - the portal action reports the signed-in contact's own client and nothing
 *    else, is refused when the MSP's per-report switch is off, and is refused
 *    without the portal-only `service_summary_report:read` grant,
 *  - the portal's ticket, SLA and satisfaction figures cover only the boards
 *    the portal exposes, while the MSP's cover the whole client,
 *  - every MSP reporting action, and the report engine itself, refuses a portal
 *    user, including one whose role holds the new portal report permission.
 *
 * Source permissions use seeded role grants and the real RBAC resolver. Portfolio
 * and contact visibility use published bundles and visibility-group records.
 * Only session identity and the edition-specific licensing resolver are stubbed.
 *
 * Self-sufficient: seeds its own tenant and never depends on dev-DB fixtures.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

import { setContactGroups } from '../../../test-utils/contactGroups';
import { createTestDbConnection } from '../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../test-utils/testDataFactory';
import { tenantDb } from '@alga-psa/db';

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

vi.mock('@alga-psa/core/logger', () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: stub, logger: stub };
});

// Keep the real module's other exports: this file dynamically imports the
// report engine, which calls `unstable_cache` at module scope.
vi.mock('next/cache', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  revalidatePath: vi.fn(),
}));

let mockDb: Knex;
let mockCurrentUser: any = null;

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: mockDb, tenant: mockCurrentUser?.tenant })),
    withTransaction: vi.fn(async (db: Knex, callback: (trx: Knex.Transaction) => Promise<any>) =>
      db.transaction(async (trx) => callback(trx))),
  };
});

const withAuthMock = (action: any) => async (...args: any[]) => {
  const user = mockCurrentUser;
  if (!user) throw new Error('User not authenticated');
  const { runWithTenant } = await import('@alga-psa/db');
  return runWithTenant(user.tenant, () => action(user, { tenant: user.tenant }, ...args));
};

const hasPermissionMock = async (user: any, resource: string, action: string, conn?: Knex) => {
  const { hasPermission } = await vi.importActual<typeof import('@alga-psa/auth/rbac')>('@alga-psa/auth/rbac');
  return hasPermission(user, resource, action, conn ?? mockDb);
};

vi.mock('@alga-psa/auth', () => ({
  withAuth: withAuthMock,
  withOptionalAuth: withAuthMock,
  withAuthCheck: (action: any) => async (...args: any[]) => action(mockCurrentUser, ...args),
  getSession: async () => ({ user: undefined }),
  hasPermission: (...args: any[]) => (hasPermissionMock as any)(...args),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({ withAuth: withAuthMock }));
vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => (hasPermissionMock as any)(...args),
}));

let deniedTierTenant: string | null = null;
// Stub the edition-specific resolver; authorization and source queries remain real.
vi.mock('@alga-psa/licensing', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, assertTenantTierAccess: vi.fn(async (tenant: string) => {
    if (tenant === deniedTierTenant) throw Object.assign(new Error('Plan required'), { name: 'TierAccessError', requiredTier: 'pro' });
  }) };
});

vi.mock('@shared/services/productAccessGuard', () => ({
  assertPsaOnlyTenantAccess: vi.fn(async () => undefined),
  ProductAccessError: class ProductAccessError extends Error {},
}));

const dayOf = (date: Date): string => date.toISOString().slice(0, 10);
const daysAgo = (days: number): Date => new Date(Date.now() - days * 86_400_000);

describe('client service summary (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let internalUserId: string;
  let portalUserId: string;
  let portalContactId: string;
  let clientA: string;
  let clientB: string;
  /** A client with more projects than the report's former row cap. */
  let clientC: string;
  let serviceId: string;
  let hiddenBoardId: string;
  let getClientServiceSummaryReport: any;
  let getClientPortalServiceSummary: any;
  let getTicketWorkloadReport: any;
  let getProjectHoursReport: any;
  let getDeferredRevenueReport: any;
  let executeReport: any;

  // A 30-day window ending yesterday, so "now" never drifts past it mid-run.
  const windowFrom = dayOf(daysAgo(30));
  const windowTo = dayOf(daysAgo(1));
  const RANGE = { from: windowFrom, to: windowTo };

  const scoped = () => tenantDb(db, tenantId);

  async function seedClient(name: string): Promise<string> {
    const clientId = randomUUID();
    await scoped().table('clients').insert({
      tenant: tenantId,
      client_id: clientId,
      client_name: name,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return clientId;
  }

  async function insertTicket(params: {
    clientId: string;
    statusId: string;
    priorityId: string;
    boardId: string;
    slaPolicyId?: string | null;
    enteredAt: Date;
    closedAt?: Date | null;
    responseMet?: boolean | null;
    resolutionMet?: boolean | null;
  }): Promise<string> {
    const ticketId = randomUUID();
    await scoped().table('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `CSS-${randomUUID().slice(0, 8)}`,
      title: `Summary ticket ${randomUUID().slice(0, 6)}`,
      client_id: params.clientId,
      status_id: params.statusId,
      priority_id: params.priorityId,
      board_id: params.boardId,
      assigned_to: internalUserId,
      sla_policy_id: params.slaPolicyId ?? null,
      sla_started_at: params.slaPolicyId ? params.enteredAt : null,
      sla_response_at: params.slaPolicyId ? new Date(params.enteredAt.getTime() + 20 * 60_000) : null,
      sla_response_met: params.responseMet ?? null,
      sla_resolution_at: params.slaPolicyId ? (params.closedAt ?? null) : null,
      sla_resolution_met: params.resolutionMet ?? null,
      closed_at: params.closedAt ?? null,
      entered_at: params.enteredAt,
      updated_at: params.enteredAt,
    });
    return ticketId;
  }

  async function insertTimeEntry(params: {
    ticketId: string;
    workedMinutes: number;
    billableMinutes: number;
    at: Date;
    /** Omitted = the catalogue service; null = time logged with no service. */
    serviceId?: string | null;
  }): Promise<void> {
    await scoped().table('time_entries').insert({
      tenant: tenantId,
      entry_id: randomUUID(),
      user_id: internalUserId,
      work_item_id: params.ticketId,
      work_item_type: 'ticket',
      start_time: new Date(params.at.getTime() - params.workedMinutes * 60_000),
      end_time: params.at,
      billable_duration: params.billableMinutes,
      service_id: params.serviceId === undefined ? serviceId : params.serviceId,
      work_date: dayOf(params.at),
      work_timezone: 'UTC',
    });
  }

  async function insertProject(params: {
    clientId: string;
    name: string;
    statusId: string;
    startDate: string;
    endDate: string | null;
    completedAt?: Date;
  }): Promise<string> {
    const projectId = randomUUID();
    await scoped().table('projects').insert({
      tenant: tenantId,
      project_id: projectId,
      project_name: params.name,
      project_number: `PRJ-${randomUUID().slice(0, 6)}`,
      wbs_code: `WBS-${randomUUID().slice(0, 6)}`,
      client_id: params.clientId,
      status: params.statusId,
      start_date: params.startDate,
      end_date: params.endDate,
      is_inactive: false,
    });
    if (params.completedAt) await scoped().table('projects').where('project_id', projectId)
      .update({ completion_timestamps: [params.completedAt] });
    return projectId;
  }

  /**
   * Time logged against a task of a project, which is the other way hours reach
   * a client. A phase and a task are created for it, because that chain
   * (time_entries -> project_tasks -> project_phases -> projects) is what
   * attributes the entry to the client.
   */
  async function insertProjectTaskTimeEntry(params: {
    projectId: string;
    workedMinutes: number;
    billableMinutes: number;
    at: Date;
    serviceId?: string | null;
  }): Promise<void> {
    const phaseId = randomUUID();
    const taskId = randomUUID();
    await scoped().table('project_phases').insert({
      tenant: tenantId,
      phase_id: phaseId,
      project_id: params.projectId,
      phase_name: `Phase ${randomUUID().slice(0, 6)}`,
      status: 'active',
      order_number: 1,
      wbs_code: `WBS-${randomUUID().slice(0, 6)}`,
    });
    await scoped().table('project_tasks').insert({
      tenant: tenantId,
      task_id: taskId,
      phase_id: phaseId,
      task_name: `Task ${randomUUID().slice(0, 6)}`,
      wbs_code: `WBS-${randomUUID().slice(0, 6)}`,
    });
    await scoped().table('time_entries').insert({
      tenant: tenantId,
      entry_id: randomUUID(),
      user_id: internalUserId,
      work_item_id: taskId,
      work_item_type: 'project_task',
      start_time: new Date(params.at.getTime() - params.workedMinutes * 60_000),
      end_time: params.at,
      billable_duration: params.billableMinutes,
      service_id: params.serviceId === undefined ? serviceId : params.serviceId,
      work_date: dayOf(params.at),
      work_timezone: 'UTC',
    });
  }

  async function insertRating(params: {
    clientId: string;
    ticketId: string;
    templateId: string;
    rating: number;
    submittedAt: Date;
  }): Promise<void> {
    const tokenHash = randomUUID();
    await scoped().table('survey_invitations').insert({
      tenant: tenantId,
      invitation_id: randomUUID(),
      ticket_id: params.ticketId,
      client_id: params.clientId,
      template_id: params.templateId,
      survey_token_hash: `inv-${tokenHash}`,
      token_expires_at: new Date(Date.now() + 86_400_000),
      sent_at: params.submittedAt,
      responded: true,
      responded_at: params.submittedAt,
    });
    await scoped().table('survey_responses').insert({
      tenant: tenantId,
      response_id: randomUUID(),
      ticket_id: params.ticketId,
      client_id: params.clientId,
      template_id: params.templateId,
      rating: params.rating,
      survey_token_hash: `res-${tokenHash}`,
      token_expires_at: new Date(Date.now() + 86_400_000),
      submitted_at: params.submittedAt,
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    mockDb = db;

    tenantId = await createTenant(db, 'Client service summary tenant');
    internalUserId = await createUser(db, tenantId, {
      email: `css-msp-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Summary',
      last_name: 'Staff',
      user_type: 'internal',
    });

    clientA = await seedClient(`css-client-a-${randomUUID().slice(0, 6)}`);
    clientB = await seedClient(`css-client-b-${randomUUID().slice(0, 6)}`);
    clientC = await seedClient(`css-client-c-${randomUUID().slice(0, 6)}`);

    // Board, statuses, priority. The second board is hidden from the client
    // portal, which is how an MSP keeps an internal queue off the portal.
    const boardId = randomUUID();
    hiddenBoardId = randomUUID();
    await scoped().table('boards').insert([
      {
        tenant: tenantId,
        board_id: boardId,
        board_name: 'Service summary board',
        description: 'Seeded by clientServiceSummary.integration.test',
      },
      {
        tenant: tenantId,
        board_id: hiddenBoardId,
        board_name: 'Service summary internal board',
        description: 'Seeded by clientServiceSummary.integration.test',
        client_portal_visible: false,
      },
    ]);
    const openStatusId = randomUUID();
    const closedStatusId = randomUUID();
    await scoped().table('statuses').insert([
      { tenant: tenantId, status_id: openStatusId, board_id: boardId, name: 'Open', is_closed: false, status_type: 'ticket', order_number: 1 },
      { tenant: tenantId, status_id: closedStatusId, board_id: boardId, name: 'Closed', is_closed: true, status_type: 'ticket', order_number: 100 },
    ]);
    const priorityId = randomUUID();
    await scoped().table('priorities').insert({
      tenant: tenantId,
      priority_id: priorityId,
      priority_name: 'High',
      color: '#808080',
      order_number: 1,
      created_by: internalUserId,
      created_at: db.fn.now(),
    });

    // SLA policy with a target for that priority, so the SLA section has
    // targets to compare the actuals against.
    const scheduleId = randomUUID();
    await scoped().table('business_hours_schedules').insert({
      tenant: tenantId,
      schedule_id: scheduleId,
      schedule_name: 'Summary 24x7',
      timezone: 'UTC',
      is_default: true,
      is_24x7: true,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    const slaPolicyId = randomUUID();
    await scoped().table('sla_policies').insert({
      tenant: tenantId,
      sla_policy_id: slaPolicyId,
      policy_name: 'Summary SLA',
      description: 'Seeded',
      is_default: true,
      business_hours_schedule_id: scheduleId,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    await scoped().table('sla_policy_targets').insert({
      tenant: tenantId,
      target_id: randomUUID(),
      sla_policy_id: slaPolicyId,
      priority_id: priorityId,
      response_time_minutes: 30,
      resolution_time_minutes: 240,
      escalation_1_percent: 50,
      escalation_2_percent: 75,
      escalation_3_percent: 90,
      is_24x7: true,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });

    // Service catalog entry the hours and the bucket pool both point at.
    let serviceTypeId = (await scoped().table('service_types').first('id'))?.id;
    if (!serviceTypeId) {
      serviceTypeId = randomUUID();
      await scoped().table('service_types').insert({
        id: serviceTypeId,
        tenant: tenantId,
        name: `Summary service type ${randomUUID().slice(0, 6)}`,
        is_active: true,
      });
    }
    serviceId = randomUUID();
    await scoped().table('service_catalog').insert({
      tenant: tenantId,
      service_id: serviceId,
      service_name: 'Remote support',
      billing_method: 'hourly',
      custom_service_type_id: serviceTypeId,
    });

    // Prepaid pool on client A: 600 minutes bought, 60 rolled over, 180 used.
    const contractId = randomUUID();
    const contractLineId = randomUUID();
    const bucketId = randomUUID();
    await scoped().table('contracts').insert({
      tenant: tenantId, contract_id: contractId, contract_name: 'Summary contract',
    });
    await scoped().table('contract_lines').insert({
      tenant: tenantId,
      contract_line_id: contractLineId,
      contract_id: contractId,
      contract_line_name: 'Summary block',
      contract_line_type: 'Bucket',
      billing_frequency: 'monthly',
      cadence_owner: 'client',
      is_template: false,
      is_active: true,
    });
    await scoped().table('client_contracts').insert({
      tenant: tenantId,
      client_contract_id: randomUUID(),
      client_id: clientA,
      contract_id: contractId,
      start_date: dayOf(daysAgo(365)),
      end_date: null,
      is_active: true,
    });
    await scoped().table('contract_line_buckets').insert({
      tenant: tenantId,
      bucket_id: bucketId,
      contract_line_id: contractLineId,
      bucket_name: 'Summary pool',
      total_minutes: 600,
      overage_rate: 15000,
      allow_rollover: true,
      covers_all_services: false,
    });
    await scoped().table('contract_line_bucket_services').insert({
      tenant: tenantId,
      bucket_id: bucketId,
      contract_line_id: contractLineId,
      service_id: serviceId,
      burn_multiplier: 1,
    });
    await scoped().table('bucket_usage').insert({
      tenant: tenantId,
      usage_id: randomUUID(),
      client_id: clientA,
      contract_line_id: contractLineId,
      service_catalog_id: serviceId,
      bucket_id: bucketId,
      // A period that spans the whole window and the report's as-of day.
      period_start: dayOf(daysAgo(45)),
      period_end: dayOf(daysAgo(0)),
      minutes_used: 180,
      overage_minutes: 0,
      rolled_over_minutes: 60,
    });

    await scoped().table('usage_tracking').insert({
      tenant: tenantId, usage_id: randomUUID(), client_id: clientA, service_id: serviceId,
      contract_line_id: contractLineId, usage_date: daysAgo(10), quantity: 180,
    });

    // Client A tickets:
    //  - 2 opened inside the window, one of them closed inside it,
    //  - 1 opened before the window and still open (open at period end only).
    const closedInWindow = await insertTicket({
      clientId: clientA, statusId: closedStatusId, priorityId, boardId,
      slaPolicyId, enteredAt: daysAgo(20), closedAt: daysAgo(18),
      responseMet: true, resolutionMet: true,
    });
    const openInWindow = await insertTicket({
      clientId: clientA, statusId: openStatusId, priorityId, boardId,
      slaPolicyId, enteredAt: daysAgo(10), closedAt: null,
      responseMet: false, resolutionMet: null,
    });
    await insertTicket({
      clientId: clientA, statusId: openStatusId, priorityId, boardId,
      slaPolicyId: null, enteredAt: daysAgo(90), closedAt: null,
    });
    // Outside the window entirely: neither opened nor open at the end of it.
    await insertTicket({
      clientId: clientA, statusId: closedStatusId, priorityId, boardId,
      slaPolicyId: null, enteredAt: daysAgo(200), closedAt: daysAgo(199),
    });
    // On the board the portal does not expose: the MSP counts it, the client
    // must not see it in any ticket, SLA or satisfaction figure.
    const hiddenBoardTicket = await insertTicket({
      clientId: clientA, statusId: openStatusId, priorityId, boardId: hiddenBoardId,
      slaPolicyId, enteredAt: daysAgo(5), closedAt: null,
      responseMet: true, resolutionMet: null,
    });

    // Client B contamination: its own tickets, hours, project and rating.
    const bTicket = await insertTicket({
      clientId: clientB, statusId: openStatusId, priorityId, boardId,
      slaPolicyId, enteredAt: daysAgo(12), closedAt: null,
      responseMet: false, resolutionMet: false,
    });

    // Hours on client A: 120 worked / 90 billable, plus 60/60 — 180/150 — plus
    // 30 worked minutes logged with no service at all, which still happened and
    // so still belongs in "hours logged": 210/150 in total.
    await insertTimeEntry({ ticketId: closedInWindow, workedMinutes: 120, billableMinutes: 90, at: daysAgo(19) });
    await insertTimeEntry({ ticketId: openInWindow, workedMinutes: 60, billableMinutes: 60, at: daysAgo(9) });
    await insertTimeEntry({
      ticketId: openInWindow, workedMinutes: 30, billableMinutes: 0, at: daysAgo(8), serviceId: null,
    });
    // Client B's hours, inside the same window, must never be counted for A.
    await insertTimeEntry({ ticketId: bTicket, workedMinutes: 300, billableMinutes: 300, at: daysAgo(11) });

    // Projects. One open, one closed with an end date inside the window.
    const projectOpenStatusId = randomUUID();
    const projectClosedStatusId = randomUUID();
    await scoped().table('statuses').insert([
      { tenant: tenantId, status_id: projectOpenStatusId, name: 'In progress', is_closed: false, status_type: 'project', order_number: 1 },
      { tenant: tenantId, status_id: projectClosedStatusId, name: 'Delivered', is_closed: true, status_type: 'project', order_number: 100 },
    ]);
    const aOpenProject = await insertProject({
      clientId: clientA, name: 'Yellow Brick Road', statusId: projectOpenStatusId,
      startDate: dayOf(daysAgo(60)), endDate: null,
    });
    await insertProject({
      clientId: clientA, name: 'Emerald Rollout', statusId: projectClosedStatusId,
      startDate: dayOf(daysAgo(80)), endDate: dayOf(daysAgo(90)), completedAt: daysAgo(15),
    });
    const bProject = await insertProject({
      clientId: clientB, name: 'Winkie Country Migration', statusId: projectOpenStatusId,
      startDate: dayOf(daysAgo(60)), endDate: null,
    });

    // Project work: 90 more worked / 60 more billable minutes for client A, on
    // a task rather than a ticket. "Hours logged" has to include it, or the
    // report contradicts its own Projects table and the client's WIP card.
    await insertProjectTaskTimeEntry({
      projectId: aOpenProject, workedMinutes: 90, billableMinutes: 60, at: daysAgo(7),
    });
    // Client B's project time, in the same window, must never reach A either.
    await insertProjectTaskTimeEntry({
      projectId: bProject, workedMinutes: 120, billableMinutes: 120, at: daysAgo(6),
    });
    // Client C exceeds the former 50-project detail limit.
    for (let index = 0; index < 51; index += 1) {
      await insertProject({
        clientId: clientC, name: `Munchkin rollout ${String(index).padStart(3, '0')}`,
        statusId: projectOpenStatusId, startDate: dayOf(daysAgo(60)), endDate: null,
      });
    }
    await insertProject({
      clientId: clientC, name: 'Munchkin handover', statusId: projectClosedStatusId,
      startDate: dayOf(daysAgo(80)), endDate: dayOf(daysAgo(10)), completedAt: daysAgo(10),
    });

    // Satisfaction. Client A: 5 and 3 inside the window (avg 4), plus a 1
    // outside it that only moves the all-time figure. Client B: a 2.
    const templateId = randomUUID();
    await scoped().table('survey_templates').insert({
      tenant: tenantId,
      template_id: templateId,
      template_name: `Summary template ${randomUUID().slice(0, 6)}`,
    });
    await insertRating({ clientId: clientA, ticketId: closedInWindow, templateId, rating: 5, submittedAt: daysAgo(18) });
    await insertRating({ clientId: clientA, ticketId: openInWindow, templateId, rating: 3, submittedAt: daysAgo(9) });
    await insertRating({ clientId: clientA, ticketId: closedInWindow, templateId, rating: 1, submittedAt: daysAgo(200) });
    await insertRating({ clientId: clientB, ticketId: bTicket, templateId, rating: 2, submittedAt: daysAgo(11) });
    // A 1 on the hidden board's ticket: in the MSP's average, out of the
    // client's, because the ticket it rates is not theirs to see.
    await insertRating({
      clientId: clientA, ticketId: hiddenBoardTicket, templateId, rating: 1, submittedAt: daysAgo(5),
    });

    // A portal user on client A, with the real role rows the portal billing
    // check reads (it queries role_permissions directly, not hasPermission).
    portalContactId = randomUUID();
    await scoped().table('contacts').insert({
      tenant: tenantId,
      contact_name_id: portalContactId,
      full_name: 'Portal Reader',
      client_id: clientA,
      email: `css-portal-${randomUUID().slice(0, 8)}@example.com`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    portalUserId = await createUser(db, tenantId, {
      email: `css-portal-user-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Portal',
      last_name: 'Reader',
      user_type: 'client',
      contact_id: portalContactId,
    });

    const portalRoleId = randomUUID();
    await scoped().table('roles').insert({
      tenant: tenantId, role_id: portalRoleId, role_name: 'Summary Portal Reader',
      description: 'Seeded', msp: false, client: true,
    });
    await scoped().table('user_roles').insert({ tenant: tenantId, user_id: portalUserId, role_id: portalRoleId });
    const billingPermissionId = randomUUID();
    await scoped().table('permissions').insert({
      tenant: tenantId, permission_id: billingPermissionId,
      resource: 'billing', action: 'read', msp: false, client: true,
    });
    await scoped().table('role_permissions').insert({
      tenant: tenantId, role_id: portalRoleId, permission_id: billingPermissionId,
    });

    ({ getClientServiceSummaryReport } = await import('@alga-psa/reporting/actions/clientServiceSummaryActions'));
    ({ getClientPortalServiceSummary } = await import(
      '@alga-psa/client-portal/actions/client-portal-actions/client-service-summary'
    ));
    ({ getTicketWorkloadReport } = await import('@alga-psa/reporting/actions/helpdeskReportActions'));
    ({ getProjectHoursReport } = await import('@alga-psa/reporting/actions/projectReportActions'));
    ({ getDeferredRevenueReport } = await import(
      '@alga-psa/reporting/actions/report-actions/getDeferredRevenueReport'
    ));
    ({ executeReport } = await import('@alga-psa/reporting/lib/reports/actions/executeReport'));
  }, 240_000);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  }, 60_000);

  async function assignGrants(grants: string[]) {
    const isPortal = mockCurrentUser.user_type === 'client';
    const roleId = randomUUID();
    await scoped().table('roles').insert({ tenant: tenantId, role_id: roleId, role_name: `Summary-${roleId}`, msp: !isPortal, client: isPortal });
    await scoped().table('user_roles').where('user_id', mockCurrentUser.user_id).delete();
    await scoped().table('user_roles').insert({ tenant: tenantId, user_id: mockCurrentUser.user_id, role_id: roleId });
    for (const grant of grants) {
      const [resource, action] = grant.split(':');
      // reports remains internal-only even in this seeded integration fixture.
      if (isPortal && resource === 'reports') continue;
      let permission = await scoped().table('permissions').where({ resource, action, msp: !isPortal, client: isPortal }).first();
      if (!permission) {
        const permissionId = randomUUID();
        await scoped().table('permissions').insert({ tenant: tenantId, permission_id: permissionId, resource, action, msp: !isPortal, client: isPortal });
        permission = { permission_id: permissionId };
      }
      await scoped().table('role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: permission.permission_id });
    }
  }

  async function asMsp(permissions = ['reports:read', 'client:read', 'ticket:read', 'billing:read', 'project:read']): Promise<void> {
    mockCurrentUser = { user_id: internalUserId, tenant: tenantId, user_type: 'internal', roles: [] };
    await assignGrants(permissions);
  }

  async function asPortalUser(permissions: string[] = ['service_summary_report:read', 'ticket:read', 'project:read', 'billing:read']): Promise<void> {
    mockCurrentUser = {
      user_id: portalUserId,
      tenant: tenantId,
      user_type: 'client',
      contact_id: portalContactId,
      roles: [],
    };
    await assignGrants(permissions);
  }

  async function setServiceSummaryEnabled(enabled: boolean): Promise<void> {
    const now = new Date();
    const settings = { clientPortal: { serviceSummaryEnabled: enabled } };
    await scoped().table('tenant_settings')
      .insert({ tenant: tenantId, settings: JSON.stringify(settings), updated_at: now })
      .onConflict('tenant')
      .merge({ settings: JSON.stringify(settings), updated_at: now });
  }

  async function readBalance(clientId: string) {
    const { getRemainingBucketUnits } = await import('@alga-psa/reporting/actions/report-actions/getRemainingBucketUnits');
    return getRemainingBucketUnits({ clientId, currentDate: windowTo });
  }

  describe('seeded authorization gates', () => {
    // F025 / T012: remaining bucket units require billing:read rather than client:read alone.
    it('requires billing:read for client record bucket balances', async () => {
      await asMsp(['client:read']);
      expect(await readBalance(clientA)).toHaveProperty('permissionError');
      await asMsp(['client:read', 'billing:read']);
      const balances = await readBalance(clientA);
      expect(balances).toEqual(expect.arrayContaining([
        expect.objectContaining({ remaining_minutes: expect.any(Number) }),
      ]));
    });

    it.each([
      ['billing:read', ['hours', 'buckets']],
      ['project:read', ['projects']],
      ['ticket:read', ['tickets', 'sla']],
    ])('omits source data without %s', async (missing, sections) => {
      await asMsp(['reports:read', 'client:read', 'ticket:read', 'billing:read', 'project:read'].filter(p => p !== missing));
      const report = await getClientServiceSummaryReport(clientA, RANGE);
      for (const section of sections) {
        expect(report[section]).toBeNull();
        expect(report.omittedSections).toContainEqual({ section, reason: 'permission' });
      }
    });

    it('requires the chosen client read permission', async () => {
      await asMsp(['reports:read', 'ticket:read']);
      expect((await getClientServiceSummaryReport(clientA, RANGE)).permissionError).toContain('Cannot read clients');
    });

    it('refuses both actions and the client tab below the paid tier', async () => {
      deniedTierTenant = tenantId;
      try {
        await asMsp();
        expect((await getClientServiceSummaryReport(clientA, RANGE)).actionError).toContain('Pro');
        const { hasClientServiceSummaryAccess } = await import('@alga-psa/reporting/actions/clientServiceSummaryActions');
        expect(await hasClientServiceSummaryAccess(clientA)).toBe(false);
        await asPortalUser();
        await setServiceSummaryEnabled(true);
        expect((await getClientPortalServiceSummary(RANGE)).permissionError).toBeTruthy();
      } finally { deniedTierTenant = null; }
    });

    it('omits client-wide detail and aggregates for assigned-only ticket and project readers', async () => {
      await asMsp();
      const { createAuthorizationBundle, upsertBundleRule, publishBundleRevision, createBundleAssignment } =
        await import('@alga-psa/authorization/bundles/service');
      const actor = { tenant: tenantId, actorUserId: internalUserId };
      const bundle = await createAuthorizationBundle(db, { ...actor, name: `Assigned work ${randomUUID()}` });
      for (const resourceType of ['ticket', 'project']) {
        await upsertBundleRule(db, { ...actor, bundleId: bundle.bundleId, revisionId: bundle.revisionId,
          resourceType, action: 'read', templateKey: 'own_or_assigned', config: {} });
      }
      await publishBundleRevision(db as any, { ...actor, bundleId: bundle.bundleId, revisionId: bundle.revisionId });
      await createBundleAssignment(db, { ...actor, bundleId: bundle.bundleId, targetType: 'user', targetId: internalUserId });
      try {
        const report = await getClientServiceSummaryReport(clientA, RANGE);
        for (const section of ['tickets', 'sla', 'csat', 'projects']) {
          expect(report[section]).toBeNull();
          expect(report.omittedSections).toContainEqual({ section, reason: 'scope' });
        }
      } finally {
        await scoped().table('authorization_bundle_assignments').where('bundle_id', bundle.bundleId).delete();
      }
    });

    it('narrows the report, picker and client tab to the assigned portfolio', async () => {
      await asMsp();
      const { createAuthorizationBundle, upsertBundleRule, publishBundleRevision, createBundleAssignment } = await import('@alga-psa/authorization/bundles/service');
      const actor = { tenant: tenantId, actorUserId: internalUserId };
      const bundle = await createAuthorizationBundle(db, { ...actor, name: `Summary portfolio ${randomUUID()}` });
      await upsertBundleRule(db, { ...actor, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read', templateKey: 'client_portfolio', config: {} });
      await publishBundleRevision(db as any, { ...actor, bundleId: bundle.bundleId, revisionId: bundle.revisionId });
      await scoped().table('user_client_portfolios').insert({ tenant: tenantId, user_id: internalUserId, client_id: clientB });
      await createBundleAssignment(db, { ...actor, bundleId: bundle.bundleId, targetType: 'user', targetId: internalUserId });
      try {
        expect(await readBalance(clientA)).toMatchObject({ permissionError: 'You do not have access to this client.' });
        expect((await getClientServiceSummaryReport(clientA, RANGE)).permissionError).toBe('You do not have access to this client.');
        const { hasClientServiceSummaryAccess } = await import('@alga-psa/reporting/actions/clientServiceSummaryActions');
        expect(await hasClientServiceSummaryAccess(clientA)).toBe(false);
        expect(await hasClientServiceSummaryAccess(clientB)).toBe(true);
        const { searchClientsForPicker } = await import('@alga-psa/clients/actions/clientPickerActions');
        const picker = await searchClientsForPicker({});
        expect(picker.clients.map((client: any) => client.client_id)).toEqual([clientB]);
      } finally {
        await scoped().table('authorization_bundle_assignments').where('bundle_id', bundle.bundleId).delete();
        await scoped().table('user_client_portfolios').where('user_id', internalUserId).delete();
      }
    });

    it('hides ticket-derived CSAT and project data for a contact-scoped group', async () => {
      await asPortalUser();
      await setServiceSummaryEnabled(true);
      const groupId = randomUUID();
      await scoped().table('client_portal_visibility_groups').insert({ tenant: tenantId, group_id: groupId, client_id: clientA, name: 'Summary contact scope', ticket_scope: 'contact', project_scope: 'contact' });
      await scoped().table('contacts').where('contact_name_id', portalContactId).update({ is_client_admin: false });
      await setContactGroups(db, tenantId, portalContactId, groupId);
      try {
        const report = await getClientPortalServiceSummary(RANGE);
        for (const section of ['tickets', 'sla', 'csat', 'projects']) {
          expect(report[section]).toBeNull();
          expect(report.omittedSections).toContainEqual({ section, reason: 'scope' });
        }
      } finally {
        await setContactGroups(db, tenantId, portalContactId);
        await scoped().table('client_portal_visibility_groups').where('group_id', groupId).delete();
      }
    });

    it('omits the ticket sections for a contact with own tickets on only some boards', async () => {
      await asPortalUser();
      await setServiceSummaryEnabled(true);
      const [wholeClient, ownTickets] = [randomUUID(), randomUUID()];
      const hiddenBoards = await scoped().table('boards').where('client_portal_visible', false).pluck('board_id');
      const [boardA, boardB] = await scoped().table('boards').pluck('board_id');
      await scoped().table('client_portal_visibility_groups').insert([
        { tenant: tenantId, group_id: wholeClient, client_id: clientA, name: 'Summary all tickets', ticket_scope: 'client' },
        { tenant: tenantId, group_id: ownTickets, client_id: clientA, name: 'Summary own tickets', ticket_scope: 'contact' },
      ]);
      await scoped().table('client_portal_visibility_group_boards').insert([
        { tenant: tenantId, group_id: wholeClient, board_id: boardA },
        { tenant: tenantId, group_id: ownTickets, board_id: boardB },
      ]);
      await scoped().table('boards').update({ client_portal_visible: true });
      await scoped().table('contacts').where('contact_name_id', portalContactId).update({ is_client_admin: false });
      try {
        await setContactGroups(db, tenantId, portalContactId, wholeClient, ownTickets);
        const mixed = await getClientPortalServiceSummary(RANGE);
        for (const section of ['tickets', 'sla', 'csat']) {
          expect(mixed[section]).toBeNull();
          expect(mixed.omittedSections).toContainEqual({ section, reason: 'scope' });
        }
        await setContactGroups(db, tenantId, portalContactId, wholeClient);
        expect((await getClientPortalServiceSummary(RANGE)).tickets).not.toBeNull();
      } finally {
        await scoped().table('client_portal_visibility_group_boards').whereIn('group_id', [wholeClient, ownTickets]).delete();
        await scoped().table('client_portal_visibility_groups').whereIn('group_id', [wholeClient, ownTickets]).delete();
        await scoped().table('boards').whereIn('board_id', hiddenBoards).update({ client_portal_visible: false });
      }
    });
  });

  describe('historical and numeric regressions', () => {
    async function withReportTransaction(check: (trx: Knex.Transaction, report: () => Promise<any>) => Promise<void>) {
      const trx = await db.transaction();
      try {
        const { buildClientServiceSummary } = await import('@alga-psa/reporting/actions/report-actions/clientServiceSummary');
        const { resolveReportRange } = await import('@alga-psa/reporting/actions/reportRange');
        const report = () => buildClientServiceSummary(trx, tenantId, clientA, resolveReportRange(RANGE), 'UTC', {
          sections: ['tickets', 'hours', 'sla', 'csat', 'buckets', 'projects'], omitted: [], detail: true,
        });
        await check(trx, report);
      } finally { await trx.rollback(); }
    }

    it.each([true, false])('excludes moved tickets from all portal survey aggregates (all boards visible: %s)', async (allBoards) => {
      await asPortalUser();
      await setServiceSummaryEnabled(true);
      await withReportTransaction(async (trx) => {
        const tables = tenantDb(trx, tenantId);
        if (allBoards) await tables.table('boards').update({ client_portal_visible: true });
        mockDb = trx;
        try {
          const before = await getClientPortalServiceSummary(RANGE);
          expect(before.csat.responseCount).toBe(allBoards ? 3 : 2);
          await tables.table('tickets').where('client_id', clientA).update({ client_id: clientB });
          expect((await getClientPortalServiceSummary(RANGE)).csat).toEqual({
            periodAverage: null, responseCount: 0, responseRate: null, allTimeAverage: null,
          });
        } finally { mockDb = db; }
      });
    });

    it.each(['no project permission', 'contact-scoped projects'])(
      'keeps project surveys out of portal CSAT with all boards visible and %s', async (scope) => {
        await asPortalUser(scope === 'no project permission'
          ? ['service_summary_report:read', 'ticket:read']
          : ['service_summary_report:read', 'ticket:read', 'project:read']);
        await setServiceSummaryEnabled(true);
        await withReportTransaction(async (trx, report) => {
          const tables = tenantDb(trx, tenantId);
          await tables.table('boards').update({ client_portal_visible: true });
          if (scope === 'contact-scoped projects') {
            const groupId = randomUUID();
            await tables.table('client_portal_visibility_groups').insert({
              tenant: tenantId, group_id: groupId, client_id: clientA,
              name: 'Ticket-wide project-restricted summary', ticket_scope: 'client', project_scope: 'contact',
            });
            await tables.table('contacts').where('contact_name_id', portalContactId).update({ is_client_admin: false });
            await setContactGroups(trx, tenantId, portalContactId, groupId);
            const boards = await tables.table('boards').select('board_id');
            await tables.table('client_portal_visibility_group_boards').insert(boards.map((board: any) => ({
              tenant: tenantId, group_id: groupId, board_id: board.board_id,
            })));
          }
          const { getClientContactVisibilityContext } = await import('@alga-psa/authorization/portal/visibility.server');
          const visibility = await getClientContactVisibilityContext(trx, tenantId, portalContactId);
          if (scope === 'no project permission') expect(visibility.visibleBoardIds).toBeNull();
          else expect(visibility.visibleBoardIds?.length).toBeGreaterThan(0);
          mockDb = trx;
          try {
            const before = await getClientPortalServiceSummary(RANGE);
            const mspBefore = await report();
            const project = await tables.table('projects').where('client_id', clientA).first();
            const response = await tables.table('survey_responses').where('client_id', clientA).first();
            const invitation = await tables.table('survey_invitations').where('client_id', clientA).first();
            const submittedAt = daysAgo(3);
            await tables.table('survey_responses').insert({
              ...response, response_id: randomUUID(), survey_token_hash: randomUUID(),
              ticket_id: null, project_id: project.project_id, rating: 1, submitted_at: submittedAt,
            });
            await tables.table('survey_invitations').insert({
              ...invitation, invitation_id: randomUUID(), survey_token_hash: randomUUID(),
              ticket_id: null, project_id: project.project_id, sent_at: submittedAt, responded_at: submittedAt,
            });
            const portal = await getClientPortalServiceSummary(RANGE);
            expect(portal.csat).not.toBeNull();
            expect(portal.csat).toEqual(before.csat);
            expect(portal.projects).toBeNull();
            expect((await report()).csat.responseCount).toBe(mspBefore.csat.responseCount + 1);
          } finally { mockDb = db; }
        });
      },
    );

    it('uses the sent-in-period invitation cohort for response rate, not late replies', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const invitation = await tables.table('survey_invitations').where('client_id', clientA).first();
        const response = await tables.table('survey_responses').where('client_id', clientA).first();
        await tables.table('survey_invitations').where('client_id', clientA).delete();
        await tables.table('survey_responses').where('client_id', clientA).delete();
        for (let i = 0; i < 2; i++) {
          await tables.table('survey_invitations').insert({
            ...invitation, invitation_id: randomUUID(), survey_token_hash: randomUUID(),
            sent_at: daysAgo(60), responded: true, responded_at: daysAgo(3),
          });
          await tables.table('survey_responses').insert({
            ...response, response_id: randomUUID(), survey_token_hash: randomUUID(), submitted_at: daysAgo(3),
          });
        }
        const invitationId = randomUUID();
        await tables.table('survey_invitations').insert({
          ...invitation, invitation_id: invitationId, survey_token_hash: randomUUID(),
          sent_at: daysAgo(5), responded: false, responded_at: null,
        });
        expect((await report()).csat).toMatchObject({ responseCount: 2, responseRate: 0 });
        // An answer after the window must not rewrite that period's rate.
        await tables.table('survey_invitations').where('invitation_id', invitationId)
          .update({ responded: true, responded_at: new Date() });
        expect((await report()).csat.responseRate).toBe(0);
        await tables.table('survey_invitations').where('invitation_id', invitationId)
          .update({ responded_at: daysAgo(2) });
        expect((await report()).csat.responseRate).toBe(100);
        await tables.table('survey_invitations').where('client_id', clientA).delete();
        expect((await report()).csat).toMatchObject({ responseCount: 2, responseRate: null });
      });
    });

    it('uses the tenant day for the portal balance card independently of test order', async () => {
      await asPortalUser();
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        await tables.table('tenant_settings').insert({ tenant: tenantId, settings: JSON.stringify({ timezone: 'America/New_York' }) })
          .onConflict('tenant').merge();
        await tables.table('client_contracts').where('client_id', clientA).update({ start_date: '2026-12-01', end_date: '2026-12-31' });
        await tables.table('bucket_usage').where('client_id', clientA).update({ period_start: '2026-12-01', period_end: '2026-12-31' });
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2027-01-01T02:00:00Z'));
        mockDb = trx;
        try {
          const { getClientBucketUsage } = await import('@alga-psa/client-portal/actions/client-portal-actions/client-billing-metrics');
          const card = await getClientBucketUsage();
          expect(Array.isArray(card)).toBe(true);
          expect(card).toHaveLength(1);
          expect(card[0]).toMatchObject({ hours_used: 3, hours_remaining: 8, period_end: '2026-12-31' });
        } finally { vi.useRealTimers(); mockDb = db; }
      });
    });

    it('counts nonbillable MSP time and excludes operational client IT time', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const before = (await report()).hours;
        const entry = await tables.table('time_entries').whereNull('service_id').first();
        expect(before.byService.find((row: any) => !row.serviceId).hours).toBe(0.5);
        await tables.table('time_entries').insert({
          ...entry, entry_id: randomUUID(), billing_mode: 'operational', billable_duration: 0,
        });
        expect((await report()).hours).toEqual(before);
      });
    });

    it('counts the same final local day on the billing card and summary across DST', async () => {
      await asPortalUser();
      await setServiceSummaryEnabled(true);
      await withReportTransaction(async (trx) => {
        const tables = tenantDb(trx, tenantId);
        await tables.table('users').where('user_id', portalUserId).update({ timezone: 'America/New_York' });
        const ticket = await tables.table('tickets').where('client_id', clientA).first();
        await tables.table('time_entries').delete();
        for (const instant of ['2026-03-08T04:59Z', '2026-03-08T16:00Z', '2026-03-09T03:00Z', '2026-03-09T04:00Z']) {
          const start = new Date(instant);
          await tables.table('time_entries').insert({
            tenant: tenantId, entry_id: randomUUID(), user_id: internalUserId, work_item_type: 'ticket',
            work_item_id: ticket.ticket_id, service_id: serviceId, billable_duration: 60,
            start_time: start, end_time: new Date(start.getTime() + 3600000), work_date: dayOf(start), work_timezone: 'UTC',
          });
        }
        mockDb = trx;
        try {
          const { getClientHoursByService } = await import('@alga-psa/client-portal/actions/client-portal-actions/client-billing-metrics');
          const day = '2026-03-08';
          const card = await getClientHoursByService({ startDate: day, endDate: day, groupByServiceType: false });
          expect(card).toEqual([expect.objectContaining({ total_duration: 120 })]);
          const summary = await getClientPortalServiceSummary({ from: day, to: day });
          expect(summary.hours).toMatchObject({ totalHours: 2, billableHours: 2 });
        } finally { mockDb = db; }
      });
    });

    it('excludes next-midnight tickets, hours, ratings and invitations consistently', async () => {
      await withReportTransaction(async (trx, report) => {
        const before = await report();
        const end = new Date(`${windowTo}T00:00:00Z`);
        end.setUTCDate(end.getUTCDate() + 1);
        const tables = tenantDb(trx, tenantId);
        const ticket = await tables.table('tickets').where({ client_id: clientA }).whereNotNull('sla_policy_id').first();
        await tables.table('tickets').insert({ ...ticket, ticket_id: randomUUID(), ticket_number: `BOUND-${randomUUID()}`, entered_at: end, closed_at: end });
        const entry = await tables.table('time_entries').where({ work_item_id: ticket.ticket_id }).first();
        await tables.table('time_entries').insert({ ...entry, entry_id: randomUUID(), start_time: end, end_time: new Date(end.getTime() + 3600000), billable_duration: 60 });
        const response = await tables.table('survey_responses').where({ client_id: clientA }).first();
        await tables.table('survey_responses').insert({ ...response, response_id: randomUUID(), survey_token_hash: randomUUID(), submitted_at: end });
        const invitation = await tables.table('survey_invitations').where({ client_id: clientA }).first();
        await tables.table('survey_invitations').insert({ ...invitation, invitation_id: randomUUID(), survey_token_hash: randomUUID(), sent_at: end });
        const after = await report();
        for (const section of ['tickets', 'hours', 'sla']) expect(after[section]).toEqual(before[section]);
        expect(after.csat).toMatchObject({ periodAverage: before.csat.periodAverage, responseCount: before.csat.responseCount, responseRate: before.csat.responseRate });
      });
    });

    it('preserves empty CSAT and normalizes stored three-, five- and ten-point scales', async () => {
      await withReportTransaction(async (trx, report) => {
        const responses = tenantDb(trx, tenantId).table('survey_responses').where({ client_id: clientA });
        const rows = await responses.clone().select('response_id');
        for (let i = 0; i < rows.length; i++) {
          const scale = [3, 5, 10][i % 3];
          await responses.clone().where('response_id', rows[i].response_id).update({ rating: scale, rating_scale: scale });
        }
        expect((await report()).csat).toMatchObject({ periodAverage: 5, allTimeAverage: 5 });
        const { default: analytics } = await import('../../../../packages/surveys/src/services/SurveyAnalyticsService');
        const card = await analytics.getClientSummary(trx, tenantId, clientA);
        expect(card?.averageRating).toBe(5);
        expect(card?.trend.map(point => point.averageRating)).toEqual(card?.trend.map(() => 5));
        const filters = { clientId: clientA };
        expect((await analytics.getDashboardMetrics(trx, tenantId, filters)).averageRating).toBe(5);
        const trend = await analytics.getResponseTrend(trx, tenantId, filters);
        expect(trend.length).toBeGreaterThan(0);
        expect(trend.every(point => point.averageRating === 5)).toBe(true);
        await responses.clone().delete();
        expect((await report()).csat).toMatchObject({ periodAverage: null, allTimeAverage: null, responseCount: 0 });
      });
    });

    it('retains past closures and end-state after a later reopen clears closed_at', async () => {
      await withReportTransaction(async (trx, report) => {
        const before = await report();
        const tables = tenantDb(trx, tenantId);
        const closed = await tables.table('tickets').where({ client_id: clientA }).where('closed_at', '>=', windowFrom).first();
        const open = await tables.table('tickets').where({ client_id: clientA }).whereNull('closed_at').first();
        const closedStatus = await tables.table('statuses').where({ is_closed: true, status_type: 'ticket' }).first();
        await tables.table('ticket_audit_logs').insert([
          { tenant: tenantId, audit_id: randomUUID(), ticket_id: closed.ticket_id, event_type: 'TICKET_UPDATED', entity_type: 'ticket', actor_type: 'user', source: 'ui', occurred_at: closed.closed_at,
            changes: JSON.stringify({ status_id: { old: open.status_id, new: closedStatus.status_id } }) },
          { tenant: tenantId, audit_id: randomUUID(), ticket_id: closed.ticket_id, event_type: 'TICKET_UPDATED', entity_type: 'ticket', actor_type: 'user', source: 'ui', occurred_at: new Date(),
            changes: JSON.stringify({ status_id: { old: closedStatus.status_id, new: open.status_id } }) },
        ]);
        await tables.table('tickets').where('ticket_id', closed.ticket_id).update({ closed_at: null, status_id: open.status_id });
        const after = await report();
        expect(after.tickets.closedInPeriod).toBe(before.tickets.closedInPeriod);
        expect(after.tickets.openAtPeriodEnd).toBe(before.tickets.openAtPeriodEnd);
      });
    });

    it('reports period allocations from expired purchases without including other clients or later usage', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const blockId = randomUUID();
        await tables.table('hour_blocks').insert([
          { tenant: tenantId, block_id: blockId, client_id: clientA, service_id: serviceId, total_minutes: 600, remaining_minutes: 0, hourly_rate: 10000, status: 'expired', purchased_at: daysAgo(50), expiration_date: windowTo },
          { tenant: tenantId, block_id: randomUUID(), client_id: clientB, service_id: serviceId, total_minutes: 6000, remaining_minutes: 1200, hourly_rate: 10000, status: 'active', purchased_at: daysAgo(50) },
        ]);
        const entries = await tables.table('time_entries').orderBy('start_time').limit(3);
        for (const [index, at] of [daysAgo(40), daysAgo(5), new Date()].entries()) {
          await tables.table('time_entries').where('entry_id', entries[index].entry_id).update({ start_time: at, end_time: new Date(at.getTime() + 3600000) });
          await tables.table('hour_block_time_allocations').insert({ tenant: tenantId, allocation_id: randomUUID(), block_id: blockId, time_entry_id: entries[index].entry_id, minutes: [120, 180, 300][index] });
        }
        const summary = await report();
        expect(summary.buckets).toHaveLength(2);
        expect(summary.buckets.find((row: any) => row.bucketKey === `block:${blockId}`)).toMatchObject({ purchasedHours: 10, usedHours: 3, remainingHours: 5, rolloverHours: 0 });
        await tables.table('hour_block_audit').insert([
          { tenant: tenantId, audit_id: randomUUID(), block_id: blockId, type: 'adjustment', minutes_delta: -900, metadata: { previous_remaining_minutes: 300 }, created_at: daysAgo(3) },
          { tenant: tenantId, audit_id: randomUUID(), block_id: blockId, type: 'adjustment', minutes_delta: 60, metadata: { previous_remaining_minutes: 0 }, created_at: daysAgo(2) },
          { tenant: tenantId, audit_id: randomUUID(), block_id: blockId, type: 'adjustment', minutes_delta: 600, metadata: { previous_remaining_minutes: 60 }, created_at: new Date() },
        ]);
        // Apply the writer's clamped debit, and exclude adjustments after the window.
        expect((await report()).buckets.find((row: any) => row.bucketKey === `block:${blockId}`))
          .toMatchObject({ usedHours: 3, remainingHours: 1 });
      });
    });

    it('counts completions independently of deadlines, current status and archived state', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const closed = await tables.table('projects').where('project_name', 'Emerald Rollout').first();
        const open = await tables.table('projects').where('project_name', 'Yellow Brick Road').first();
        expect((await report()).projects.completedInPeriod).toBe(1);
        const { ProjectModel } = await import('@alga-psa/projects/models');
        const { project_id: _sourceId, ...copy } = closed;
        const clone = await ProjectModel.create(trx, tenantId, { ...copy, project_number: `CLONE-${closed.project_id.slice(0, 8)}`, wbs_code: `CLONE-${closed.project_id.slice(0, 8)}`, status: open.status });
        expect((await tables.table('projects').where('project_id', clone.project_id).first()).completion_timestamps).toEqual([]);
        await ProjectModel.update(trx, tenantId, closed.project_id, { status: open.status, end_date: dayOf(daysAgo(90)), is_inactive: true });
        expect((await report()).projects.completedInPeriod).toBe(1);
        await ProjectModel.update(trx, tenantId, open.project_id, { status: closed.status, end_date: windowTo });
        const after = await report();
        expect(after.projects.completedInPeriod).toBe(1); // today's closure is outside RANGE
        const changed = await tables.table('projects').where('project_id', open.project_id).first();
        expect(changed.completion_timestamps).toHaveLength(1);
        await ProjectModel.update(trx, tenantId, open.project_id, { status: open.status });
        await ProjectModel.update(trx, tenantId, open.project_id, { status: closed.status });
        expect((await tables.table('projects').where('project_id', open.project_id).first()).completion_timestamps).toHaveLength(2);
      });
    });

    it('backfills only retained completion events, deduplicated and isolated by tenant and project', async () => {
      await withReportTransaction(async (trx, report) => {
        const { createRequire } = await import('node:module');
        const migration = createRequire(import.meta.url)('../../../migrations/20261217130100_track_project_completions.cjs');
        const tables = tenantDb(trx, tenantId);
        const closed = await tables.table('projects').where('project_name', 'Emerald Rollout').first();
        const open = await tables.table('projects').where('project_name', 'Yellow Brick Road').first();
        await migration.down(trx);
        const payload = { projectId: closed.project_id, previousStatus: open.status, newStatus: closed.status, changedAt: daysAgo(12).toISOString() };
        await tables.table('workflow_runtime_events').insert([
          { tenant: tenantId, event_id: randomUUID(), event_name: 'PROJECT_STATUS_CHANGED', payload },
          { tenant: tenantId, event_id: randomUUID(), event_name: 'PROJECT_STATUS_CHANGED', payload },
          { tenant: tenantId, event_id: randomUUID(), event_name: 'PROJECT_STATUS_CHANGED', payload: { ...payload, projectId: open.project_id, previousStatus: closed.status, newStatus: open.status } },
        ]);
        // Force a second backfill batch, keeping those projects outside the report.
        const batch = Array.from({ length: 501 }, (_, index) => ({
          tenant: tenantId, project_id: randomUUID(), client_id: clientB, status: closed.status,
          project_name: `Recovery ${index}`, project_number: `REC-${index}`, wbs_code: `REC-${index}`,
          start_date: windowFrom, is_inactive: false,
        }));
        await tables.table('projects').insert(batch);
        await tables.table('workflow_runtime_events').insert(batch.map(project => ({
          tenant: tenantId, event_id: randomUUID(), event_name: 'PROJECT_STATUS_CHANGED',
          payload: { ...payload, projectId: project.project_id },
        })));
        await migration.up(trx);
        const recovered = await tables.table('projects').whereIn('project_id', batch.map(row => row.project_id))
          .whereRaw('cardinality(completion_timestamps) = 1').select('project_id');
        expect(recovered).toHaveLength(batch.length);
        expect((await report()).projects.completedInPeriod).toBe(1);
        expect((await tables.table('projects').where('project_id', closed.project_id).first()).completion_timestamps).toHaveLength(1);
        expect((await tables.table('projects').where('project_id', open.project_id).first()).completion_timestamps).toEqual([]);
        // A legacy closed project with a deadline, but no retained event, has no invented completion.
        expect((await tables.table('projects').where('project_name', 'Munchkin handover').first()).completion_timestamps).toEqual([]);
      });
    });

    it('uses retained totals and marks unrecoverable partial usage as unknown', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        await tables.table('usage_tracking').where('client_id', clientA).delete();
        const ledger = () => tables.table('bucket_usage').where('client_id', clientA);
        expect((await report()).buckets[0]).toMatchObject({ usedHours: null, remainingHours: null });
        await ledger().update({ period_end: windowTo });
        expect((await report()).buckets[0]).toMatchObject({ usedHours: null, remainingHours: 8 });
        await ledger().update({ period_start: windowFrom });
        await tables.table('contract_line_buckets').update({ bucket_name: null });
        expect((await report()).buckets[0]).toMatchObject({
          label: 'Summary block - Remote support', serviceName: 'Remote support',
          purchasedHours: 10, usedHours: 3, rolloverHours: 1, remainingHours: 8,
        });
        const { queryClientBucketUsage } = await import('@alga-psa/reporting/lib/clientMetrics/clientBucketUsage');
        expect(await queryClientBucketUsage(trx, tenantId, clientA, windowTo))
          .toEqual([expect.objectContaining({ hours_used: 3, hours_remaining: 8 })]);
      });
    });

    it.each([null, '2026-02-28'])('retains unused months before deactivation with end date %s', async (endDate) => {
      await withReportTransaction(async (trx) => {
        const tables = tenantDb(trx, tenantId);
        await tables.table('bucket_usage').where('client_id', clientA).delete();
        await tables.table('usage_tracking').where('client_id', clientA).delete();
        await tables.table('contracts').update({ status: 'active' });
        await tables.table('contract_lines').update({ cadence_owner: 'contract' });
        await tables.table('client_contracts').where('client_id', clientA).update({
          start_date: '2026-01-01', end_date: endDate, is_active: false,
          updated_at: endDate ? '2026-03-15' : '2026-02-28',
        });
        const { buildClientServiceSummary } = await import('@alga-psa/reporting/actions/report-actions/clientServiceSummary');
        const { resolveReportRange } = await import('@alga-psa/reporting/actions/reportRange');
        const summary = await buildClientServiceSummary(trx, tenantId, clientA,
          resolveReportRange({ from: '2026-01-01', to: '2026-03-31' }), 'UTC',
          { sections: ['buckets'], omitted: [], detail: true });
        expect(summary.buckets).toEqual(['2026-01-01', '2026-02-01'].map(periodStart => expect.objectContaining({
          periodStart, purchasedHours: 10, usedHours: 0, remainingHours: 10,
        })));
        expect(await tables.table('bucket_usage').where('client_id', clientA)).toEqual([]);
      });
    });

    it('includes configured allowances before their first usage row without writing a ledger', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        await tables.table('bucket_usage').where('client_id', clientA).delete();
        await tables.table('usage_tracking').where('client_id', clientA).delete();
        await tables.table('time_entries').update({ billable_duration: 0 });
        const summary = await report();
        expect(summary.buckets.length).toBeGreaterThan(0);
        expect(new Set(summary.buckets.map((row: any) => row.bucketKey)).size).toBe(summary.buckets.length);
        for (const row of summary.buckets) {
          expect(row).toMatchObject({ label: 'Summary pool', purchasedHours: 10, usedHours: 0, remainingHours: 10, rolloverHours: 0 });
          expect(row.periodStart <= windowTo && row.periodEnd >= windowFrom).toBe(true);
        }
        expect(await tables.table('bucket_usage').where('client_id', clientA)).toEqual([]);
        // An inactive draft never purchased the allowance.
        await tables.table('client_contracts').where('client_id', clientA).update({ is_active: false });
        expect((await report()).buckets).toEqual([]);
      });
    });

    it('keeps ticket details and status totals complete beyond the old limits', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const ticket = await tables.table('tickets').where('client_id', clientA).first();
        const statuses = Array.from({ length: 11 }, (_, index) => ({
          tenant: tenantId, status_id: randomUUID(), board_id: ticket.board_id, name: `Queue ${index}`,
          is_closed: false, status_type: 'ticket', order_number: index + 2,
        }));
        await tables.table('statuses').insert(statuses);
        await tables.table('tickets').insert(Array.from({ length: 201 }, (_, index) => ({
          tenant: tenantId, client_id: clientA, ticket_id: randomUUID(), ticket_number: `DETAIL-${index}`,
          title: 'Service request', status_id: statuses[index % statuses.length].status_id,
          priority_id: ticket.priority_id, board_id: ticket.board_id, entered_at: daysAgo(4),
        })));
        const { tickets } = await report();
        expect(tickets.openedInPeriod).toBe(204);
        expect(tickets.rows).toHaveLength(tickets.openedInPeriod);
        expect(tickets.byStatus.reduce((sum: number, row: { count: number }) => sum + row.count, 0)).toBe(tickets.openedInPeriod);
      });
    });

    it('never reuses a shared pool ledger belonging to a different client', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const assignment = await tables.table('client_contracts').where('client_id', clientA).first();
        await tables.table('client_contracts').insert({
          tenant: tenantId, client_contract_id: randomUUID(), client_id: clientB,
          contract_id: assignment.contract_id, start_date: assignment.start_date, is_active: true,
        });
        const ledger = await tables.table('bucket_usage').where('client_id', clientA).first();
        await tables.table('bucket_usage').where('usage_id', ledger.usage_id)
          .update({ client_id: clientB, rolled_over_minutes: 300 });
        const summary = await report();
        expect(summary.buckets.length).toBeGreaterThan(0);
        for (const row of summary.buckets) {
          expect(row.bucketKey).not.toContain(ledger.usage_id);
          expect(row.rolloverHours).toBe(0);
          expect(row.remainingHours).toBeLessThanOrEqual(10);
        }
      });
    });

    it('counts only own interactions including work crossing into the next UTC allowance', async () => {
      await withReportTransaction(async (trx) => {
        const tables = tenantDb(trx, tenantId);
        const pool = await tables.table('bucket_usage').where('client_id', clientA).first();
        await tables.table('bucket_usage').where('usage_id', pool.usage_id)
          .update({ period_start: '2026-02-01', period_end: '2026-02-28', minutes_used: 60 });
        await tables.table('client_contracts').where('client_id', clientA).update({ start_date: '2026-01-01' });
        await tables.table('contract_lines').where('contract_line_id', pool.contract_line_id).update({ cadence_owner: 'contract' });
        const typeId = randomUUID();
        await tables.table('interaction_types').insert({ tenant: tenantId, type_id: typeId, type_name: 'Summary call' });
        for (const client of [clientA, clientB]) {
          const interactionId = randomUUID();
          await tables.table('interactions').insert({
            tenant: tenantId, interaction_id: interactionId, user_id: internalUserId,
            client_id: client, type_id: typeId, title: 'Support call', interaction_date: '2026-02-01',
          });
          await tables.table('time_entries').insert({
            tenant: tenantId, entry_id: randomUUID(), user_id: internalUserId, work_item_type: 'interaction',
            work_item_id: interactionId, service_id: serviceId, contract_line_id: pool.contract_line_id,
            start_time: '2026-02-01T02:00:00Z', end_time: '2026-02-01T03:00:00Z',
            work_date: '2026-02-01', work_timezone: 'UTC', billable_duration: 60,
          });
        }
        const { buildClientServiceSummary } = await import('@alga-psa/reporting/actions/report-actions/clientServiceSummary');
        const { resolveReportRange } = await import('@alga-psa/reporting/actions/reportRange');
        const summary = await buildClientServiceSummary(trx, tenantId, clientA,
          resolveReportRange({ from: '2026-01-31', to: '2026-01-31' }), 'America/New_York',
          { sections: ['buckets', 'hours'], omitted: [], detail: true });
        expect(summary.hours).toMatchObject({ totalHours: 1, billableHours: 1 });
        expect(summary.buckets).toHaveLength(2);
        expect(summary.buckets!.find(row => row.periodStart === '2026-02-01')?.usedHours).toBe(1);
      });
    });

    it('fills unused periods around retained usage without duplicating an allowance', async () => {
      await withReportTransaction(async (trx) => {
        const tables = tenantDb(trx, tenantId);
        const pool = await tables.table('bucket_usage').where('client_id', clientA).first();
        await tables.table('bucket_usage').where('usage_id', pool.usage_id).update({ period_start: '2026-02-01', period_end: '2026-02-28' });
        await tables.table('client_contracts').where('client_id', clientA).update({ start_date: '2026-01-01' });
        await tables.table('contract_lines').where('contract_line_id', pool.contract_line_id).update({ cadence_owner: 'contract' });
        const { buildClientServiceSummary } = await import('@alga-psa/reporting/actions/report-actions/clientServiceSummary');
        const { resolveReportRange } = await import('@alga-psa/reporting/actions/reportRange');
        const summary = await buildClientServiceSummary(trx, tenantId, clientA,
          resolveReportRange({ from: '2026-01-01', to: '2026-03-31' }), 'UTC',
          { sections: ['buckets'], omitted: [], detail: true });
        expect(summary.buckets).toHaveLength(3);
        expect(summary.buckets!.map(row => row.periodStart).sort()).toEqual(['2026-01-01', '2026-02-01', '2026-03-01']);
        expect(summary.buckets!.find(row => row.periodStart === '2026-02-01')!.rolloverHours).toBe(1);
        expect(await tables.table('bucket_usage').where('client_id', clientA)).toHaveLength(1);
      });
    });

    it('limits bucket draws to the selected interval even after the contract expires', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        const usage = await tables.table('usage_tracking').where('client_id', clientA).first();
        await tables.table('client_contracts').where('client_id', clientA).update({ is_active: false, end_date: windowTo });
        // The ledger includes draws before, during and after this report.
        await tables.table('bucket_usage').where('client_id', clientA).update({ minutes_used: 360 });
        await tables.table('usage_tracking').insert([
          { ...usage, usage_id: randomUUID(), usage_date: daysAgo(40), quantity: 60 },
          { ...usage, usage_id: randomUUID(), usage_date: new Date(), quantity: 120 },
          { ...usage, usage_id: randomUUID(), client_id: clientB, quantity: 900 },
        ]);
        expect((await report()).buckets[0]).toMatchObject({ purchasedHours: 10, usedHours: 3, rolloverHours: 1, remainingHours: 7 });
      });
    });

    it('includes the final bucket and assignment day without counting rollover as purchased', async () => {
      await withReportTransaction(async (trx, report) => {
        const tables = tenantDb(trx, tenantId);
        await tables.table('client_contracts').where({ client_id: clientA }).update({ end_date: windowTo });
        await tables.table('bucket_usage').where({ client_id: clientA }).update({ period_end: windowTo });
        const { queryClientBucketUsage } = await import('@alga-psa/reporting/lib/clientMetrics/clientBucketUsage');
        const pools = await queryClientBucketUsage(trx, tenantId, clientA, windowTo);
        expect(pools[0]).toMatchObject({ total_minutes: 600, rolled_over_minutes: 60, minutes_used: 180, remaining_minutes: 480 });
      });
    });
  });

  describe('MSP summary for one client and window', () => {
    it('reports the seeded ticket, SLA, hours, pool, project and rating figures', async () => {
      await asMsp();

      const report = await getClientServiceSummaryReport(clientA, RANGE);

      expect(report.permissionError).toBeUndefined();
      expect(report.actionError).toBeUndefined();
      expect(report.clientId).toBe(clientA);
      expect(report.period).toEqual({ from: windowFrom, to: windowTo });
      expect(report.includedSections).toEqual(['tickets', 'sla', 'hours', 'buckets', 'projects', 'csat']);
      expect(report.omittedSections).toEqual([]);

      // Three raised inside the window (one of them on the board the portal
      // does not expose, which the MSP still sees), one of those closed inside
      // it. Open when the window ended: the two still open from inside it, plus
      // the 90-day-old one that was never closed — the 200-day-old closed
      // ticket and the one closed inside the window are both out.
      expect(report.tickets.openedInPeriod).toBe(3);
      expect(report.tickets.closedInPeriod).toBe(1);
      expect(report.tickets.openAtPeriodEnd).toBe(3);
      expect(report.tickets.rows).toHaveLength(3);

      expect(report.sla.responseMet).toBe(2);
      expect(report.sla.responseMissed).toBe(1);
      expect(report.sla.resolutionMet).toBe(1);
      expect(report.sla.resolutionMissed).toBe(0);
      expect(report.sla.targetResponseMinutes).toBe(30);
      expect(report.sla.targetResolutionMinutes).toBe(240);

      // Ticket time 120 + 60 + 30 worked (90 + 60 billable) and 90 worked / 60
      // billable on a project task: 300 worked, 210 billable. The 30 minutes
      // carry no service, so they are their own unnamed line rather than
      // missing, and the project-task time lands on its service like any other.
      expect(report.hours.totalHours).toBe(5);
      expect(report.hours.billableHours).toBe(3.5);
      expect(report.hours.byService).toHaveLength(2);
      expect(report.hours.byService[0].serviceName).toBe('Remote support');
      expect(report.hours.byService[0].hours).toBe(4.5);
      expect(report.hours.byService[1].serviceId).toBe('');
      expect(report.hours.byService[1].serviceName).toBe('');
      expect(report.hours.byService[1].hours).toBe(0.5);

      // 600 bought + 60 rolled over, 180 used, 480 left.
      expect(report.buckets).toHaveLength(1);
      expect(report.buckets[0].label).toBe('Summary pool');
      expect(report.buckets[0].purchasedHours).toBe(10);
      expect(report.buckets[0].usedHours).toBe(3);
      expect(report.buckets[0].rolloverHours).toBe(1);
      expect(report.buckets[0].remainingHours).toBe(8);

      expect(report.projects.open).toBe(1);
      expect(report.projects.completedInPeriod).toBe(1);
      expect(report.projects.rows.map((row: any) => row.projectName).sort())
        .toEqual(['Emerald Rollout', 'Yellow Brick Road']);

      // 5, 3 and the hidden board's 1 inside the window; the 1 from 200 days
      // ago only moves all-time.
      expect(report.csat.periodAverage).toBe(3);
      expect(report.csat.responseCount).toBe(3);
      expect(report.csat.allTimeAverage).toBeCloseTo(2.5, 5);
    });

    it('never includes another client’s tickets, hours, pools, projects or ratings', async () => {
      await asMsp();

      const report = await getClientServiceSummaryReport(clientA, RANGE);
      const serialized = JSON.stringify(report);

      expect(serialized).not.toContain(clientB);
      expect(serialized).not.toContain('Winkie Country Migration');
      // Client B's 300 ticket minutes and 120 project-task minutes would have
      // shown up as 7 extra hours.
      expect(report.hours.totalHours).toBe(5);
      // And its rating of 2 would have pulled the period average off 3.
      expect(report.csat.periodAverage).toBe(3);

      const reportB = await getClientServiceSummaryReport(clientB, RANGE);
      expect(reportB.clientId).toBe(clientB);
      expect(reportB.tickets.openedInPeriod).toBe(1);
      // 300 on its ticket plus 120 on its project task.
      expect(reportB.hours.totalHours).toBe(7);
      expect(reportB.buckets).toEqual([]);
      expect(reportB.projects.rows.map((row: any) => row.projectName)).toEqual(['Winkie Country Migration']);
    });

    it('counts hours logged against project tasks, not only against tickets', async () => {
      await asMsp();

      const report = await getClientServiceSummaryReport(clientA, RANGE);

      const project = report.projects.rows.find((row: any) => row.projectName === 'Yellow Brick Road');
      expect(project).toBeTruthy();
      // The Projects table rolls these 90 minutes up from the same time entry.
      expect(project.actualHours).toBe(1.5);
      // So the headline is the 3.5 hours of ticket time plus that project work.
      // Counting ticket time alone made the printed page contradict its own
      // Projects table and the client page's work-in-progress card.
      expect(report.hours.totalHours).toBe(3.5 + project.actualHours);
    });

    it('shows the same billable hours on the client page card as in the summary', async () => {
      await asMsp(['reports:read', 'client:read', 'ticket:read', 'billing:read', 'project:read', 'time_entry:read']);
      const { getHoursByServiceType } = await import('@alga-psa/reporting/actions/report-actions/getHoursByServiceType');
      const { queryClientHoursByService } = await import('@alga-psa/reporting/lib/clientMetrics');

      const card: any = await getHoursByServiceType({ clientId: clientA, startDate: RANGE.from, endDate: RANGE.to, groupByServiceType: false });
      const shared = await queryClientHoursByService(db, tenantId, clientA, { startDate: RANGE.from, endDate: RANGE.to });

      expect(card.length).toBeGreaterThan(0);
      expect(card.map((row: any) => [row.service_id, row.total_duration]))
        .toEqual(shared.map((row) => [row.service_id, row.billable_minutes]));
    });

    it('returns all project details and no SLA percentage without measured outcomes', async () => {
      await asMsp();

      const report = await getClientServiceSummaryReport(clientC, RANGE);

      // All 51 open projects and the completed project must reach print and CSV.
      expect(report.projects.open).toBe(51);
      expect(report.projects.completedInPeriod).toBe(1);
      expect(report.projects.rows).toHaveLength(52);
      expect(report.sla).toMatchObject({ responseRate: null, resolutionRate: null });
    });
  });

  describe('portal summary', () => {
    it('reports the signed-in contact’s own client, and only that client', async () => {
      await setServiceSummaryEnabled(true);
      await asPortalUser();

      const report = await getClientPortalServiceSummary(RANGE);

      expect(report.permissionError).toBeUndefined();
      expect(report.clientId).toBe(clientA);
      expect(JSON.stringify(report)).not.toContain(clientB);
      // Portal copies carry no per-ticket rows and no hours-vs-estimate.
      expect(report.tickets.rows).toEqual([]);
      expect(report.projects.rows.every((row: any) => row.actualHours === null)).toBe(true);
      expect(report.hours.totalHours).toBe(5);
      expect(report.buckets[0].remainingHours).toBe(8);
    });

    it('omits all billing figures for a portal user limited to a billing profile', async () => {
      await setServiceSummaryEnabled(true);
      await asPortalUser();
      const profile = randomUUID();
      const otherProfile = randomUUID();
      await scoped().table('client_billing_profiles').insert([
        { tenant: tenantId, billing_profile_id: otherProfile, client_id: clientA, name: 'Head office', is_default: true },
        { tenant: tenantId, billing_profile_id: profile, client_id: clientA, name: 'North site', is_default: false },
      ]);
      try {
        await scoped().table('client_portal_user_billing_profiles').insert({
          tenant: tenantId, user_id: portalUserId, billing_profile_id: profile,
        });
        const report = await getClientPortalServiceSummary(RANGE);
        expect(report.hours).toBeNull();
        expect(report.buckets).toBeNull();
        const metrics = await import('@alga-psa/client-portal/actions/client-portal-actions/client-billing-metrics');
        expect(await metrics.getClientBucketUsage()).toMatchObject({ permissionError: expect.any(String) });
        expect(await metrics.getClientHoursByService({ startDate: windowFrom, endDate: windowTo, groupByServiceType: false }))
          .toMatchObject({ permissionError: expect.any(String) });
        expect(report.omittedSections).toEqual(expect.arrayContaining([
          { section: 'hours', reason: 'scope' }, { section: 'buckets', reason: 'scope' },
        ]));
      } finally {
        await scoped().table('client_portal_user_billing_profiles').where('billing_profile_id', profile).delete();
        await scoped().table('client_billing_profiles').whereIn('billing_profile_id', [profile, otherProfile]).delete();
      }
    });

    it('leaves out the boards the portal does not expose', async () => {
      await setServiceSummaryEnabled(true);
      await asPortalUser();

      const report = await getClientPortalServiceSummary(RANGE);

      // The MSP's copy of the same window counts 3 opened, 3 open at the end,
      // 2 responses met and an average of 3; the hidden board's ticket and its
      // rating are the difference.
      expect(report.tickets.openedInPeriod).toBe(2);
      expect(report.tickets.openAtPeriodEnd).toBe(2);
      expect(report.sla.responseMet).toBe(1);
      expect(report.sla.responseMissed).toBe(1);
      expect(report.csat.periodAverage).toBe(4);
      expect(report.csat.responseCount).toBe(2);
    });

    it('is refused when the MSP switch is off, even with the role grant', async () => {
      await setServiceSummaryEnabled(false);
      await asPortalUser();

      const result = await getClientPortalServiceSummary(RANGE);

      expect(result.permissionError).toBe('This report is not available in your portal');
      await setServiceSummaryEnabled(true);
    });

    it('is refused without the portal report permission', async () => {
      await setServiceSummaryEnabled(true);
      await asPortalUser(['ticket:read', 'project:read']);

      const result = await getClientPortalServiceSummary(RANGE);

      expect(result.permissionError).toBe('Unauthorized to view client portal reports');
    });
  });

  describe('MSP reporting actions refuse portal users', () => {
    it('refuses a portal user holding service_summary_report:read everywhere', async () => {
      await setServiceSummaryEnabled(true);
      // Even a portal role with every source-area grant cannot enter MSP reports.
      await asPortalUser(['service_summary_report:read', 'reports:read', 'client:read', 'ticket:read', 'billing:read', 'project:read']);

      const helpdesk = await import('@alga-psa/reporting/actions/helpdeskReportActions');
      const { getHoursByServiceType } = await import('@alga-psa/reporting/actions/report-actions/getHoursByServiceType');
      for (const action of [getTicketWorkloadReport, helpdesk.getTimeUtilizationReport, helpdesk.getTeamPerformanceReport, helpdesk.getEmailChannelHealthReport, helpdesk.getTicketAgingReport, helpdesk.getEmployeeUtilizationReport]) {
        const result = await action(30);
        expect(result.permissionError ?? result.actionError).toContain('internal users only');
      }

      const projectHours = await getProjectHoursReport();
      expect(projectHours.permissionError ?? projectHours.actionError).toContain('internal users only');

      const deferred = await getDeferredRevenueReport({ month: new Date().toISOString().slice(0, 7) });
      expect(deferred.permissionError ?? deferred.actionError).toContain('internal users only');

      for (const clientId of [clientA, clientB]) {
        expect(await readBalance(clientId)).toMatchObject({ permissionError: expect.stringContaining('internal users only') });
        expect(await getHoursByServiceType({ clientId, startDate: RANGE.from, endDate: RANGE.to, groupByServiceType: false }))
          .toMatchObject({ permissionError: expect.stringContaining('internal users only') });
      }

      const ownClient = await getClientServiceSummaryReport(clientA, RANGE);
      expect(ownClient.permissionError ?? ownClient.actionError).toContain('internal users only');

      // The report engine refuses on user type before it reads a definition's
      // own role and permission requirements, so a portal grant cannot run any
      // registered report either.
      await expect(executeReport({ reportId: 'billing.overview' })).rejects.toThrow(/Access denied/);
    });
  });
});
