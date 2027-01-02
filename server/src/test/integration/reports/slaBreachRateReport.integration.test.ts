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
import { readTicketPopulationParams } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import type { SlaBreachOutcome } from '@alga-psa/sla/actions/slaBreachReportActions';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';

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

// The report's access rule is the catalog entry, asserted by `assertReportAccess`. Two of its inputs are
// not this suite's subject: the product principal (a lookup this seed has no row for) and the edition
// flag, which is what decides whether the plan floor is enforced at all. Both are supplied so the rule
// under test here is the real one — permissions, internal-only, tier and client scope — against real rows.
vi.mock('@shared/services/productPrincipal', () => ({
  loadProductPrincipal: vi.fn(async () => ({ rawProductCode: 'psa' })),
}));

vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isEnterprise: true,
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

function expectOutcome(
  bucket: { href?: string; response: SlaBreachOutcome; resolution: SlaBreachOutcome },
  clock: 'response' | 'resolution',
  expected: Omit<SlaBreachOutcome, 'links'>,
) {
  const { links, ...outcome } = bucket[clock];
  expect(outcome).toEqual(expected);
  expect(bucket.href).toEqual(expect.any(String));
  const base = new URL(bucket.href!, 'http://tickets.test');
  const population = readTicketPopulationParams(base.searchParams, true);
  expect(population.reportWhere).toBeDefined();
  const path = clock === 'response' ? 'sla_response_met' : 'sla_resolution_met';
  const destinations = [
    [links?.measured, { path, operator: 'is_not_empty' }],
    [links?.breached, { path, operator: 'equals', value: false }],
  ] as const;
  for (const [href, clause] of destinations) {
    expect(href).toEqual(expect.any(String));
    const url = new URL(href!, base.origin);
    expect(url.origin).toBe(base.origin);
    expect(url.pathname).toBe('/msp/tickets');
    expect(url.searchParams.get('reportVersion')).toBe('1');
    expect(readTicketPopulationParams(url.searchParams, true)).toEqual({
      where: undefined,
      reportScope: 'client',
      reportWhere: { join: 'and', clauses: [...population.reportWhere!.clauses, clause] },
    });
    url.searchParams.delete('reportWhere');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      reportScope: 'client', reportVersion: '1', statusId: 'all', boardFilterState: 'all', bundleView: 'individual',
    });
    expect(readTicketPopulationParams(url.searchParams, true)).toEqual({ invalidReportLink: true });
  }
}

