import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';

/**
 * Resolve the client-cadence service calendar, independently of invoice routing.
 * Synchronization, valuation and cadence displays use clients.billing_cycle.
 * A separate invoice profile does not change the line's service/allowance period;
 * using its calendar here would change charges when service periods materialize.
 */
export async function resolveRecurringLineSchedule(
  trx: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    clientCycle: BillingCycleType;
  },
): Promise<{ billingProfileId: string | null; isDefaultProfile: boolean; billingCycle: BillingCycleType }> {
  const profiles = await tenantDb(trx, tenant).table('client_billing_profiles')
    .where({ client_id: input.clientId })
    .select('billing_profile_id', 'is_default');
  const defaultProfile = profiles.find((profile) => profile.is_default);
  // Pre-profile clients retain their legacy calendar. Reads must not provision
  // a profile or prevent usage recording while profile adoption is incomplete.
  return {
    billingProfileId: defaultProfile?.billing_profile_id ?? null,
    isDefaultProfile: true,
    billingCycle: input.clientCycle,
  };
}
