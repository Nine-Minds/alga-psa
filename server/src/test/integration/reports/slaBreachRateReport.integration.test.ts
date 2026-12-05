/**
 * SLA breach rate by technician and by client, against the real database.
 *
 * The maths is the reason this suite exists. The dashboard's older widgets
 * counted a ticket as "breached" if either clock was missed and divided by
 * every ticket that had any outcome at all, so a ticket whose response clock
 * never started still flattered (or damned) the response rate. These tests
 * pin response and resolution to their own denominators, and pin the drill to
 * the same window and rows the rate was computed from.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';

import { createTestDbConnection } from '../../../../test-utils/dbConfig';
import { createTenant, createUser } from '../../../../test-utils/testDataFactory';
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

let currentUser: any = null;
let mockDb: Knex;
let mockTenant: string;
let grantedPermissions = new Set<string>(['reports.read', 'ticket.read']);
let tenantTier = 'pro';

vi.mock('@alga-psa/auth', () => {
  const withAuth = (action: any) => async (...args: any[]) => {
    if (!currentUser) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(currentUser.tenant, () =>
      action(currentUser, { tenant: currentUser.tenant }, ...args));
  };
  return {
    withAuth,
    withOptionalAuth: withAuth,
    getSession: async () => ({ user: currentUser }),
    hasPermission: async (_user: any, resource: string, action: string) =>
      grantedPermissions.has(`${resource}.${action}`),
  };
});

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(async (_user: any, resource: string, action: string) =>
    grantedPermissions.has(`${resource}.${action}`)),
}));

vi.mock('@alga-psa/licensing', () => ({
  resolveTenantTier: vi.fn(async () => tenantTier),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => ({ knex: mockDb, tenant: mockTenant })),
  };
});

const DAY_MS = 86_400_000;
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

describe('SLA breach rate report (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let readerId: string;
  let techOne: string;
  let techTwo: string;
  let clientOne: string;
  let clientTwo: string;
  let boardId: string;
  let statusId: string;
  let policyId: string;
  let getSlaBreachRateReport: any;
  let getSlaBreachedTickets: any;

  let ticketNumber = 0;

  async function seedTicket(options: {
    assignedTo: string | null;
    clientId: string;
    enteredDaysAgo: number;
    responseMet: boolean | null;
    resolutionMet: boolean | null;
  }): Promise<string> {
    const ticketId = randomUUID();
    ticketNumber += 1;
    await tenantDb(db, tenantId).table('tickets').insert({
      tenant: tenantId,
      ticket_id: ticketId,
      ticket_number: `SLA-${ticketNumber}`,
      title: `SLA ticket ${ticketNumber}`,
      client_id: options.clientId,
      status_id: statusId,
      board_id: boardId,
      entered_by: readerId,
      entered_at: daysAgo(options.enteredDaysAgo),
      updated_at: daysAgo(options.enteredDaysAgo),
      assigned_to: options.assignedTo,
      sla_policy_id: policyId,
      sla_response_met: options.responseMet,
      sla_resolution_met: options.resolutionMet,
      sla_response_at: options.responseMet === null ? null : daysAgo(options.enteredDaysAgo),
      sla_resolution_at: options.resolutionMet === null ? null : daysAgo(options.enteredDaysAgo),
    });
    return ticketId;
  }

  beforeAll(async () => {
    db = await createTestDbConnection();
    mockDb = db;
    tenantId = await createTenant(db, 'SLA breach report tenant');
    mockTenant = tenantId;

    readerId = await createUser(db, tenantId, {
      email: `sla-reader-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Rhea',
      last_name: 'Reader',
      user_type: 'internal',
    });
    techOne = await createUser(db, tenantId, {
      email: `sla-tech1-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Tess',
      last_name: 'One',
      user_type: 'internal',
    });
    techTwo = await createUser(db, tenantId, {
      email: `sla-tech2-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Theo',
      last_name: 'Two',
      user_type: 'internal',
    });
    currentUser = { user_id: readerId, tenant: tenantId, user_type: 'internal', roles: [] };

    const scopedDb = tenantDb(db, tenantId);
    clientOne = randomUUID();
    clientTwo = randomUUID();
    await scopedDb.table('clients').insert([
      { tenant: tenantId, client_id: clientOne, client_name: 'SLA Client One' },
      { tenant: tenantId, client_id: clientTwo, client_name: 'SLA Client Two' },
    ]);

    boardId = randomUUID();
    await scopedDb.table('boards').insert({
      tenant: tenantId,
      board_id: boardId,
      board_name: `SLA board ${randomUUID().slice(0, 6)}`,
      is_inactive: false,
    });
    statusId = randomUUID();
    await scopedDb.table('statuses').insert({
      tenant: tenantId,
      status_id: statusId,
      name: 'Open',
      board_id: boardId,
      order_number: 1,
      is_closed: false,
      status_type: 'ticket',
      created_by: readerId,
    });
    policyId = randomUUID();
    await scopedDb.table('sla_policies').insert({
      tenant: tenantId,
      sla_policy_id: policyId,
      policy_name: `SLA policy ${randomUUID().slice(0, 6)}`,
    });

    // Tech One: 4 tickets with a response outcome, 1 of them breached;
    // only 2 of those have a resolution outcome, both breached.
    await seedTicket({ assignedTo: techOne, clientId: clientOne, enteredDaysAgo: 2, responseMet: true, resolutionMet: null });
    await seedTicket({ assignedTo: techOne, clientId: clientOne, enteredDaysAgo: 3, responseMet: true, resolutionMet: null });
    await seedTicket({ assignedTo: techOne, clientId: clientOne, enteredDaysAgo: 4, responseMet: true, resolutionMet: false });
    await seedTicket({ assignedTo: techOne, clientId: clientTwo, enteredDaysAgo: 5, responseMet: false, resolutionMet: false });
    // Tech Two: one met response, one ticket with a resolution outcome only.
    await seedTicket({ assignedTo: techTwo, clientId: clientTwo, enteredDaysAgo: 2, responseMet: true, resolutionMet: true });
    await seedTicket({ assignedTo: techTwo, clientId: clientTwo, enteredDaysAgo: 6, responseMet: null, resolutionMet: false });
    // Unassigned ticket: still a row, under its own heading.
    await seedTicket({ assignedTo: null, clientId: clientOne, enteredDaysAgo: 3, responseMet: false, resolutionMet: null });
    // Outside the 7-day window, and a ticket with no outcome at all.
    await seedTicket({ assignedTo: techOne, clientId: clientOne, enteredDaysAgo: 40, responseMet: false, resolutionMet: false });
    await seedTicket({ assignedTo: techOne, clientId: clientOne, enteredDaysAgo: 1, responseMet: null, resolutionMet: null });

    ({ getSlaBreachRateReport, getSlaBreachedTickets } = await import('@alga-psa/sla/actions/slaBreachReportActions'));
  }, 240_000);

  beforeEach(() => {
    grantedPermissions = new Set(['reports.read', 'ticket.read']);
    tenantTier = 'pro';
    currentUser = { user_id: readerId, tenant: tenantId, user_type: 'internal', roles: [] };
  });

  afterAll(async () => {
    await db?.destroy();
  });

  const row = (report: any, id: string | null) =>
    report.rows.find((entry: any) => entry.dimensionId === id);

  it('reports response and resolution against their own denominators, per technician', async () => {
    const report = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });

    const one = row(report, techOne);
    expect(one.ticketCount).toBe(4);
    // 4 response outcomes, 1 breached → 25%
    expect(one.response).toEqual({ total: 4, met: 3, breached: 1, breachRate: 25 });
    // only 2 resolution outcomes, both breached → 100%, not 50% of all four
    expect(one.resolution).toEqual({ total: 2, met: 0, breached: 2, breachRate: 100 });

    const two = row(report, techTwo);
    expect(two.ticketCount).toBe(2);
    expect(two.response).toEqual({ total: 1, met: 1, breached: 0, breachRate: 0 });
    expect(two.resolution).toEqual({ total: 2, met: 1, breached: 1, breachRate: 50 });

    // An unassigned ticket is its own row rather than silently missing.
    const unassigned = row(report, null);
    expect(unassigned.response).toEqual({ total: 1, met: 0, breached: 1, breachRate: 100 });
    expect(unassigned.resolution.breachRate).toBeNull();

    // Tenant totals add the same way.
    expect(report.totals.response).toEqual({ total: 6, met: 4, breached: 2, breachRate: 33.3 });
    expect(report.totals.resolution).toEqual({ total: 4, met: 1, breached: 3, breachRate: 75 });
    expect(report.totals.ticketCount).toBe(7);
  });

  it('groups by client with the same maths, and never truncates the rows', async () => {
    const report = await getSlaBreachRateReport({ dimension: 'client', range: 7 });
    expect(report.dimension).toBe('client');
    expect(report.rows.map((entry: any) => entry.dimensionName).sort()).toEqual(['SLA Client One', 'SLA Client Two']);

    const one = row(report, clientOne);
    expect(one.response).toEqual({ total: 4, met: 3, breached: 1, breachRate: 25 });
    const two = row(report, clientTwo);
    expect(two.response).toEqual({ total: 2, met: 1, breached: 1, breachRate: 50 });
    expect(two.resolution).toEqual({ total: 3, met: 1, breached: 2, breachRate: 66.7 });
  });

  it('honours the window: a wider range picks up the older ticket', async () => {
    const week = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });
    const quarter = await getSlaBreachRateReport({ dimension: 'technician', range: 90 });
    expect(row(week, techOne).ticketCount).toBe(4);
    expect(row(quarter, techOne).ticketCount).toBe(5);
    expect(quarter.rangeDays).toBe(90);
  });

  it('shows no rate rather than 0% when nothing was measured', async () => {
    const report = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });
    expect(row(report, null).resolution.breachRate).toBeNull();
    expect(row(report, null).resolution.total).toBe(0);
  });

  it('drills to the breached tickets behind a row, in the same window', async () => {
    const tickets = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 });
    expect(tickets).toHaveLength(2);
    for (const ticket of tickets) {
      expect(ticket.responseBreached || ticket.resolutionBreached).toBe(true);
      expect(ticket.ticketId).toBeTruthy();
    }
    // The older breached ticket is outside the window and is not listed.
    const titles = tickets.map((ticket: any) => ticket.ticketNumber);
    expect(titles).not.toContain('SLA-8');

    const wider = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 90 });
    expect(wider.map((ticket: any) => ticket.ticketNumber)).toContain('SLA-8');
  });

  it('refuses a reader without reports:read, without ticket:read, a portal user, or a below-floor tier', async () => {
    grantedPermissions = new Set(['ticket.read']);
    expect(await getSlaBreachRateReport({ dimension: 'technician', range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });

    grantedPermissions = new Set(['reports.read']);
    expect(await getSlaBreachRateReport({ dimension: 'client', range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });
    expect(await getSlaBreachedTickets({ dimension: 'client', dimensionId: clientOne, range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });

    grantedPermissions = new Set(['reports.read', 'ticket.read']);
    currentUser = { user_id: readerId, tenant: tenantId, user_type: 'client', roles: [] };
    expect(await getSlaBreachRateReport({ dimension: 'technician', range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });

    currentUser = { user_id: readerId, tenant: tenantId, user_type: 'internal', roles: [] };
    tenantTier = 'essentials';
    expect(await getSlaBreachRateReport({ dimension: 'technician', range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });
  });

  it('counts only the reader\'s own tickets when the row scope says so', async () => {
    currentUser = { user_id: techOne, tenant: tenantId, user_type: 'internal', roles: [] };
    const report = await getSlaBreachRateReport({ dimension: 'technician', range: 7, rowScope: 'own' });
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0].dimensionId).toBe(techOne);
    expect(report.rows[0].ticketCount).toBe(4);
  });
});
