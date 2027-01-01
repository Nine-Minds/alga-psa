import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  authorize: vi.fn(),
  readTable: vi.fn(),
  tenant: '11111111-1111-4111-8111-111111111111',
  project: {
    project_id: 'project-1',
    project_name: 'Visible project',
    client_id: 'private-client-id',
    contact_name_id: 'contact-1',
    client_name: 'Private client',
    contact_full_name: 'Private contact',
    contact_email: 'contact@example.test',
    client_location_email: 'location@example.test',
    budgeted_hours: 5400,
    client_portal_config: { show_budget_hours: true, show_tasks: true, show_phases: false },
  },
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: Function) => (projectId: string) => fn({ user_id: 'reader' }, { tenant: h.tenant }, projectId),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: { raw: (sql: string) => sql } }),
  withTransaction: async (_knex: unknown, run: (trx: unknown) => unknown) => run({}),
  tenantDb: (_knex: unknown, tenant: string) => ({
    tenantJoin: vi.fn(),
    table: (name: string) => {
      h.readTable(tenant, name);
      const data: Record<string, object[]> = {
        'projects as p': [h.project],
        contacts: [{ full_name: h.project.contact_full_name, email: h.project.contact_email }],
        client_locations: [{ email: h.project.client_location_email }],
        'project_tasks as t': [{ total_tasks: 1, closed_tasks: 1, task_name: 'Private task', updated_at: '2026-12-25' }],
        'time_entries as te': [{ spent_minutes: 60 }],
      };
      const rows = tenant === '11111111-1111-4111-8111-111111111111' ? data[name] ?? [] : [];
      const builder = {
        first: async () => rows[0],
        limit: async () => rows,
        select: () => builder,
        orderBy: () => builder,
        where: () => builder,
        whereRaw: () => builder,
      };
      return builder;
    },
  }),
}));
// The masked loader nulls what the decision hides, so the action only ever sees surviving values.
vi.mock('../lib/projectReadProjection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/projectReadProjection')>()),
  loadAuthorizedProjectProjections: async (_trx: unknown, tenant: string) => {
    if (tenant !== '11111111-1111-4111-8111-111111111111') return [];
    const decision = await h.authorize();
    if (!decision.allowed) return [];
    const hides = (field: string) => decision.redactedFields.some((name: string) => name.endsWith(field));
    const { client_name, contact_full_name, contact_email, client_location_email, ...stored } = h.project;
    return [{
      redactedFields: decision.redactedFields,
      project: {
        ...stored,
        client_name: hides('client_name') ? null : client_name,
        client_id: hides('client_name') ? null : stored.client_id,
        contact_name_id: hides('client_name') ? null : stored.contact_name_id,
        budgeted_hours: hides('budgeted_hours') ? null : stored.budgeted_hours,
      },
    }];
  },
}));
vi.mock('@alga-psa/tenancy/server', () => ({ resolveTenantAppBase: async () => ({ source: 'default' }) }));
vi.mock('@alga-psa/notifications/notifications/emailLocaleResolver', () => ({ resolveEmailLocale: async () => 'en' }));
vi.mock('@alga-psa/email', () => ({
  resolveTenantCompanyName: async () => 'Sender company',
  TenantEmailService: {
    getTenantEmailSettings: async () => ({}),
    getDefaultFromAddress: () => ({ email: 'sender@example.test' }),
  },
}));

// The recent-work and completion readers are covered against real SQL (projectReadRepairs.db.test.ts); here they
// only prove the action hands them the reader's redactions.
const recent = vi.hoisted(() => ({ metrics: vi.fn(), recently: vi.fn() }));
vi.mock('../lib/projectStatusUpdateRead', () => ({
  fetchProjectMetrics: recent.metrics,
  fetchRecentlyCompleted: recent.recently,
}));

import { getProjectStatusUpdateRecipient } from './projectStatusUpdateActions';

describe('project status update preview', () => {
  beforeEach(() => {
    h.tenant = '11111111-1111-4111-8111-111111111111';
    h.readTable.mockClear();
    h.authorize.mockReset().mockResolvedValue({ allowed: true, redactedFields: [] });
    recent.metrics.mockReset().mockResolvedValue({
      tasksTotal: 1, tasksClosed: 1, taskCompletionPercent: 100, budgetedHours: 90, spentHours: 1, budgetPercent: 1,
    });
    recent.recently.mockReset().mockResolvedValue(['Private task — Dec 25, 2026']);
  });

  it('updates the recipient, task names and hours from the current reader decision', async () => {
    expect(await getProjectStatusUpdateRecipient('project-1')).toMatchObject({
      clientName: 'Private client', recipientEmail: 'contact@example.test', budgetedHours: 90, spentHours: 1,
    });
    h.authorize.mockResolvedValue({
      allowed: true,
      redactedFields: ['clients.client_name', 'projects.budgeted_hours', 'project_tasks.task_name'],
    });
    const preview = await getProjectStatusUpdateRecipient('project-1');
    expect(preview).toMatchObject({
      projectName: 'Visible project', clientName: '', recipientName: '', recipientEmail: '',
      showBudgetHours: false, taskCompletionPercent: 100,
    });
    const reader = ['clients.client_name', 'projects.budgeted_hours', 'project_tasks.task_name'];
    expect(recent.recently).toHaveBeenLastCalledWith(expect.anything(), h.tenant, expect.anything(), expect.anything(), 'en', reader);
    expect(recent.metrics).toHaveBeenLastCalledWith(expect.anything(), h.tenant, expect.anything(), reader);
    expect(preview).not.toHaveProperty('budgetedHours');
    expect(preview).not.toHaveProperty('spentHours');
    expect(h.authorize).toHaveBeenCalledTimes(2);
  });

  it('refuses denied and cross-tenant reads before loading related preview data', async () => {
    h.authorize.mockResolvedValue({ allowed: false, redactedFields: [] });
    expect(await getProjectStatusUpdateRecipient('project-1')).toHaveProperty('actionError');
    expect(h.readTable.mock.calls).toEqual([]);
    h.tenant = 'other-tenant';
    expect(await getProjectStatusUpdateRecipient('project-1')).toHaveProperty('actionError');
    expect(h.authorize).toHaveBeenCalledTimes(1);
  });
});
