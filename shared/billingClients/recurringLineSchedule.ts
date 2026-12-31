import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';
import {
  buildLineInvoiceProfileResolver,
  PROFILE_CADENCE_COLUMNS,
  type ProfileCadenceRow,
} from './billingProfileCadence';

/**
 * Resolve the service calendar of a client-cadence line: the client's cycle,
 * or the cycle of the billing profile whose invoice the line lands on when that
 * profile sets its own. A profile without its own cycle does not move the
 * line's service/allowance period off the default calendar.
 */
export async function resolveRecurringLineSchedule(
  trx: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    clientCycle: BillingCycleType;
    contractLineId: string;
  },
): Promise<{ billingProfileId: string | null; isDefaultProfile: boolean; billingCycle: BillingCycleType }> {
  const db = tenantDb(trx, tenant);
  const profiles = await db.table('client_billing_profiles')
    .where({ client_id: input.clientId })
    .select(...PROFILE_CADENCE_COLUMNS) as ProfileCadenceRow[];
  const defaultProfile = profiles.find((profile) => profile.is_default);

  if (profiles.some((profile) => profile.billing_cycle)) {
    const query = db.table('contract_lines as cl');
    db.tenantJoin(query, 'client_contracts as cc', 'cc.contract_id', 'cl.contract_id');
    const line = await query
      .where({ 'cl.contract_line_id': input.contractLineId, 'cc.client_id': input.clientId })
      .orderBy('cc.is_active', 'desc')
      .first({ line_profile_id: 'cl.billing_profile_id', contract_profile_id: 'cc.billing_profile_id' });
    if (line) {
      const landing = buildLineInvoiceProfileResolver(profiles, input.clientCycle)({
        lineProfileId: line.line_profile_id,
        contractProfileId: line.contract_profile_id,
      });
      return {
        billingProfileId: landing.billingProfileId,
        isDefaultProfile: landing.isDefaultProfile,
        billingCycle: landing.cycleOverride ?? input.clientCycle,
      };
    }
  }
  // Pre-profile clients retain their legacy calendar. Reads must not provision
  // a profile or prevent usage recording while profile adoption is incomplete.
  return {
    billingProfileId: defaultProfile?.billing_profile_id ?? null,
    isDefaultProfile: true,
    billingCycle: input.clientCycle,
  };
}
