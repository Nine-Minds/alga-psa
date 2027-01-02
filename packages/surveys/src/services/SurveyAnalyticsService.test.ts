import knex from 'knex';
import { expect, it, vi } from 'vitest';
import { runWithReportExecutionClock } from '@alga-psa/reporting/lib/reportExecutionClock';
import SurveyAnalyticsService from './SurveyAnalyticsService';

vi.mock('@alga-psa/db', () => ({ tenantDb: vi.fn() }));
vi.mock('../lib/surveyFormSchema', () => ({}));
vi.mock('../lib/surveyAnswers', () => ({}));

it('counts only invitations and responses matching the same subject and tenant calendar', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as any;
  const memory = new DatabaseSync(':memory:');
  const conn = knex({ client: 'pg' });
  try {
    memory.exec(`
      CREATE TABLE survey_invitations (tenant, invitation_id, template_id, client_id, ticket_id, project_id, sent_at, responded);
      CREATE TABLE tickets (tenant, ticket_id, assigned_to);
      CREATE TABLE projects (tenant, project_id, assigned_to);
      INSERT INTO tickets VALUES ('a', 1, 'alex'), ('a', 2, 'sam'), ('b', 1, 'alex');
      INSERT INTO projects VALUES ('a', 3, 'alex');
      INSERT INTO survey_invitations VALUES
        ('a', 1, 'one', 'acme', 1, null, '2026-03-01T05:00:00.000Z', 1),
        ('a', 2, 'one', 'acme', null, 3, '2026-04-01T03:59:59.999Z', 0),
        ('a', 3, 'two', 'acme', 1, null, '2026-03-12T10:00:00.000Z', 0),
        ('a', 4, 'one', 'acme', 2, null, '2026-03-12T10:00:00.000Z', 0),
        ('a', 5, 'one', 'other', 1, null, '2026-03-12T10:00:00.000Z', 0),
        ('a', 6, 'one', 'acme', 1, null, '2026-03-01T04:59:59.999Z', 0),
        ('a', 7, 'one', 'acme', 1, null, '2026-04-01T04:00:00.000Z', 0);
      CREATE TABLE survey_responses AS SELECT tenant, invitation_id AS response_id, template_id, client_id,
        ticket_id, project_id, sent_at AS submitted_at, 5 AS rating, 5 AS rating_scale
        FROM survey_invitations WHERE responded = 1;
    `);
    // Run the actual Knex aggregate queries in memory without opening a PostgreSQL connection.
    conn.client.runner = (builder: any) => ({ run: async () => {
      const { sql, bindings } = builder.toSQL();
      return memory.prepare(sql).get(...bindings.map((b: unknown) => typeof b === 'boolean' ? Number(b) : b));
    } });
    const db = {
      table: (table: string) => conn(table).where(table.split(' as ')[1] + '.tenant', 'a'),
      tenantJoin: (query: any, table: string, left: string, right: string, options: any) =>
        query.leftJoin(table, function (this: any) {
          this.on(left, right).andOn(options.rootTenantColumn, right.split('.')[0] + '.tenant');
        }),
    };
    const metrics = await runWithReportExecutionClock({ tenant: 'a', today: '2026-04-02', timeZone: 'America/New_York' },
      () => SurveyAnalyticsService.getDashboardMetrics({ conn, db: db as any }, 'a', {
        templateId: 'one', technicianId: 'alex', clientId: 'acme', startDate: '2026-03-01', endDate: '2026-03-31',
      }));
    const linked = await SurveyAnalyticsService.getDashboardMetrics({ conn, db: db as any }, 'a', {
      templateId: 'one', technicianId: 'alex', clientId: 'acme', startDate: '2026-03-01', endDate: '2026-03-31',
      timeZone: 'America/New_York',
    });
    expect(linked).toEqual(metrics);
    expect(metrics).toMatchObject({ totalInvitations: 2, outstandingInvitations: 1, totalResponses: 1, responseRate: 50 });
  } finally {
    memory.close();
    await conn.destroy();
  }
});
