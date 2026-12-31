import { z } from 'zod';
import type { NormalizedRmmAlertEvent, NormalizedRmmAlertSeverity } from '@alga-psa/shared/rmm/alerts/contracts';
import { XcitiumError } from './contracts';

// Wire fields observed in the vendor's AlertResultController (2026-12-01).
// Support confirmed on 2026-12-03 that this endpoint is internal, with no public
// alert API. Retained research only: do not register a runtime poller or implement
// browser-session authentication. A supported alternative transport is required.
const identity = z.union([z.number().int().positive().safe(), z.string().min(1).max(100)])
  .transform(String);
const cursor = z.object({ id: identity.optional() }).strict().nullable();
const alertSchema = z.object({
  id: identity, customer_id: identity, endpoint_id: identity.nullish(),
  status: z.union([z.literal(1), z.literal(3)]),
  component: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(255)]),
  alert_name: z.string().trim().min(1).max(10000), device: z.string().max(1024).nullish(),
  data: z.object({ score: z.number().finite().min(0).max(10) }),
});
const pageSchema = z.object({ result: z.object({
  items: z.array(alertSchema).max(200), next_key: cursor, prev_key: cursor,
}) });

export interface XcitiumSecurityAlertRequest {
  filters: { from_time: number; score: [number, number]; status: null };
  page_size: number;
  prev_key: Record<string, never>;
  next_key: { id: string } | Record<string, never>;
  is_next: true | null;
  beta: false;
}

/** Research reader contract; not a vendor-supported transport.
 * Any reader must bind these reads to one customer.
 * No browser cookies, session switching or outbound alert mutations here.
 */
export interface XcitiumSecurityAlertReader {
  getActiveCustomerInfo(): Promise<unknown>;
  listAlerts(request: XcitiumSecurityAlertRequest): Promise<unknown>;
}

export interface XcitiumSecurityAlertScope {
  tenantId: string;
  integrationId: string;
  securityCustomerId: string;
  /** Explicit mapping, not an assumption that the two products share IDs. */
  endpointManagerCompanyId: string;
  /** Poll start time; list rows do not establish a status-change timestamp. */
  observedAt: string;
  fromTime: number;
}

const components: Record<number, string> = {
  1: 'Antivirus', 2: 'Containment', 3: 'Application Control', 4: 'Autoruns Control',
  5: 'Virtual Desktop', 6: 'Containment Activity', 255: 'EXDR',
};

// Alga severity policy for Xcitium's 0–10 score, not vendor severity labels.
function severity(score: number): NormalizedRmmAlertSeverity {
  return score >= 9 ? 'critical' : score >= 7 ? 'major' : score >= 4 ? 'moderate' : score > 0 ? 'minor' : 'none';
}

/** Collect and validate all pages before returning any events to shared ingestion.
 * Missing/expired/filtered alerts NEVER produce synthetic resets.
 */
export async function fetchXcitiumSecurityAlertEvents(
  reader: XcitiumSecurityAlertReader, scope: XcitiumSecurityAlertScope,
): Promise<NormalizedRmmAlertEvent[]> {
  const checked = z.object({
    tenantId: z.string().min(1), integrationId: z.string().min(1),
    securityCustomerId: identity, endpointManagerCompanyId: identity,
    observedAt: z.string().datetime({ offset: true }), fromTime: z.number().int().nonnegative().safe(),
  }).safeParse(scope);
  if (!checked.success || scope.fromTime > Date.parse(scope.observedAt)) {
    throw new XcitiumError('Invalid Xcitium security alert scope or polling window.');
  }
  const verifyCustomer = async () => {
    const result = z.object({ result: z.object({ id: identity }) }).safeParse(await reader.getActiveCustomerInfo());
    if (!result.success || result.data.result.id !== scope.securityCustomerId) {
      throw new XcitiumError('The Xcitium security customer changed or could not be verified. No alerts were processed.');
    }
  };
  const events: NormalizedRmmAlertEvent[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let nextKey: XcitiumSecurityAlertRequest['next_key'] = {};
  try {
    await verifyCustomer();
    for (let page = 0; page < 100; page++) {
      const response = await reader.listAlerts({
        // Include both states: an open-only query cannot observe closure.
        filters: { from_time: scope.fromTime, score: [0, 10], status: null },
        page_size: 200, prev_key: {}, next_key: nextKey, is_next: page === 0 ? null : true, beta: false,
      });
      const parsed = pageSchema.safeParse(response);
      if (!parsed.success || (response as { status?: unknown })?.status === false) {
        throw new XcitiumError('Xcitium returned invalid security alert data or pagination. No alerts were processed.');
      }
      for (const alert of parsed.data.result.items) {
        if (alert.customer_id !== scope.securityCustomerId || seen.has(alert.id)) {
          throw new XcitiumError('Xcitium returned another customer’s alerts or repeated alert IDs. No alerts were processed.');
        }
        seen.add(alert.id);
        const externalAlertId = `security:${encodeURIComponent(alert.customer_id)}:${encodeURIComponent(alert.id)}`;
        if (externalAlertId.length > 255) throw new XcitiumError('Xcitium security alert identity exceeds the supported length.');
        events.push({
          tenantId: scope.tenantId, integrationId: scope.integrationId, provider: 'xcitium',
          externalAlertId, conditionIdentity: externalAlertId,
          externalOrganizationId: scope.endpointManagerCompanyId,
          // Security endpoint IDs are not yet verified as Endpoint Manager IDs.
          // Preserve the source ID for future verified linking, not asset matching.
          deviceName: alert.device ?? undefined,
          kind: alert.status === 3 ? 'reset' : 'triggered',
          sourceType: alert.component === 1 ? 'av' : 'xcitium_security',
          alertClass: components[alert.component], severity: severity(alert.data.score),
          message: alert.alert_name, occurredAt: scope.observedAt,
          raw: { securityCustomerId: alert.customer_id, securityEndpointId: alert.endpoint_id ?? null,
            component: alert.component, score: alert.data.score, status: alert.status },
        });
      }
      const next = parsed.data.result.next_key?.id;
      if (!next) {
        await verifyCustomer();
        return events;
      }
      if (!parsed.data.result.items.length || cursors.has(next)) {
        throw new XcitiumError('Xcitium security alert pagination did not advance. No alerts were processed.');
      }
      cursors.add(next);
      nextKey = { id: next };
    }
    throw new XcitiumError('Xcitium security alert pagination exceeded the supported limit. No alerts were processed.');
  } catch (error) {
    if (error instanceof XcitiumError) throw error;
    // Never expose transport errors containing headers, sessions or raw payloads.
    throw new XcitiumError('Unable to read complete Xcitium security alerts. No alerts were processed.');
  }
}
