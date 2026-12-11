// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import { toCsv } from '@alga-psa/ui/lib/csv';
import type { SurveyDashboardData } from '@alga-psa/types';

// The views import their server actions; the CSV builders beside them are pure, so the actions are
// stubbed rather than loaded (it would pull the database, and the report catalog, in).
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({
  getSurveyDashboardData: vi.fn(),
}));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyAnalyticsActions', () => ({
  getSurveyQuestionDistributions: vi.fn(),
}));

const { buildSurveyDashboardCsv } = await import('./dashboard/SurveyDashboardView');
const { buildSurveyAnalyticsCsv } = await import('./analytics/SurveyAnalyticsView');

const t = ((key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key) as never;

const data: SurveyDashboardData = {
  metrics: {
    totalInvitations: 40,
    totalResponses: 12,
    responseRate: 30,
    averageRating: 4.5,
    outstandingInvitations: 28,
    recentNegativeResponses: 1,
  },
  trend: [
    { date: '2026-03-01', averageRating: 4, responseCount: 5 },
    { date: '2026-03-02', averageRating: null, responseCount: 0 },
  ],
  distribution: [{ rating: 5, count: 7, percentage: 58.3 }],
  topIssues: [],
  recentResponses: [
    {
      responseId: 'r-1',
      ticketId: 'tk-1',
      ticketNumber: '1042',
      clientName: 'Munchkin Co',
      contactName: 'Dorothy Gale',
      rating: 2,
      comment: 'Took a while, but fixed',
      submittedAt: '2026-03-02T11:00:00.000Z',
      technicianName: 'Tin Man',
    },
  ],
};

/**
 * CSAT is mounted in the reports hub now, so the hub's Export CSV needs a document from both views.
 * The column labels are the print report's, so the file and the paper read the same.
 */
describe('CSAT report CSVs', () => {
  it('exports the dashboard metrics, trend, rating split and recent responses', () => {
    const csv = toCsv(buildSurveyDashboardCsv(data, t));

    expect(csv).toContain('Invitations,Responses,Response Rate,Average Rating,Outstanding,Recent Negative');
    expect(csv).toContain('40,12,30,4.5,28,1');
    // A day with no rated response exports an empty cell, not a zero that would drag an average down.
    expect(csv).toContain('2026-03-02,,0');
    expect(csv).toContain('5,7,58.3');
    expect(csv).toContain('1042,Munchkin Co,2,Tin Man,"Took a while, but fixed"');
  });

  it('neutralises a comment a respondent typed as a formula', () => {
    const withFormula: SurveyDashboardData = {
      ...data,
      recentResponses: [{ ...data.recentResponses[0], comment: '=HYPERLINK("http://evil","Click")' }],
    };

    const csv = toCsv(buildSurveyDashboardCsv(withFormula, t));

    // Prefixed with a single quote, so opening the file in Excel or Sheets reads it as text.
    expect(csv).toContain('"\'=HYPERLINK(""http://evil"",""Click"")"');
    expect(csv).not.toContain(',=HYPERLINK');
  });

  it('exports the analytics trend point by point', () => {
    const document = buildSurveyAnalyticsCsv(data, t);
    const csv = toCsv(document);

    expect(document.filename).toBe('csat-analytics');
    expect(csv).toContain('Date,Average Rating,Responses,Response Rate');
    expect(csv).toContain('2026-03-01,4,5,30');
  });
});
