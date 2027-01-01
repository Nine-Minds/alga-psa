// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
const { query, options, t } = vi.hoisted(() => ({
  query: vi.fn(async () => ({ trend: [], metrics: {} })),
  options: vi.fn(async () => ({ templates: [{ value: 'template-1', label: 'Customer survey' }], technicians: [{ value: 'tech-1', label: 'Alex' }] })),
  t: (key: string, opts?: any) => opts?.defaultValue ?? key,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({ getSurveyDashboardData: query }));
vi.mock('../../actions/survey-actions/surveyResponseFilterActions', () => ({ getSurveyFilterOptions: options }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t }),
  useFormatters: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10) }),
  useOptionalI18n: () => null,
}));
vi.mock('@alga-psa/ui/lib/reportCsv', () => ({ useRegisterReportCsv: vi.fn() }));
vi.mock('@alga-psa/ui/components/CustomSelect', () => ({ default: ({ id, value, onValueChange, options }: any) => <select id={id} value={value ?? 'all'} onChange={e => onValueChange(e.target.value)}>{options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}</select> }));
vi.mock('@alga-psa/ui/components/Button', () => ({ Button: ({ children, onClick, id }: any) => <button id={id} onClick={onClick}>{children}</button> }));
vi.mock('@alga-psa/ui/components/Card', () => { const Box = ({ children }: any) => <div>{children}</div>; return { Card: Box, CardContent: Box, CardHeader: Box, CardTitle: Box }; });
vi.mock('@alga-psa/ui/components/LoadingIndicator', () => ({ default: () => null }));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ PrintButton: () => null }));
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: () => null }));
vi.mock('./ResponseAnalyticsChart', () => ({ default: () => null }));
vi.mock('./ExportOptions', () => ({ default: () => null }));
vi.mock('../SurveyPrintReport', () => ({ default: () => null }));
vi.mock('../SurveyReportNoAccess', () => ({ default: () => null }));
import SurveyAnalyticsView from './SurveyAnalyticsView';
afterEach(() => { cleanup(); query.mockClear(); });
it('displays scheduled filters and applies them at once and resets the actual query without overriding the hub window', async () => {
  const onFiltersChange = vi.fn();
  const range = { from: '2026-11-01', to: '2026-11-30' };
  const { rerender } = render(<SurveyAnalyticsView hostedRange={range} onFiltersChange={onFiltersChange} filters={{ templateId: 'template-1', technicianId: 'tech-1' }} />);
  const template = () => document.getElementById('survey-analytics-filter-template-id') as HTMLSelectElement;
  const technician = () => document.getElementById('survey-analytics-filter-technician-id') as HTMLSelectElement;
  await waitFor(() => expect(template()?.value).toBe('template-1'));
  expect(technician().value).toBe('tech-1');
  expect(document.getElementById('survey-analytics-filter-period')).toBeNull();
  expect(query).toHaveBeenLastCalledWith({ templateId: 'template-1', technicianId: 'tech-1', startDate: range.from, endDate: range.to });
  fireEvent.change(template(), { target: { value: 'all' } });
  await waitFor(() => expect(query).toHaveBeenLastCalledWith({ technicianId: 'tech-1', startDate: '2026-11-01', endDate: '2026-11-30' }));
  expect(onFiltersChange).toHaveBeenLastCalledWith({ technicianId: 'tech-1' });
  fireEvent.click(screen.getByText('Reset'));
  await waitFor(() => expect(query).toHaveBeenLastCalledWith({ startDate: range.from, endDate: range.to }));
  expect(onFiltersChange).toHaveBeenLastCalledWith({});
  expect(template().value).toBe('all');
  expect(technician().value).toBe('all');
  rerender(<SurveyAnalyticsView hostedRange={range} onFiltersChange={onFiltersChange} filters={{ templateId: 'template-1' }} />);
  await waitFor(() => expect(template().value).toBe('template-1'));
  await waitFor(() => expect(query).toHaveBeenLastCalledWith({ templateId: 'template-1', startDate: range.from, endDate: range.to }));
});

it('keeps a linked selection visible when its picker option no longer exists', async () => {
  render(<SurveyAnalyticsView hostedRange={{ from: '2026-11-01', to: '2026-11-30' }} filters={{ templateId: 'retired-template', technicianId: 'former-technician' }} />);
  await waitFor(() => expect((document.getElementById('survey-analytics-filter-template-id') as HTMLSelectElement)?.value).toBe('retired-template'));
  expect((document.getElementById('survey-analytics-filter-technician-id') as HTMLSelectElement).value).toBe('former-technician');
  fireEvent.click(screen.getByText('Reset'));
  await waitFor(() => expect(query).toHaveBeenLastCalledWith({ startDate: '2026-11-01', endDate: '2026-11-30' }));
});

it('keeps a filter change when async filter options arrive afterward', async () => {
  let resolveOptions!: (value: { templates: Array<{ value: string; label: string }>; technicians: Array<{ value: string; label: string }> }) => void;
  options.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOptions = resolve;
      }),
  );

  render(
    <SurveyAnalyticsView
      hostedRange={{ from: '2026-11-01', to: '2026-11-30' }}
      filters={{ templateId: 'template-1', technicianId: 'tech-1' }}
    />,
  );

  const template = () => document.getElementById('survey-analytics-filter-template-id') as HTMLSelectElement;
  await waitFor(() => expect(template()?.value).toBe('template-1'));

  fireEvent.change(template(), { target: { value: 'all' } });
  await act(async () => {
    resolveOptions({
      templates: [{ value: 'template-1', label: 'Customer survey' }],
      technicians: [{ value: 'tech-1', label: 'Alex' }],
    });
  });

  expect(template().value).toBe('all');
  await waitFor(() => expect(query).toHaveBeenLastCalledWith({ technicianId: 'tech-1', startDate: '2026-11-01', endDate: '2026-11-30' }));
});
