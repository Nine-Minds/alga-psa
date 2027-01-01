/**
 * Finds license orders left in the wrong state before orders waited for payment,
 * and corrects them through the same transitions the product uses:
 *   - 'succeeded' with a checkout stamp: no license was ever issued;
 *   - 'failed' with an issued stamp: the license was issued.
 * Cancelled orders are never selected. It never starts issuance.
 */
import type { Knex } from 'knex';
import type Stripe from 'stripe';
import { tenantDb } from '@alga-psa/db';
import { isCheckoutPaymentConfirmed } from '@alga-psa/integrations/lib/licenseCheckoutSession';
import type { ServiceRequestSubmissionExecutionStatus } from '@alga-psa/shared/lib/serviceRequests/executionStatus';
import type { ServiceRequestSubmissionAuditOperation } from '@alga-psa/shared/lib/serviceRequests/submissionAudit';
import { publishServiceRequestSubmissionSearchEvent } from '@alga-psa/shared/lib/serviceRequests/submissionSearchEvents';
import { transitionSubmission } from '@alga-psa/shared/lib/serviceRequests/transitionSubmission';
import { recordLicenseOrderIssued } from '../../temporal-workflows/src/db/license-order-operations';

export const CORRECTION_NAME = 'reconcile-license-orders';

const PAID_NOT_ISSUED_REASON =
  'Payment was received but the license was not issued. Issue the license manually, and do not ask the '
  + 'customer to pay again.';

export interface LicenseOrderFinding {
  tenant: string;
  submissionId: string;
  createdAt: string;
  currentStatus: 'succeeded' | 'failed';
  /** What Stripe says about the checkout; 'issued' rows no longer carry a session id. */
  stripeState: 'issued' | 'open' | 'expired' | 'paid' | 'processing' | 'unreadable';
  /** Null when nothing can safely be said; the row is then left alone. */
  correctTo: ServiceRequestSubmissionExecutionStatus | null;
  applied: boolean;
}

interface CandidateRow {
  tenant: string;
  submission_id: string;
  execution_status: 'succeeded' | 'failed';
  workflow_execution_id: string;
  created_at: Date;
}

type Correction = {
  to: Exclude<ServiceRequestSubmissionExecutionStatus, 'succeeded' | 'pending' | 'cancelled'>;
  operation: ServiceRequestSubmissionAuditOperation;
  errorSummary?: string;
  nextCheckAt?: Date;
};

async function readCheckout(
  getStripe: () => Promise<Stripe>,
  sessionId: string
): Promise<{ stripeState: LicenseOrderFinding['stripeState']; correction: Correction | null; error?: string }> {
  try {
    const session = await (await getStripe()).checkout.sessions.retrieve(sessionId);
    if (session.status === 'expired') {
      return {
        stripeState: 'expired',
        correction: { to: 'unpaid', operation: 'service_request_submission_payment_not_completed' },
      };
    }
    if (session.status === 'complete' && isCheckoutPaymentConfirmed(session)) {
      return {
        stripeState: 'paid',
        correction: {
          to: 'failed',
          operation: 'service_request_submission_execution_failed',
          errorSummary: PAID_NOT_ISSUED_REASON,
        },
      };
    }
    // Still payable, or not yet confirmed: the sweep takes it from here.
    const expiresAt = session.status === 'open' && session.expires_at ? session.expires_at * 1000 : 0;
    return {
      stripeState: session.status === 'open' ? 'open' : 'processing',
      correction: {
        to: 'awaiting_payment',
        operation: 'service_request_submission_awaiting_payment',
        nextCheckAt: new Date(Math.max(expiresAt, Date.now())),
      },
    };
  } catch (error) {
    return { stripeState: 'unreadable', correction: null, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function reconcileLicenseOrders(input: {
  /** An admin connection: the candidates are found across tenants. */
  knex: Knex;
  getStripe: () => Promise<Stripe>;
  apply: boolean;
  tenant?: string;
  log?: (message: string) => void;
}): Promise<LicenseOrderFinding[]> {
  const { knex, apply, log = () => {} } = input;

  const query = tenantDb(knex, input.tenant ?? '__license_order_reconciliation__')
    .unscoped('service_request_submissions', 'operator report of license orders in the wrong state')
    .where((candidates) => {
      candidates
        .where((unissued) =>
          unissued.where('execution_status', 'succeeded').where('workflow_execution_id', 'like', 'stripe\\_session\\_%'))
        .orWhere((issued) =>
          issued.where('execution_status', 'failed').where('workflow_execution_id', 'like', 'license-issued-%'));
    })
    .orderBy(['tenant', 'created_at']);
  if (input.tenant) query.where({ tenant: input.tenant });
  const rows = (await query.select(
    'tenant',
    'submission_id',
    'execution_status',
    'workflow_execution_id',
    'created_at'
  )) as unknown as CandidateRow[];

  const findings: LicenseOrderFinding[] = [];
  for (const row of rows) {
    const finding: LicenseOrderFinding = {
      tenant: row.tenant,
      submissionId: row.submission_id,
      createdAt: new Date(row.created_at).toISOString(),
      currentStatus: row.execution_status,
      stripeState: 'issued',
      correctTo: 'succeeded',
      applied: false,
    };
    findings.push(finding);

    if (row.execution_status === 'failed') {
      if (apply) {
        const { applied } = await recordLicenseOrderIssued(knex, {
          tenant: row.tenant,
          submissionId: row.submission_id,
          issuedReference: row.workflow_execution_id,
          correction: CORRECTION_NAME,
        });
        finding.applied = applied;
      }
      continue;
    }

    const checkout = await readCheckout(input.getStripe, row.workflow_execution_id.slice('stripe_session_'.length));
    finding.stripeState = checkout.stripeState;
    finding.correctTo = checkout.correction?.to ?? null;
    if (checkout.error) log(`Could not read the checkout for ${row.submission_id}: ${checkout.error}`);
    if (!apply || !checkout.correction) continue;

    const { to, operation, errorSummary, nextCheckAt } = checkout.correction;
    const result = await transitionSubmission(knex, row.tenant, {
      submissionId: row.submission_id,
      from: ['succeeded'],
      to,
      errorSummary,
      nextCheckAt,
      // Delivery may have stamped the row since it was listed.
      requireExecutionReference: row.workflow_execution_id,
      audit: { operation, details: { correction: CORRECTION_NAME, checkout_state: checkout.stripeState } },
    });
    finding.applied = result.applied;
    if (result.applied && result.row) {
      await publishServiceRequestSubmissionSearchEvent('SERVICE_REQUEST_SUBMISSION_UPDATED', row.tenant, row.submission_id, {
        definitionId: result.row.definition_id,
        clientId: result.row.client_id,
        executionStatus: to,
        changedFields: ['execution_status', 'execution_error_summary'],
      });
    }
  }
  return findings;
}
