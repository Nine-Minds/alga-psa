import { isCapabilityServed } from '@alga-psa/core/capability';

/**
 * Whether the seat shape is released for the tenant: the `co-managed-seat` capability is served
 * (forced on or off by `FORCE_CAPABILITIES=co-managed-seat:on|off`, otherwise durable seat
 * participation). The one gate for every seat surface: the technician's list views, the MSP list's
 * responsibility column and filter, the ticket screen's chip and handoff, and the SLA pause.
 */
export async function coManagedSeatReleased(tenant: string): Promise<boolean> {
  return isCapabilityServed('co-managed-seat', tenant);
}
