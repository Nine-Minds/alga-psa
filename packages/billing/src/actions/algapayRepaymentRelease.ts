import { withAuth } from '@alga-psa/auth';
import { createTenantKnex } from '@alga-psa/db';
import { releaseAlgaPayRepayment, type RepaymentReleaseResult } from '../services/algapay/repaymentCollection';

// Internal entry point for a future staff workflow.
export const releaseAlgaPayRepaymentForCollection = withAuth(
  async (user, { tenant }, input: { adjustmentId: string; expectedRevision: number }): Promise<RepaymentReleaseResult> => {
    const { knex, tenant: connectionTenant } = await createTenantKnex();
    if (tenant !== connectionTenant) return { status: 'unavailable' };
    return releaseAlgaPayRepayment(knex, user, tenant, input);
  },
);
