import { processRmmAlertEvent } from '@alga-psa/shared/rmm/alerts/processRmmAlertEvent';
import type { RmmAlertProcessingContext } from '@alga-psa/shared/rmm/alerts/contracts';
import { mapXcitiumAlertBatch } from './alertAdapter';

/** Internal entry point for a future verified transport; no route or poller calls
 * this yet. Shared rules own ticket creation, deduplication and automatic closure.
 */
export async function processXcitiumAlertBatch(
  ctx: RmmAlertProcessingContext,
  scope: { tenantId: string; integrationId: string },
  batch: Parameters<typeof mapXcitiumAlertBatch>[0],
) {
  const events = mapXcitiumAlertBatch(batch, scope);
  const outcomes = [];
  for (const event of events) outcomes.push(await processRmmAlertEvent(ctx, event));
  return outcomes;
}
