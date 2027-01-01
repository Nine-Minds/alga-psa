'use client';

import SurveyDashboardView from '@alga-psa/surveys/components/dashboard/SurveyDashboardView';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/** The CSAT dashboard in the hub's detail pane — the same view `/msp/surveys/dashboard` renders. */
export default function CsatDashboardReport({ range, context }: ReportModuleProps) {
  return <SurveyDashboardView hostedRange={useHostedWindow(range)} filters={context?.filters} />;
}
