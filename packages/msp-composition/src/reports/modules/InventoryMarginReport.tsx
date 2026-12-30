'use client';

import { MarginReport } from '@alga-psa/inventory/components/MarginReport';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/** The inventory margin report in the hub's detail pane; `/msp/inventory/margin` keeps working too. */
export default function InventoryMarginReport({ range }: ReportModuleProps) {
  return <MarginReport hostedRange={useHostedWindow(range)} />;
}
