'use client';

import { OpportunityReportsView } from '@alga-psa/opportunities/components/reports/OpportunityReportsView';
import { HOSTED_SNAPSHOT } from './hostedModule';

/**
 * The pipeline report in the hub's detail pane.
 *
 * The same component the Opportunities Reports tab mounts; the walk-through callbacks it takes there
 * belong to that screen's tab state, so in the hub the figures simply stand on their own and the
 * pop-out link goes back to Opportunities for the drill-down. A snapshot, so the hosted window is
 * open-ended: all it tells the report is that the hub's header owns the buttons.
 */
export default function OpportunityPipelineReport() {
  return <OpportunityReportsView hostedRange={HOSTED_SNAPSHOT} />;
}
