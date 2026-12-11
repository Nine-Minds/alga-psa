import { processRmmAlertEvent } from '@alga-psa/shared/rmm/alerts/processRmmAlertEvent';
import type { RmmAlertProcessingContext } from '@alga-psa/shared/rmm/alerts/contracts';
import { mapXcitiumAlertBatch } from './alertAdapter';
import { fetchXcitiumSecurityAlertEvents, type XcitiumSecurityAlertReader, type XcitiumSecurityAlertScope } from './securityAlerts';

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

/** Research entry point, not exposed by a route, action or scheduler.
 * Support confirmed this list API is internal (2026-12-03). Keep disconnected;
 * production alerts require a supported alternative source.
 */
export async function processXcitiumSecurityAlerts(
  ctx: RmmAlertProcessingContext, reader: XcitiumSecurityAlertReader, scope: XcitiumSecurityAlertScope,
) {
  const events = await fetchXcitiumSecurityAlertEvents(reader, scope);
  const outcomes = [];
  for (const event of events) outcomes.push(await processRmmAlertEvent(ctx, event));
  return outcomes;
}
