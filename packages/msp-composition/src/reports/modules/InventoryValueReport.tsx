'use client';

import { InventoryValueReport } from '@alga-psa/inventory/components/InventoryValueReport';
import { HOSTED_SNAPSHOT } from './hostedModule';

/**
 * Stock on hand valued at cost, in the hub's detail pane.
 *
 * The same component `/msp/inventory/value` mounts. It has no window of its own — the valuation is of
 * what is on the shelf now — so it takes the open-ended hosted window purely to say that the hub's
 * header owns the title and the export buttons.
 */
export default function InventoryValueReportModule() {
  return <InventoryValueReport hostedRange={HOSTED_SNAPSHOT} />;
}
