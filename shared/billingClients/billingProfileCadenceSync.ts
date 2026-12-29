import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';
import { lockTenantBilling } from './billingMutationLock';
import {
  buildLineInvoiceProfileResolver,
  loadLineCycleOverrides,
  PROFILE_CADENCE_COLUMNS,
  type ProfileCadenceRow,
} from './billingProfileCadence';
import { relabelLineFrequencies } from './clientCadenceLineFrequency';
import { getClientBillingCycleAnchor, retireUninvoicedBillingCycles } from './billingSchedule';
import { regenerateClientCadenceServicePeriodsForScheduleChange } from './clientCadenceScheduleRegeneration';

interface ClientProfileCadence {
  /** Cycles that differ from the client's, by the profile whose invoice they drive. */
  profileCycles: Map<string, BillingCycleType>;
  lineCycles: Map<string, BillingCycleType>;
}

async function loadClientProfileCadence(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
): Promise<ClientProfileCadence> {
  const db = tenantDb(trx, tenant);
  const profiles = await db.table('client_billing_profiles')
    .where({ client_id: clientId })
    .select(...PROFILE_CADENCE_COLUMNS) as ProfileCadenceRow[];
  const profileCycles = new Map<string, BillingCycleType>();
  if (!profiles.some((profile) => profile.billing_cycle)) return { profileCycles, lineCycles: new Map() };

  const client = await db.table('clients').where({ client_id: clientId }).first('billing_cycle');
  const resolve = buildLineInvoiceProfileResolver(profiles, client?.billing_cycle);
  for (const profile of profiles) {
    const landing = resolve({ lineProfileId: profile.billing_profile_id });
    if (landing.billingProfileId && landing.cycleOverride) {
      profileCycles.set(landing.billingProfileId, landing.cycleOverride);
    }
  }
  return { profileCycles, lineCycles: await loadLineCycleOverrides(trx, tenant, { clientIds: [clientId] }) };
}

function changedKeys(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
}

/**
 * Run a write that can change which billing cycle a client's lines bill on (a
 * profile's settings, or a line's or contract's profile) and rebuild the
 * unbilled service periods it moved. Billed and invoice-linked periods are
 * kept, and the frequency recorded on the lines follows, exactly as when the
 * client's own cycle changes.
 *
 * The billing lock comes first, as in every other billing write, so two of
 * these queue instead of deadlocking on the profile rows.
 */
export async function withProfileCadenceSync<T>(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string,
  write: () => Promise<T>,
): Promise<T> {
  await lockTenantBilling(trx, tenant);
  const before = await loadClientProfileCadence(trx, tenant, clientId);
  const result = await write();
  const after = await loadClientProfileCadence(trx, tenant, clientId);

  for (const billingProfileId of changedKeys(before.profileCycles, after.profileCycles)) {
    await retireUninvoicedBillingCycles(trx, tenant, clientId, billingProfileId);
  }
  const movedLineIds = changedKeys(before.lineCycles, after.lineCycles);
  if (movedLineIds.length > 0) {
    const { billingCycle, anchor } = await getClientBillingCycleAnchor(trx, tenant, clientId);
    await relabelLineFrequencies(trx, tenant, movedLineIds.map((contractLineId) => ({
      contractLineId,
      previousCycle: before.lineCycles.get(contractLineId) ?? billingCycle,
      nextCycle: after.lineCycles.get(contractLineId) ?? billingCycle,
    })));
    await regenerateClientCadenceServicePeriodsForScheduleChange(trx, { tenant, clientId, billingCycle, anchor });
  }
  return result;
}
