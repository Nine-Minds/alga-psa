import { z } from 'zod';
import type { NormalizedRmmAlertEvent } from '@alga-psa/shared/rmm/alerts/contracts';
import { XcitiumError } from './contracts';

/** INTERNAL seam for a future verified transport, NOT a claimed Xcitium wire format.
 * RMM, AV, EDR and ITDR may reuse IDs, so scope identity by product and company.
 * No absence-based resolution or outbound writes are supported in this preview.
 */
const observationSchema = z.object({
  id: z.string().min(1).max(100), companyId: z.string().min(1).max(100),
  product: z.enum(['rmm', 'av', 'edr', 'itdr']),
  status: z.enum(['active', 'acknowledged', 'resolved', 'closed']),
  severity: z.enum(['critical', 'major', 'moderate', 'minor', 'none']),
  occurredAt: z.string().datetime({ offset: true }),
  deviceId: z.string().min(1).optional(), message: z.string().max(10000),
});
export type XcitiumAlertObservation = z.infer<typeof observationSchema>;

export function mapXcitiumAlertObservation(
  input: unknown, context: { tenantId: string; integrationId: string },
): NormalizedRmmAlertEvent {
  const parsed = observationSchema.safeParse(input);
  if (!parsed.success) throw new XcitiumError('Invalid Xcitium alert observation.');
  const alert = parsed.data;
  const externalAlertId = `${alert.product}:${encodeURIComponent(alert.companyId)}:${encodeURIComponent(alert.id)}`;
  if (externalAlertId.length > 255) throw new XcitiumError('Xcitium alert identity exceeds the supported length.');
  return {
    ...context, provider: 'xcitium', externalAlertId,
    kind: alert.status === 'resolved' || alert.status === 'closed' ? 'reset'
      : alert.status === 'acknowledged' ? 'acknowledged' : 'triggered',
    externalOrganizationId: alert.companyId, externalDeviceId: alert.deviceId,
    sourceType: alert.product, severity: alert.severity, occurredAt: alert.occurredAt,
    message: alert.message, raw: { product: alert.product, status: alert.status },
  };
}

/** Validate the WHOLE batch before any caller submits events to the pipeline.
 * Failed/partial fetches must not produce even an explicit reset from a batch
 * whose ordering or completeness could not be established.
 */
export function mapXcitiumAlertBatch(
  batch: { complete: boolean; observations: unknown[] }, context: { tenantId: string; integrationId: string },
): NormalizedRmmAlertEvent[] {
  if (batch.complete !== true) throw new XcitiumError('Incomplete Xcitium alert batch. No alerts were processed.');
  return batch.observations.map(input => mapXcitiumAlertObservation(input, context));
}
