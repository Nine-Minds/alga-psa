'use client';

import { GhostUsageReport } from '@alga-psa/inventory/components/GhostUsageReport';
import { useHostedWindow } from './hostedModule';
import type { ReportModuleProps } from '../reportModules';

/**
 * Ghost usage in the hub's detail pane.
 *
 * The CE funnel, the candidates and the worklist, on the hub's window. The EE/AI triage lane's server
 * actions live in `server/src` (edition + add-on + tenant opt-in), which a package cannot import, so
 * that lane stays on `/msp/inventory/ghost-usage` — the header's "Open on its own screen" link.
 */
export default function InventoryGhostUsageReport({ range, context, onContextChange }: ReportModuleProps) {
  return <GhostUsageReport hostedRange={useHostedWindow(range)} initialFilters={context?.filters}
    onFiltersChange={(filters) => onContextChange?.({ filters })} />;
}
