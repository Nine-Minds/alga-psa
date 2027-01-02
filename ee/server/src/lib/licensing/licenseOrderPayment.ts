/**
 * Looks at a license order that is waiting for payment. It reads the existing
 * checkout and never creates one.
 */
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { readLicenseCheckoutOrder } from '@alga-psa/integrations/lib/licenseCheckoutSession';
import type {
  ServiceRequestAwaitingPaymentContext,
  ServiceRequestAwaitingPaymentOutcome,
  ServiceRequestPaymentLink,
} from 'server/src/lib/service-requests/providers/contracts';
import { createOperatorStripeClient } from '../payments/operatorStripeConfig';
import { retrieveLicenseCheckout } from './licenseCheckout';

const MINUTE = 60_000;
/** Stripe marks a session expired a little after its deadline. */
const EXPIRY_GRACE_MS = 5 * MINUTE;
const RETRY_UNREACHABLE_MS = 15 * MINUTE;
const RETRY_PROCESSING_MS = 60 * MINUTE;
const RETRY_ISSUING_MS = 10 * MINUTE;
const PAYMENT_LINK_REQUEST_OPTIONS = {
  timeout: 10_000,
  maxNetworkRetries: 0,
} as const;

function isValidHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export const PAID_NOT_ISSUED_REASON =
  'Payment was received but the license was not issued. Issue the license manually, and do not ask the '
  + 'customer to pay again.';

function checkAgainIn(ms: number): ServiceRequestAwaitingPaymentOutcome {
  return { status: 'awaiting_payment', nextCheckAt: new Date(Date.now() + ms) };
}

/** When a checkout that is still open should be looked at again. */
export function nextCheckAfterExpiry(expiresAt: number | null | undefined): Date {
  const expiry = expiresAt ? expiresAt * 1000 : Date.now() + 24 * 60 * MINUTE;
  return new Date(Math.max(expiry + EXPIRY_GRACE_MS, Date.now() + RETRY_UNREACHABLE_MS));
}

export async function checkLicenseOrderPayment(input: {
  knex: Knex;
  tenant: string;
  submissionId: string;
  workflowExecutionId: string | null;
}): Promise<ServiceRequestAwaitingPaymentOutcome> {
  const { knex, tenant, submissionId } = input;
  const stamp = input.workflowExecutionId ?? '';
  if (stamp.startsWith('license-issued-')) return { status: 'succeeded' };
  if (!stamp.startsWith('stripe_session_')) return checkAgainIn(RETRY_PROCESSING_MS);

  try {
    const stripe = await createOperatorStripeClient();
    const { session, state: checkout } = await retrieveLicenseCheckout(stripe, stamp.slice('stripe_session_'.length));

    if (checkout === 'expired' || checkout === 'payment_failed') return { status: 'unpaid' };
    if (checkout === 'open') {
      return { status: 'awaiting_payment', nextCheckAt: nextCheckAfterExpiry(session.expires_at) };
    }
    // Not confirmed yet: leave the order waiting and look again later.
    if (checkout === 'processing') return checkAgainIn(RETRY_PROCESSING_MS);

    const order = readLicenseCheckoutOrder(session);
    if (!order) return { status: 'failed', errorSummary: PAID_NOT_ISSUED_REASON };

    const {
      getApplianceLicenseIssuanceState,
      startApplianceLicenseIssuance,
    } = await import('../workflows/applianceLicenseIssuanceTemporal');
    const state = await getApplianceLicenseIssuanceState(order.paymentIntentId);
    if (state === 'running') return checkAgainIn(RETRY_ISSUING_MS);
    if (state === 'failed') return { status: 'failed', errorSummary: PAID_NOT_ISSUED_REASON };

    // Delivery may have stamped the row since it was claimed.
    const db = tenantDb(knex, tenant);
    const row = await db.table('service_request_submissions')
      .where({ submission_id: submissionId })
      .first<{ client_id: string | null; workflow_execution_id: string | null } | undefined>(
        'client_id',
        'workflow_execution_id'
      );
    if (row?.workflow_execution_id?.startsWith('license-issued-')) return { status: 'succeeded' };
    if (state === 'completed') return { status: 'failed', errorSummary: PAID_NOT_ISSUED_REASON };

    const clientId = row?.client_id ?? session.metadata?.client_id;
    if (!clientId) return { status: 'failed', errorSummary: PAID_NOT_ISSUED_REASON };
    const client = await db.table('clients').where({ client_id: clientId }).first('client_name');
    const { paymentIntentId, ...issuance } = order;
    await startApplianceLicenseIssuance(paymentIntentId, {
      ...issuance,
      tenant,
      submissionId,
      clientId,
      customer: (client?.client_name as string | undefined) ?? 'Unknown',
    });
    return checkAgainIn(RETRY_ISSUING_MS);
  } catch (error) {
    // Stripe or Temporal unreachable: nothing is known, so nothing changes.
    logger.warn('[applianceLicense] could not check a license order awaiting payment', {
      tenant,
      submissionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return checkAgainIn(RETRY_UNREACHABLE_MS);
  }
}

/**
 * Retrieves an active Stripe Checkout link for an awaiting-payment license order.
 * Never creates a checkout and never logs the URL, secrets, or session details.
 */
export async function getLicenseOrderPaymentLink(
  input: ServiceRequestAwaitingPaymentContext
): Promise<ServiceRequestPaymentLink | null> {
  const stamp = input.workflowExecutionId ?? '';
  if (!stamp.startsWith('stripe_session_')) {
    return null;
  }
  const sessionId = stamp.slice('stripe_session_'.length);
  if (!sessionId) {
    return null;
  }

  try {
    const stripe = await createOperatorStripeClient();
    const { session, state } = await retrieveLicenseCheckout(
      stripe,
      sessionId,
      PAYMENT_LINK_REQUEST_OPTIONS
    );
    if (state !== 'open') {
      return null;
    }
    if (!isValidHttpsUrl(session.url)) {
      return null;
    }
    if (typeof session.expires_at !== 'number' || !Number.isFinite(session.expires_at)) {
      return null;
    }
    const expiresAtMs = session.expires_at * 1000;
    if (expiresAtMs <= Date.now()) {
      return null;
    }
    return {
      url: session.url,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  } catch {
    logger.warn('[applianceLicense] could not retrieve payment link for license order', {
      submissionId: input.submissionId,
    });
    return null;
  }
}
