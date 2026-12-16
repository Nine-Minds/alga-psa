'use client';

import BillingProfitabilityReport from '@alga-psa/billing/components/billing-dashboard/reports/ProfitabilityReport';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/** Profitability in the hub's detail pane, on the hub's window rather than its own Start/End form. */
export default function ProfitabilityReport({ range }: ReportModuleProps) {
  return <BillingProfitabilityReport hostedRange={useHostedWindow(range)} />;
}
