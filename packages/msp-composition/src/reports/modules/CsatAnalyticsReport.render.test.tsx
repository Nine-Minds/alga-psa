// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyResponseFilterActions', () => ({ getSurveyFilterOptions: options }));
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
vi.mock('@alga-psa/ui/components/ClientPicker', () => ({ ClientPicker: ({ id, selectedClientId, onSelect }: any) =>
  <input id={id} value={selectedClientId ?? ''} onChange={e => onSelect(e.target.value)} /> }));
vi.mock('@alga-psa/surveys/components/analytics/ResponseAnalyticsChart', () => ({ default: () => null }));
vi.mock('@alga-psa/surveys/components/analytics/ExportOptions', () => ({ default: () => null }));
vi.mock('@alga-psa/surveys/components/SurveyPrintReport', () => ({ default: () => null }));
vi.mock('@alga-psa/surveys/components/SurveyReportNoAccess', () => ({ default: () => null }));
import CsatAnalyticsReport from './CsatAnalyticsReport';
import { parseReportLinkContext, serializeReportLinkContext } from '@alga-psa/reporting/lib/schedulable/reportLinkContext';

const clientId = '22222222-2222-4222-8222-222222222222';
const technicianId = '11111111-1111-4111-8111-111111111111';
const range = { from: '2026-11-01', to: '2026-11-30' };

afterEach(() => { cleanup(); query.mockClear(); });

it('round-trips applied and reset CSAT filters through the live report URL', async () => {
  options.mockResolvedValue({ templates: [], technicians: [{ value: technicianId, label: 'Alex' }] });
  function LinkedReport({ initialContext }: { initialContext?: string }) {
    const [context, setContext] = React.useState(() => parseReportLinkContext('csat-analytics', initialContext));
    const serialized = serializeReportLinkContext(context);
    return <>
      <a data-testid="popout" href={`/msp/reports/csat-analytics${serialized ? `?context=${encodeURIComponent(serialized)}` : ''}`}>Open report</a>
      <CsatAnalyticsReport range={range} context={context} onContextChange={setContext} />
    </>;
  }
  const urlContext = () => new URL(screen.getByTestId('popout').getAttribute('href')!, 'https://example.test').searchParams.get('context') ?? undefined;
  const technician = () => document.getElementById('survey-analytics-filter-technician-id') as HTMLSelectElement;
  const mounted = render(<LinkedReport initialContext={serializeReportLinkContext({ filters: { technicianId } })} />);
  await waitFor(() => expect(technician()?.value).toBe(technicianId));
  fireEvent.click(screen.getByText('Reset'));
  await waitFor(() => expect(query).toHaveBeenLastCalledWith({ startDate: range.from, endDate: range.to }));
  expect(urlContext()).toBeUndefined();
  // Refresh or pop out using the context emitted by the displayed report.
  const resetContext = urlContext();
  mounted.unmount();
  const refreshed = render(<LinkedReport initialContext={resetContext} />);
  await waitFor(() => expect(technician()?.value).toBe('all'));
  fireEvent.change(technician(), { target: { value: technicianId } });
  fireEvent.change(document.getElementById('survey-analytics-filter-client-id')!, { target: { value: clientId } });
  await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ technicianId })));
  expect(parseReportLinkContext('csat-analytics', urlContext())?.filters).toEqual({ technicianId, clientId });
  const appliedContext = urlContext();
  refreshed.unmount();
  render(<LinkedReport initialContext={appliedContext} />);
  await waitFor(() => expect(technician()?.value).toBe(technicianId));
  expect(query).toHaveBeenLastCalledWith({ technicianId, clientId, startDate: range.from, endDate: range.to });
});
