'use client';

import { WriteOffsReport } from '@alga-psa/inventory/components/WriteOffsReport';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/**
 * Write-offs in the hub's detail pane.
 *
 * `/msp/inventory/write-offs` server-renders its first payload; here the view fetches the hub's
 * window itself, so it starts with none.
 */
export default function InventoryWriteOffsReport({ range }: ReportModuleProps) {
  return <WriteOffsReport initialData={null} hostedRange={useHostedWindow(range)} />;
}
