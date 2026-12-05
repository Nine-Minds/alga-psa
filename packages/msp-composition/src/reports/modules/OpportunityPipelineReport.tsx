'use client';

import { OpportunityReportsView } from '@alga-psa/opportunities/components/reports/OpportunityReportsView';

/**
 * The pipeline report in the hub's detail pane.
 *
 * The same component the Opportunities Reports tab mounts; the walk-through callbacks it takes there
 * belong to that screen's tab state, so in the hub the figures simply stand on their own and the
 * pop-out link goes back to Opportunities for the drill-down.
 */
export default function OpportunityPipelineReport() {
  return <OpportunityReportsView />;
}
