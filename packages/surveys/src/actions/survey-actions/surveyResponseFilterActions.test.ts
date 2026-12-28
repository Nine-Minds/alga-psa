import { expect, it, vi } from 'vitest';
import { getSurveyFilterOptions } from './surveyResponseFilterActions';

const { user, knex, refusal, scoped } = vi.hoisted(() => ({
  user: { user_id: 'viewer' }, knex: { raw: vi.fn() }, refusal: vi.fn(), scoped: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: Function) => () => fn(user, { tenant: 'tenant' }),
}));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex }) }));
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({ reportAccessRefusal: refusal }));
vi.mock('@alga-psa/reporting/lib/reports/clientScope', () => ({ clientScopedTenantDb: scoped }));

it('returns no associations or configuration when the report is denied', async () => {
  refusal.mockResolvedValueOnce({ permissionError: 'denied' });
  const calls = scoped.mock.calls.length;
  expect(await getSurveyFilterOptions()).toEqual({ templates: [], technicians: [] });
  expect(refusal).toHaveBeenCalledWith(user, 'tenant', 'csat-analytics', knex);
  expect(scoped).toHaveBeenCalledTimes(calls);
});

it('derives technicians through the viewer’s scoped responses, passing through only template configuration', async () => {
  const table = vi.fn((root: string) => {
    const rows = root === 'survey_responses as sr' ? [{ user_id: 'allowed', full_name: 'Alex' }] : [];
    const query = {
      where: () => query, whereNotNull: () => query, distinct: () => query,
      select: () => query, orderBy: () => rows,
    };
    return query;
  });
  scoped.mockResolvedValueOnce({ table, tenantJoin: vi.fn() });
  expect((await getSurveyFilterOptions()).technicians).toEqual([{ value: 'allowed', label: 'Alex' }]);
  expect(scoped).toHaveBeenCalledWith(knex, 'tenant', user, {
    reportId: 'csat-analytics', dataResources: expect.objectContaining({ survey_responses: ['ticket', 'project'], survey_templates: [] }),
  });
});