describe('SLA breach rate report (real DB)', () => {
  let db: Knex;
  let tenantId: string;
  let readerId: string;
  let techOne: string;
  let techTwo: string;
  let clientOne: string;
  let clientTwo: string;
  let boardId: string;
  /** A second board the board-restricted reader's bundle does not select. */
  let hiddenBoardId: string;
  let statusId: string;
  let policyId: string;
  /** A reader a published bundle limits to `boardId` only. */
  let boardRestrictedId: string;
  let redactedId: string;
  /** A reader a published bundle limits to client One only. */
  let clientRestrictedId: string;
  let getSlaBreachRateReport: any;
  let getSlaBreachedTickets: any;

  let ticketNumber = 0;

  async function seedTicket(options: {
    assignedTo: string | null;
    clientId: string;
    enteredDaysAgo: number;
    enteredAt?: string;
    responseMet: boolean | null;
    resolutionMet: boolean | null;
    boardId?: string;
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
      board_id: options.boardId ?? boardId,
      entered_by: readerId,
      entered_at: options.enteredAt ?? daysAgo(options.enteredDaysAgo),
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
    hiddenBoardId = randomUUID();
    await scopedDb.table('boards').insert([
      {
        tenant: tenantId,
        board_id: boardId,
        board_name: `SLA board ${randomUUID().slice(0, 6)}`,
        is_inactive: false,
      },
      {
        tenant: tenantId,
        board_id: hiddenBoardId,
        board_name: `SLA hidden board ${randomUUID().slice(0, 6)}`,
        is_inactive: false,
      },
    ]);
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
    // SLA-10: breached on both clocks, on a board the restricted reader's bundle
    // does not select. Inside the window and assigned to Tech One, so an
    // unrestricted reader counts it and the restricted reader must not.
    await seedTicket({
      assignedTo: techOne,
      clientId: clientOne,
      enteredDaysAgo: 3,
      responseMet: false,
      resolutionMet: false,
      boardId: hiddenBoardId,
    });

    boardRestrictedId = await createUser(db, tenantId, {
      email: `sla-board-restricted-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Bea',
      last_name: 'Boarded',
      user_type: 'internal',
    });
    clientRestrictedId = await createUser(db, tenantId, {
      email: `sla-client-restricted-${randomUUID().slice(0, 8)}@example.com`,
      first_name: 'Cleo',
      last_name: 'Clienty',
      user_type: 'internal',
    });

    async function publishRuleFor(
      targetId: string,
      resourceType: string,
      templateKey: string,
      config: Record<string, unknown>,
    ) {
      const bundle = await createAuthorizationBundle(db, {
        tenant: tenantId,
        name: `sla-${templateKey}-${randomUUID().slice(0, 6)}`,
        actorUserId: readerId,
      });
      await upsertBundleRule(db, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType,
        action: 'read',
        templateKey,
        constraintKey: config.redactedFields ? 'hide_sensitive_fields' : undefined,
        config,
        actorUserId: readerId,
      });
      await publishBundleRevision(db as any, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        actorUserId: readerId,
      });
      await createBundleAssignment(db, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        targetType: 'user',
        targetId,
        actorUserId: readerId,
      });
    }

    // Ticket visibility (board restriction) and client scope are two different
    // rules on two different resources, so each gets its own subject.
    redactedId = await createUser(db, tenantId, {
      email: `sla-redacted-${randomUUID()}@example.com`, user_type: 'internal',
    });
    await publishRuleFor(redactedId, 'ticket', 'selected_boards', {
      selectedBoardIds: [boardId], redactedFields: ['title'],
    });
    await publishRuleFor(boardRestrictedId, 'ticket', 'selected_boards', { selectedBoardIds: [boardId] });
    await publishRuleFor(clientRestrictedId, 'client', 'selected_clients', { selectedClientIds: [clientOne] });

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
    expect(one.ticketCount).toBe(5);
    // 5 response outcomes, 2 breached → 40%
    expectOutcome(one, 'response', { total: 5, met: 3, breached: 2, breachRate: 40 });
    // only 3 resolution outcomes, all breached → 100%, not 60% of all five
    expectOutcome(one, 'resolution', { total: 3, met: 0, breached: 3, breachRate: 100 });

    const two = row(report, techTwo);
    expect(two.ticketCount).toBe(2);
    expectOutcome(two, 'response', { total: 1, met: 1, breached: 0, breachRate: 0 });
    expectOutcome(two, 'resolution', { total: 2, met: 1, breached: 1, breachRate: 50 });

    // An unassigned ticket is its own row rather than silently missing.
    const unassigned = row(report, null);
    expectOutcome(unassigned, 'response', { total: 1, met: 0, breached: 1, breachRate: 100 });
    expect(unassigned.resolution.breachRate).toBeNull();

    // Tenant totals add the same way.
    expectOutcome(report.totals, 'response', { total: 7, met: 4, breached: 3, breachRate: 42.9 });
    expectOutcome(report.totals, 'resolution', { total: 5, met: 1, breached: 4, breachRate: 80 });
    expect(report.totals.ticketCount).toBe(8);
  });

  it('groups by client with the same maths, and never truncates the rows', async () => {
    const report = await getSlaBreachRateReport({ dimension: 'client', range: 7 });
    expect(report.dimension).toBe('client');
    expect(report.rows.map((entry: any) => entry.dimensionName).sort()).toEqual(['SLA Client One', 'SLA Client Two']);

    const one = row(report, clientOne);
    expectOutcome(one, 'response', { total: 5, met: 3, breached: 2, breachRate: 40 });
    const two = row(report, clientTwo);
    expectOutcome(two, 'response', { total: 2, met: 1, breached: 1, breachRate: 50 });
    expectOutcome(two, 'resolution', { total: 3, met: 1, breached: 2, breachRate: 66.7 });
  });

  it('honours the window: a wider range picks up the older ticket', async () => {
    const week = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });
    const quarter = await getSlaBreachRateReport({ dimension: 'technician', range: 90 });
    expect(row(week, techOne).ticketCount).toBe(5);
    expect(row(quarter, techOne).ticketCount).toBe(6);
    expect(quarter.rangeDays).toBe(90);
  });

  it('includes the last instant of a custom day but excludes next midnight in both reads', async () => {
    const options = {
      assignedTo: techOne, clientId: clientOne, enteredDaysAgo: 400,
      responseMet: false, resolutionMet: null,
    };
    const before = await seedTicket({ ...options, enteredAt: '2024-02-29T23:59:59.999Z' });
    await seedTicket({ ...options, enteredAt: '2024-03-01T00:00:00Z' });
    const input = { dimension: 'technician', range: { from: '2024-02-29', to: '2024-02-29' } };
    const report = await getSlaBreachRateReport(input);
    expectOutcome(report.totals, 'response', { total: 1, met: 0, breached: 1, breachRate: 100 });
    const drill = await getSlaBreachedTickets({ ...input, dimensionId: techOne });
    expect(drill.rows).toMatchObject([{ ticketId: before }]);
  });

  it('shows no rate rather than 0% when nothing was measured', async () => {
    const report = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });
    expectOutcome(row(report, null), 'resolution', { total: 0, met: 0, breached: 0, breachRate: null });
  });

  it('drills to the breached tickets behind a row, in the same window', async () => {
    const drill = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 });
    expect(drill.rows).toHaveLength(3);
    // Nothing was cut, so the screen must not claim it was.
    expect(drill.truncated).toBe(false);
    for (const ticket of drill.rows) {
      expect(ticket.responseBreached || ticket.resolutionBreached).toBe(true);
      expect(ticket.ticketId).toBeTruthy();
    }
    // The older breached ticket is outside the window and is not listed.
    const titles = drill.rows.map((ticket: any) => ticket.ticketNumber);
    expect(titles).not.toContain('SLA-8');

    const wider = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 90 });
    expect(wider.rows.map((ticket: any) => ticket.ticketNumber)).toContain('SLA-8');
  });

  it('says so when the row cap cut the drill short', async () => {
    // Three breaches behind this row, asked for one: the reader has to be told
    // the list is partial, because the count beside the rate still says three.
    const capped = await getSlaBreachedTickets({
      dimension: 'technician',
      dimensionId: techOne,
      range: 7,
      limit: 1,
    });
    expect(capped.rows).toHaveLength(1);
    expect(capped.truncated).toBe(true);

    // Asked for exactly as many as exist: complete, and not flagged as cut.
    const exact = await getSlaBreachedTickets({
      dimension: 'technician',
      dimensionId: techOne,
      range: 7,
      limit: 3,
    });
    expect(exact.rows).toHaveLength(3);
    expect(exact.truncated).toBe(false);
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

  /**
   * A per-technician breach rate must not be computed over tickets the reader
   * could not open: the aggregate and the drill both run through the same
   * narrowing the ticket list uses, so the count behind a rate and the rows
   * listed under it are one set. SLA-10 is breached on both clocks and sits on
   * a board this reader's bundle does not select.
   */
  it('excludes a ticket outside the reader\'s ticket visibility from both the counts and the drill', async () => {
    currentUser = { user_id: boardRestrictedId, tenant: tenantId, user_type: 'internal', roles: [] };

    const report = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });
    const one = row(report, techOne);
    // Four visible tickets, not five: the hidden-board breach is not counted.
    expect(one.ticketCount).toBe(4);
    expectOutcome(one, 'response', { total: 4, met: 3, breached: 1, breachRate: 25 });
    expectOutcome(one, 'resolution', { total: 2, met: 0, breached: 2, breachRate: 100 });
    expectOutcome(report.totals, 'response', { total: 6, met: 4, breached: 2, breachRate: 33.3 });
    expect(report.totals.ticketCount).toBe(7);

    const tickets = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 });
    expect(tickets.rows).toHaveLength(2);
    expect(tickets.rows.map((ticket: any) => ticket.ticketNumber)).not.toContain('SLA-10');

    // The same reader unrestricted would see it — the row is real, just not theirs.
    currentUser = { user_id: readerId, tenant: tenantId, user_type: 'internal', roles: [] };
    const unrestricted = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 });
    expect(unrestricted.rows.map((ticket: any) => ticket.ticketNumber)).toContain('SLA-10');
  });

  it('shows a client-restricted reader only their own clients', async () => {
    currentUser = { user_id: clientRestrictedId, tenant: tenantId, user_type: 'internal', roles: [] };

    const byClient = await getSlaBreachRateReport({ dimension: 'client', range: 7 });
    expect(byClient.rows.map((entry: any) => entry.dimensionId)).toEqual([clientOne]);
    expect(row(byClient, clientOne).ticketCount).toBe(5);

    // The technician view is narrowed by the same rule: Tech Two worked only
    // client Two's tickets, so they have no row at all for this reader.
    const byTech = await getSlaBreachRateReport({ dimension: 'technician', range: 7 });
    expect(byTech.rows.map((entry: any) => entry.dimensionId)).not.toContain(techTwo);
    expect(row(byTech, techOne).ticketCount).toBe(4);
    expect(byTech.totals.ticketCount).toBe(5);

    // And the drill cannot name a client Two ticket either.
    const tickets = await getSlaBreachedTickets({ dimension: 'client', dimensionId: clientTwo, range: 7 });
    expect(tickets.rows).toHaveLength(0);
  });

  it('projects drill-down titles while retaining the aggregate refusal for redacting policies', async () => {
    currentUser = { user_id: redactedId, tenant: tenantId, user_type: 'internal', roles: [] };
    const input = { dimension: 'technician', range: 7, dimensionId: techOne, rowScope: 'all' };
    expect(await getSlaBreachRateReport(input)).toMatchObject({ permissionError: expect.any(String) });
    const drill = await getSlaBreachedTickets(input);
    expect(drill.rows).toHaveLength(2);
    expect(drill.rows.every((ticket: { title: string | null }) => ticket.title === null)).toBe(true);
  });

  it('refuses drill-down when the active dimension or SLA filter fields are hidden', async () => {
    const createRedactingReader = async (redactedFields: string[]) => {
      const userId = await createUser(db, tenantId, {
        email: `sla-drill-redact-${randomUUID()}@example.com`,
        user_type: 'internal',
      });
      const bundle = await createAuthorizationBundle(db, {
        tenant: tenantId,
        name: `sla-drill-redact-${randomUUID().slice(0, 6)}`,
        actorUserId: readerId,
      });
      await upsertBundleRule(db, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        resourceType: 'ticket',
        action: 'read',
        templateKey: 'selected_boards',
        constraintKey: 'hide_sensitive_fields',
        config: { selectedBoardIds: [boardId], redactedFields },
        actorUserId: readerId,
      });
      await publishBundleRevision(db as any, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        revisionId: bundle.revisionId,
        actorUserId: readerId,
      });
      await createBundleAssignment(db, {
        tenant: tenantId,
        bundleId: bundle.bundleId,
        targetType: 'user',
        targetId: userId,
        actorUserId: readerId,
      });
      return userId;
    };

    const hiddenAssignee = await createRedactingReader(['assigned_to']);
    currentUser = { user_id: hiddenAssignee, tenant: tenantId, user_type: 'internal', roles: [] };
    expect(await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });

    const hiddenClient = await createRedactingReader(['client_name']);
    currentUser = { user_id: hiddenClient, tenant: tenantId, user_type: 'internal', roles: [] };
    expect(await getSlaBreachedTickets({ dimension: 'client', dimensionId: clientOne, range: 7 }))
      .toMatchObject({ permissionError: expect.any(String) });
    // Unrelated dimension still drills and projects hidden client names to null.
    const techDrill = await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 });
    expect(techDrill.rows).toHaveLength(2);
    expect(techDrill.rows.every((ticket: { clientName: string | null }) => ticket.clientName === null)).toBe(true);

    for (const field of ['entered_at', 'sla_policy_id', 'sla_response_met', 'sla_resolution_met', 'ticket.*']) {
      const hiddenSla = await createRedactingReader([field]);
      currentUser = { user_id: hiddenSla, tenant: tenantId, user_type: 'internal', roles: [] };
      expect(await getSlaBreachedTickets({ dimension: 'technician', dimensionId: techOne, range: 7 }))
        .toMatchObject({ permissionError: expect.any(String) });
      expect(await getSlaBreachedTickets({ dimension: 'client', dimensionId: clientOne, range: 7 }))
        .toMatchObject({ permissionError: expect.any(String) });
    }
  });

  it('does not take row scope from the request', async () => {
    currentUser = { user_id: techOne, tenant: tenantId, user_type: 'internal', roles: [] };
    const report = await getSlaBreachRateReport({ dimension: 'technician', range: 7, rowScope: 'own' });
    expect(report.rows).toHaveLength(3);
    expect(report.totals.ticketCount).toBe(8);
  });
});
