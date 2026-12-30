import { withAuth } from '@alga-psa/auth';
import { algapayTables, createTenantKnex } from '@alga-psa/db';
import { createServerAlgaPayOutboundSyncEngine } from '../services/algapay/outboundServerFactory';
import { ALGAPAY_REPAYMENT_RELEASE } from '../services/algapay/repaymentReleaseHandler';
import { releaseAlgaPayRepayment, type RepaymentReleaseResult } from '../services/algapay/repaymentCollection';

// Internal entry point for a future staff workflow.
export const releaseAlgaPayRepaymentForCollection = withAuth(
  async (user, { tenant }, input: { adjustmentId: string; expectedRevision: number }): Promise<RepaymentReleaseResult> => {
    const { knex, tenant: connectionTenant } = await createTenantKnex();
    if (tenant !== connectionTenant) return { status: 'unavailable' };
    const result = await releaseAlgaPayRepayment(knex, user, tenant, input);
    if (result.status === 'queued') {
      try {
        const command = await algapayTables(knex, tenant).commandOutbox()
          .where({ command_id: result.commandId, operation: ALGAPAY_REPAYMENT_RELEASE }).first();
        if (command) {
          const engine = await createServerAlgaPayOutboundSyncEngine({ tenant });
          await engine.dispatchOutbox(tenant, command.connection_id, { operations: [ALGAPAY_REPAYMENT_RELEASE] });
        }
      } catch {
        // The committed command remains available to the background dispatcher.
      }
    }
    return result;
  },
);
