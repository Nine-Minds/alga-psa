import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { BillingCycleType } from '@alga-psa/types';
import { buildInvoiceProfileScope, resolveRecurringLineLandingProfile } from './invoiceProfileScope';

/** Resolve the calendar that invoices this line before reading client windows. */
export async function resolveRecurringLineSchedule(
  trx: Knex | Knex.Transaction,
  tenant: string,
  input: {
    clientId: string;
    clientCycle: BillingCycleType;
    lineProfileId?: string | null;
    contractProfileId?: string | null;
  },
): Promise<{ billingProfileId: string; isDefaultProfile: boolean; billingCycle: BillingCycleType }> {
  const profiles = await tenantDb(trx, tenant).table('client_billing_profiles')
    .where({ client_id: input.clientId })
    .select('billing_profile_id', 'is_default', 'is_active', 'bills_separately', 'billing_cycle');
  const defaultProfile = profiles.find((profile) => profile.is_default);
  if (!defaultProfile) {
    throw new Error(`Client ${input.clientId} has no default billing profile.`);
  }
  const scope = buildInvoiceProfileScope({
    billingProfileId: defaultProfile.billing_profile_id,
    defaultProfileId: defaultProfile.billing_profile_id,
    separatelyBillingProfileIds: profiles
      .filter((profile) => profile.is_active && profile.bills_separately)
      .map((profile) => profile.billing_profile_id),
  });
  const billingProfileId = resolveRecurringLineLandingProfile(input, scope);
  const profile = profiles.find((candidate) => candidate.billing_profile_id === billingProfileId)!;
  return {
    billingProfileId,
    isDefaultProfile: profile.is_default,
    // Matches createClientContractLineCycles: only separately billed profiles
    // override the client cycle; reporting-only segments use the default pass.
    billingCycle: (profile.is_active && profile.bills_separately
      ? profile.billing_cycle ?? input.clientCycle
      : input.clientCycle) as BillingCycleType,
  };
}
