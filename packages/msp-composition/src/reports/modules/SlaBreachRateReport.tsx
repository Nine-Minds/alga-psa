'use client';

import SlaBreachRateReport from '@alga-psa/sla/components/reports/SlaBreachRateReport';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/**
 * SLA breach rate by technician and by client, in the hub's detail pane.
 *
 * Response and resolution are reported separately here, each against its own denominator, which is the
 * figure the attainment report above it rolls into one compliance rate. The window comes from the hub's
 * header, so the URL describes the numbers on screen.
 */
export default function SlaBreachRateReportModule({ range }: ReportModuleProps) {
  return <SlaBreachRateReport hostedRange={useHostedWindow(range)} />;
}
