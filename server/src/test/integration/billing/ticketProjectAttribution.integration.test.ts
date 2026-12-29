import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import {
  ambiguousTicketProjectLinksQuery,
  ticketProjectAttributionJoin,
  ticketProjectIdExpression,
} from '@alga-psa/shared/billingClients/ticketProjectAttribution';
import { BillingEngine } from '@alga-psa/billing/services';
import { reconcileWindowAttribution } from '@alga-psa/billing/lib/billing/contractLineAttributionWriter';
import { addTicketLinkInTransaction } from '@alga-psa/projects/actions/projectTaskActions';
import ProjectTaskModel from '@alga-psa/projects/models/projectTask';
import { createProjectTicketLinkSchema } from '@/lib/api/schemas/project';
import { createTestDbConnection } from '../../../../test-utils/dbConfig';

const HOOK_TIMEOUT = 300_000;

/**
 * Ticket time → project attribution against the migrated schema
 * (alga-2026-0002622): the column and its index exist, existing links are
 * backfilled to true, the resolver collapses a ticket's links into one row and
 * attributes nothing when they disagree, a link to another client's project is
 * never a candidate, the pre-generation attribution writer resolves the same
 * project, and the link path carries the flag and rejects duplicates.
 */
describe('ticket time project attribution', () => {
  let db: Knex;
  let tenant: string;
  let clientId: string;
  // Another client in the same tenant: nothing validates the client when a link
  // is made, so its project is how a cross-client link gets tested.
  let foreignClientId: string;
  let userId: string;
  let boardId: string;
  let ticketStatusId: string;
  let projectStatusId: string;
  // Project A takes the attributed ticket time; project B only exists to make
  // one ticket ambiguous; project F belongs to the other client.
  let projectAId: string;
  let projectBId: string;
  let projectFId: string;
  let phaseAId: string;
  let phaseBId: string;
  let phaseFId: string;
  let taskA1Id: string;
  let taskA2Id: string;
  let taskBId: string;
  let taskFId: string;
  let serviceId: string;

  const table = (name: string) => tenantDb(db, tenant).table(name);

  async function createTicket(key: string, title: string): Promise<string> {
    const ticketId = uuidv4();
    await table('tickets').insert({
      tenant,
      ticket_id: ticketId,
      ticket_number: `TPA-${key}-${tenant.slice(0, 6)}`,
      title,
      client_id: clientId,
      board_id: boardId,
      status_id: ticketStatusId,
      entered_by: userId,
      entered_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
    return ticketId;
  }

  async function logHour(workItemId: string, workItemType: string, overrides: Record<string, unknown> = {}) {
    const entryId = uuidv4();
    await table('time_entries').insert({
      tenant,
      entry_id: entryId,
      work_item_id: workItemId,
      work_item_type: workItemType,
      user_id: userId,
      service_id: serviceId,
      start_time: '2026-07-10T09:00:00Z',
      end_time: '2026-07-10T10:00:00Z',
      work_date: '2026-07-10',
      work_timezone: 'UTC',
      billable_duration: 60,
      approval_status: 'APPROVED',
      invoiced: false,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
      ...overrides,
    });
    return entryId;
  }

  /** The resolver, exactly as every consumer joins it. */
  async function attributedProjectIds(): Promise<Array<{ entry_id: string; project_id: string | null; rows_for_entry: number }>> {
    const result = await db.raw(
      `SELECT te.entry_id,
              ${ticketProjectIdExpression('phase')} AS project_id,
              COUNT(*) OVER (PARTITION BY te.entry_id)::int AS rows_for_entry
       FROM time_entries te
       LEFT JOIN project_tasks task
         ON task.tenant = te.tenant
        AND te.work_item_type = 'project_task'
        AND task.task_id = te.work_item_id
       LEFT JOIN project_phases phase
         ON phase.tenant = task.tenant
        AND phase.phase_id = task.phase_id
       ${ticketProjectAttributionJoin('te')}
       WHERE te.tenant = ?
       ORDER BY te.entry_id`,
      [tenant],
    );
    return (result.rows ?? result) as Array<{ entry_id: string; project_id: string | null; rows_for_entry: number }>;
  }

  /** Tickets the engine warns about, read through the same shared fragment. */
  async function ambiguousTicketIds(): Promise<Set<string>> {
    const result = await db.raw(
      `SELECT ambiguous.ticket_id
         FROM (${ambiguousTicketProjectLinksQuery()}) ambiguous
        WHERE ambiguous.tenant = ?`,
      [tenant],
    );
    return new Set(((result.rows ?? result) as Array<{ ticket_id: string }>).map((row) => row.ticket_id));
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ runSeeds: false });
    tenant = uuidv4();
    clientId = uuidv4();
    foreignClientId = uuidv4();
    userId = uuidv4();
    boardId = uuidv4();
    ticketStatusId = uuidv4();
    projectStatusId = uuidv4();
    projectAId = uuidv4();
    projectBId = uuidv4();
    projectFId = uuidv4();
    phaseAId = uuidv4();
    phaseBId = uuidv4();
    phaseFId = uuidv4();
    taskA1Id = uuidv4();
    taskA2Id = uuidv4();
    taskBId = uuidv4();
    taskFId = uuidv4();

    await tenantDb(db, tenant)
      .unscoped('tenants', 'ticket attribution fixture creates a tenant')
      .insert({
        tenant,
        client_name: `Ticket Attribution ${tenant.slice(0, 8)}`,
        email: `ticket-attribution-${tenant.slice(0, 8)}@example.test`,
      });
    await table('clients').insert([
      {
        tenant,
        client_id: clientId,
        client_name: 'Attribution Client',
        billing_cycle: 'monthly',
      },
      {
        tenant,
        client_id: foreignClientId,
        client_name: 'Other Client',
        billing_cycle: 'monthly',
      },
    ]);
    await table('users').insert({
      tenant,
      user_id: userId,
      username: `attribution-${userId.slice(0, 8)}`,
      email: `attribution-${userId.slice(0, 8)}@example.test`,
      hashed_password: 'not-used',
      user_type: 'internal',
      is_inactive: false,
    });
    await table('boards').insert({
      tenant,
      board_id: boardId,
      board_name: 'Support',
      is_default: true,
      is_inactive: false,
    });
    await table('statuses').insert([
      {
        tenant,
        status_id: ticketStatusId,
        board_id: boardId,
        name: 'Open',
        status_type: 'ticket',
        is_closed: false,
        is_default: true,
        order_number: 10,
        created_by: userId,
      },
      {
        tenant,
        status_id: projectStatusId,
        name: 'Planned',
        status_type: 'project',
        item_type: 'project',
        order_number: 1,
      },
    ]);
    await table('projects').insert([
      {
        tenant,
        project_id: projectAId,
        client_id: clientId,
        project_name: 'IT Management',
        project_number: `TPA-${tenant.slice(0, 6)}-A`,
        status: projectStatusId,
        wbs_code: `TPA-${tenant.slice(0, 6)}-A`,
      },
      {
        tenant,
        project_id: projectBId,
        client_id: clientId,
        project_name: 'Second Project',
        project_number: `TPA-${tenant.slice(0, 6)}-B`,
        status: projectStatusId,
        wbs_code: `TPA-${tenant.slice(0, 6)}-B`,
      },
      {
        tenant,
        project_id: projectFId,
        client_id: foreignClientId,
        project_name: 'Other Client Project',
        project_number: `TPA-${tenant.slice(0, 6)}-F`,
        status: projectStatusId,
        wbs_code: `TPA-${tenant.slice(0, 6)}-F`,
      },
    ]);
    await table('project_phases').insert([
      { tenant, phase_id: phaseAId, project_id: projectAId, phase_name: 'Phase A', wbs_code: `TPA-${tenant.slice(0, 6)}-A.1`, order_number: 1, status: 'active' },
      { tenant, phase_id: phaseBId, project_id: projectBId, phase_name: 'Phase B', wbs_code: `TPA-${tenant.slice(0, 6)}-B.1`, order_number: 1, status: 'active' },
      { tenant, phase_id: phaseFId, project_id: projectFId, phase_name: 'Phase F', wbs_code: `TPA-${tenant.slice(0, 6)}-F.1`, order_number: 1, status: 'active' },
    ]);
    await table('project_tasks').insert([
      { tenant, task_id: taskA1Id, phase_id: phaseAId, task_name: 'Task A1', wbs_code: `TPA-${tenant.slice(0, 6)}-A.1.1` },
      { tenant, task_id: taskA2Id, phase_id: phaseAId, task_name: 'Task A2', wbs_code: `TPA-${tenant.slice(0, 6)}-A.1.2` },
      { tenant, task_id: taskBId, phase_id: phaseBId, task_name: 'Task B1', wbs_code: `TPA-${tenant.slice(0, 6)}-B.1.1` },
      { tenant, task_id: taskFId, phase_id: phaseFId, task_name: 'Task F1', wbs_code: `TPA-${tenant.slice(0, 6)}-F.1.1` },
    ]);

    const serviceTypeId = uuidv4();
    await table('service_types').insert({
      tenant,
      id: serviceTypeId,
      name: 'Attribution Service Type',
      is_active: true,
      order_number: 1,
    });
    serviceId = uuidv4();
    await table('service_catalog').insert({
      tenant,
      service_id: serviceId,
      service_name: 'Ticket support',
      billing_method: 'hourly',
      custom_service_type_id: serviceTypeId,
      default_rate: 12_000,
      unit_of_measure: 'hour',
    });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.destroy().catch(() => undefined);
  });

  it('adds bill_under_project with a true default, backfills existing links, and indexes the flagged lookup', async () => {
    await expect(db.schema.hasColumn('project_ticket_links', 'bill_under_project')).resolves.toBe(true);

    const column = await db.raw(
      `SELECT is_nullable, column_default, data_type
       FROM information_schema.columns
       WHERE table_name = 'project_ticket_links' AND column_name = 'bill_under_project'`,
    );
    expect(column.rows[0]).toMatchObject({
      is_nullable: 'NO',
      column_default: 'true',
      data_type: 'boolean',
    });

    // A link written without the column — the shape every pre-migration row
    // has — reads back as billable.
    const backfilledLinkId = uuidv4();
    await table('project_ticket_links').insert({
      tenant,
      link_id: backfilledLinkId,
      project_id: projectAId,
      phase_id: phaseAId,
      task_id: taskA1Id,
      ticket_id: await createTicket('backfill', 'Pre-migration link'),
    });
    await expect(
      table('project_ticket_links').where({ link_id: backfilledLinkId }).first('bill_under_project'),
    ).resolves.toMatchObject({ bill_under_project: true });

    const indexes = await db.raw(
      `SELECT indexdef FROM pg_indexes
       WHERE tablename = 'project_ticket_links'
         AND indexname = 'idx_project_ticket_links_tenant_ticket_billable'`,
    );
    expect(indexes.rows).toHaveLength(1);
    expect(indexes.rows[0].indexdef).toContain('(tenant, ticket_id)');
    expect(indexes.rows[0].indexdef).toContain('WHERE bill_under_project');
  });

  it('attributes one project per ticket, never fans a time entry out, and attributes nothing when links disagree', async () => {
    const oneLink = await createTicket('one', 'Single flagged link');
    const twoTasks = await createTicket('two-tasks', 'Two tasks in one project');
    const twoProjects = await createTicket('two-projects', 'Linked into two projects');
    const flagOff = await createTicket('flag-off', 'Reference-only link');

    await table('project_ticket_links').insert([
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA1Id, ticket_id: oneLink },
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA1Id, ticket_id: twoTasks },
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA2Id, ticket_id: twoTasks },
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA1Id, ticket_id: twoProjects },
      { tenant, link_id: uuidv4(), project_id: projectBId, phase_id: phaseBId, task_id: taskBId, ticket_id: twoProjects },
      {
        tenant,
        link_id: uuidv4(),
        project_id: projectAId,
        phase_id: phaseAId,
        task_id: taskA1Id,
        ticket_id: flagOff,
        bill_under_project: false,
      },
    ]);

    const entries = {
      oneLink: await logHour(oneLink, 'ticket'),
      twoTasks: await logHour(twoTasks, 'ticket'),
      twoProjects: await logHour(twoProjects, 'ticket'),
      flagOff: await logHour(flagOff, 'ticket'),
      projectTask: await logHour(taskA1Id, 'project_task'),
      // Decision e: an invoiced entry is never re-billed, whatever the link
      // says — the loaders only ever read invoiced = false.
      invoiced: await logHour(oneLink, 'ticket', { invoiced: true }),
    };

    const attributed = new Map(
      (await attributedProjectIds()).map((row) => [row.entry_id, row]),
    );

    expect(attributed.get(entries.oneLink)).toMatchObject({ project_id: projectAId, rows_for_entry: 1 });
    // Two links, one project: attributed once, not twice.
    expect(attributed.get(entries.twoTasks)).toMatchObject({ project_id: projectAId, rows_for_entry: 1 });
    expect(attributed.get(entries.twoProjects)).toMatchObject({ project_id: null, rows_for_entry: 1 });
    expect(attributed.get(entries.flagOff)).toMatchObject({ project_id: null, rows_for_entry: 1 });
    expect(attributed.get(entries.projectTask)).toMatchObject({ project_id: projectAId, rows_for_entry: 1 });

    const invoicedRow = await table('time_entries').where({ entry_id: entries.invoiced }).first('invoiced');
    expect(invoicedRow.invoiced).toBe(true);

    // The biller is told about exactly the one ticket the resolver dropped.
    const ambiguous = await ambiguousTicketIds();
    expect(ambiguous.has(twoProjects)).toBe(true);
    expect(ambiguous.has(twoTasks)).toBe(false);

    // The ticket-side badge reports what the resolver does, not the raw flag.
    const badge = async (ticketId: string) =>
      (await ProjectTaskModel.getLinkedTasksForTicket(db, tenant, ticketId)).map(
        (task) => task.bills_as_project_time,
      );
    expect(await badge(oneLink)).toEqual([true]);
    expect(await badge(twoTasks)).toEqual([true, true]);
    expect(await badge(twoProjects)).toEqual([false, false]);
    expect(await badge(flagOff)).toEqual([false]);
  });

  it('never attributes a ticket to another client\'s project, and ignores such a link when weighing ambiguity', async () => {
    const foreignOnly = await createTicket('foreign-only', 'Linked only to another client\'s project');
    const foreignPlusOwn = await createTicket('foreign-plus-own', 'Linked to its own and another client\'s project');

    await table('project_ticket_links').insert([
      { tenant, link_id: uuidv4(), project_id: projectFId, phase_id: phaseFId, task_id: taskFId, ticket_id: foreignOnly },
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA1Id, ticket_id: foreignPlusOwn },
      { tenant, link_id: uuidv4(), project_id: projectFId, phase_id: phaseFId, task_id: taskFId, ticket_id: foreignPlusOwn },
    ]);

    const foreignOnlyEntry = await logHour(foreignOnly, 'ticket');
    const foreignPlusOwnEntry = await logHour(foreignPlusOwn, 'ticket');

    const attributed = new Map(
      (await attributedProjectIds()).map((row) => [row.entry_id, row]),
    );

    // Otherwise this hour would be billed onto the other client's project
    // invoice: the loaders' client gate is satisfied through the linked project.
    expect(attributed.get(foreignOnlyEntry)).toMatchObject({ project_id: null, rows_for_entry: 1 });
    // A foreign link is not a competing candidate, so the ticket's own project
    // still takes its time.
    expect(attributed.get(foreignPlusOwnEntry)).toMatchObject({ project_id: projectAId, rows_for_entry: 1 });

    // And neither ticket is reported as ambiguous: one billed, one simply has
    // no eligible link.
    const ambiguous = await ambiguousTicketIds();
    expect(ambiguous.has(foreignPlusOwn)).toBe(false);
    expect(ambiguous.has(foreignOnly)).toBe(false);
  });

  it('warns about an ambiguous ticket only while the run would have billed its time', async () => {
    const period = (startDate: string, endDate: string) =>
      ({ tenant, startDate, endDate }) as any;
    const warn = (billingPeriod: any, projectTarget?: { projectId: string }) =>
      db.transaction(async (trx) => {
        const engine = BillingEngine.forTransaction(trx, tenant) as any;
        return engine.getAmbiguousTicketProjectWarnings(clientId, billingPeriod, projectTarget);
      });

    const disagreeing = await createTicket('warn-ambiguous', 'Linked into two projects');
    const foreignOnly = await createTicket('warn-foreign', 'Linked to another client\'s project');
    await table('project_ticket_links').insert([
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA1Id, ticket_id: disagreeing },
      { tenant, link_id: uuidv4(), project_id: projectBId, phase_id: phaseBId, task_id: taskBId, ticket_id: disagreeing },
      { tenant, link_id: uuidv4(), project_id: projectFId, phase_id: phaseFId, task_id: taskFId, ticket_id: foreignOnly },
    ]);
    await logHour(disagreeing, 'ticket');
    await logHour(foreignOnly, 'ticket');

    const inPeriod = await warn(period('2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z'));
    expect(inPeriod).toHaveLength(1);
    expect(inPeriod[0]).toContain(`TPA-warn-ambiguous-${tenant.slice(0, 6)}`);
    // Not ambiguous, just ineligible: a foreign-client link is never counted as
    // a competing candidate, so this ticket is not named.
    expect(inPeriod[0]).not.toContain(`TPA-warn-foreign-${tenant.slice(0, 6)}`);

    // A period with none of that time in it: the stale link stays silent.
    await expect(warn(period('2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z'))).resolves.toEqual([]);

    // A project run hears about links that touch the project being invoiced…
    await expect(warn(period('2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z'), { projectId: projectBId }))
      .resolves.toHaveLength(1);
    // …and not about links somewhere else in the client's portfolio.
    const unrelatedProjectId = uuidv4();
    await table('projects').insert({
      tenant,
      project_id: unrelatedProjectId,
      client_id: clientId,
      project_name: 'Unrelated Project',
      project_number: `TPA-${tenant.slice(0, 6)}-U`,
      status: projectStatusId,
      wbs_code: `TPA-${tenant.slice(0, 6)}-U`,
    });
    await expect(
      warn(period('2026-07-01T00:00:00Z', '2026-08-01T00:00:00Z'), { projectId: unrelatedProjectId }),
    ).resolves.toEqual([]);
  });

  it('keeps the pre-generation attribution writer on the same project as the engine', async () => {
    // The writer runs inside the generation transaction just before the loaders
    // and repeats their fixed-price exclusion. Before it resolved ticket time's
    // project, it pre-wrote a contract line for time the engine then refused to
    // bill on a fixed-price project.
    await table('project_billing_configs').insert({
      tenant,
      config_id: uuidv4(),
      project_id: projectBId,
      billing_model: 'fixed_price',
      total_price: 500_000,
      currency: 'USD',
      invoice_mode: 'standalone',
    });

    const fixedPriceTicket = await createTicket('writer-fixed', 'Ticket on a fixed-price project');
    const hourlyTicket = await createTicket('writer-hourly', 'Ticket on an hourly project');
    await table('project_ticket_links').insert([
      { tenant, link_id: uuidv4(), project_id: projectBId, phase_id: phaseBId, task_id: taskBId, ticket_id: fixedPriceTicket },
      { tenant, link_id: uuidv4(), project_id: projectAId, phase_id: phaseAId, task_id: taskA1Id, ticket_id: hourlyTicket },
    ]);
    const fixedPriceEntry = await logHour(fixedPriceTicket, 'ticket');
    const hourlyEntry = await logHour(hourlyTicket, 'ticket');

    await db.transaction(async (trx) => {
      await reconcileWindowAttribution({
        trx,
        tenant,
        clientId,
        windowStart: '2026-07-01T00:00:00Z' as any,
        windowEnd: '2026-08-01T00:00:00Z' as any,
      });
    });

    const read = (entryId: string) =>
      table('time_entries').where({ entry_id: entryId }).first('contract_line_id', 'contract_line_source');

    // Covered by the fee: the writer must leave it alone, exactly as the engine's
    // loaders now do.
    await expect(read(fixedPriceEntry)).resolves.toMatchObject({
      contract_line_id: null,
      contract_line_source: null,
    });
    // Hourly project: still a candidate, and with no contract behind it the
    // writer records why rather than guessing a line.
    await expect(read(hourlyEntry)).resolves.toMatchObject({
      contract_line_id: null,
      contract_line_source: 'unresolved',
    });
  });

  it('creates links with the flag defaulted to true, honours an explicit opt-out, and rejects duplicates', async () => {
    const defaulted = await createTicket('link-default', 'Link without the flag');
    const parsed = await createTicket('link-parsed', 'Link from a parsed REST body');
    const optedOut = await createTicket('link-opt-out', 'Link opting out');

    // The link path is permission checked, so the fixture user needs the grants a linker holds.
    const roleId = uuidv4();
    await table('roles').insert({ tenant, role_id: roleId, role_name: 'Ticket linker', msp: true, client: false });
    for (const action of ['read', 'update']) {
      const permissionId = uuidv4();
      await table('permissions').insert({ tenant, permission_id: permissionId, resource: 'project', action, msp: true, client: false });
      await table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permissionId });
    }
    await table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    const linker = { tenant, user_id: userId, user_type: 'internal' } as any;
    const link = (ticketId: string, target: { phaseId?: string; taskId?: string; billUnderProject?: boolean } = {}) =>
      db.transaction((trx) => addTicketLinkInTransaction(trx, tenant, linker, {
        projectId: projectAId, phaseId: phaseAId, taskId: taskA1Id, ticketId, ...target,
      }));

    // A caller that says nothing about billing gets a billable link.
    await expect(link(defaulted)).resolves.toMatchObject({ ticket_id: defaulted, bill_under_project: true });

    // As does a REST request body without the flag: the schema's default.
    const body = createProjectTicketLinkSchema.parse({ ticket_id: parsed, phase_id: phaseAId, task_id: taskA1Id });
    expect(body.bill_under_project).toBe(true);
    await expect(link(parsed, { billUnderProject: body.bill_under_project }))
      .resolves.toMatchObject({ ticket_id: parsed, bill_under_project: true });

    await expect(link(optedOut, { billUnderProject: false }))
      .resolves.toMatchObject({ ticket_id: optedOut, bill_under_project: false });

    // The table is unique only on (tenant, link_id), so the duplicate guard is
    // the only thing stopping one ticket collecting two identical links.
    await expect(link(defaulted)).rejects.toThrow(/already linked/i);
    expect(await table('project_ticket_links').where({ ticket_id: defaulted })).toHaveLength(1);

    // A phase or task from another project would bill under this project
    // while pointing at that one.
    const misfiled = await createTicket('link-misfiled', 'Link with a foreign task');
    await expect(link(misfiled, { phaseId: phaseBId, taskId: taskBId })).rejects.toThrow(/phase not found for requested project/i);
    await expect(link(misfiled, { taskId: taskBId })).rejects.toThrow(/task not found in requested project phase/i);
    expect(await table('project_ticket_links').where({ ticket_id: misfiled })).toHaveLength(0);
  });
});
