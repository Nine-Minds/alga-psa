'use client';

import SurveyAnalyticsView from '@alga-psa/surveys/components/analytics/SurveyAnalyticsView';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/** CSAT analytics in the hub's detail pane — the same view `/msp/surveys/analytics` renders. */
export default function CsatAnalyticsReport({ range, context, onContextChange }: ReportModuleProps) {
  return <SurveyAnalyticsView hostedRange={useHostedWindow(range)} filters={context?.filters}
    onFiltersChange={(filters) => onContextChange?.({ ...context, filters: { ...filters } })} />;
}
