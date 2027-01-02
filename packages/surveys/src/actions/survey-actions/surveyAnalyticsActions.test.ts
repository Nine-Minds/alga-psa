import { expect, it, vi } from 'vitest';
import { getSurveyQuestionDistributions } from './surveyAnalyticsActions';

const { gate, scope, distributions } = vi.hoisted(() => ({
  gate: vi.fn(), scope: vi.fn(), distributions: vi.fn(),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: Function) => (filters: unknown) => fn('viewer', { tenant: 'tenant' }, filters),
}));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: async () => ({ knex: 'connection' }) }));
vi.mock('@alga-psa/reporting/catalog/assertReportAccess', () => ({ reportAccessRefusal: gate }));
vi.mock('@alga-psa/reporting/lib/reports/clientScope', () => ({ clientScopedTenantDb: scope }));
vi.mock('../../services/SurveyAnalyticsService', () => ({ default: { getQuestionDistributions: distributions } }));

it('applies the dashboard gate and scoped database even for a linked client filter', async () => {
  const filters = { clientId: 'outside-scope' };
  gate.mockResolvedValueOnce({ permissionError: 'denied' });
  expect(await getSurveyQuestionDistributions(filters)).toEqual({ permissionError: 'denied' });
  expect(gate).toHaveBeenCalledWith('viewer', 'tenant', 'csat-dashboard', 'connection');
  expect(distributions).not.toHaveBeenCalled();
  scope.mockResolvedValueOnce('restricted');
  await getSurveyQuestionDistributions(filters);
  expect(scope).toHaveBeenCalledWith('connection', 'tenant', 'viewer', { reportId: 'csat-dashboard', dataResources: expect.objectContaining({ survey_responses: ['ticket', 'project'], survey_form_versions: [] }) });
  expect(distributions).toHaveBeenCalledWith({ conn: 'connection', db: 'restricted' }, 'tenant', filters);
});
