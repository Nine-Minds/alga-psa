'use server';

import { getSession } from '@alga-psa/auth';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { isLicenseDistributionTenant } from '@alga-psa/licensing';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { createOperatorStripeClient } from '../payments/operatorStripeConfig';

export type ApplianceLicenseTier = 'pro';
export type ApplianceLicenseTransport = 'connected-monthly' | 'connected-annual' | 'airgap-annual';

export interface PurchaseApplianceLicenseInput {
  submissionId: string;
  clientId: string;
  tier: ApplianceLicenseTier;
  seats: number;
  transport: ApplianceLicenseTransport;
}

export interface PurchaseApplianceLicenseResult {
  checkoutUrl: string;
}

/** Context-driven inputs for {@link createApplianceLicenseCheckout}. */
export interface CreateApplianceLicenseCheckoutInput {
  knex: Knex;
  tenant: string;
  submissionId: string;
  clientId: string;
  tier: ApplianceLicenseTier;
  seats: number;
  transport: ApplianceLicenseTransport;
}

export interface ApplianceLicenseCheckout {
  checkoutUrl: string;
  checkoutSessionId: string;
  /** Unix seconds when the checkout session was created. */
  createdAt?: number;
  /** Unix seconds after which the checkout can no longer be paid. */
  expiresAt?: number;
}

/** Map tier × transport to the env key that holds the Stripe price id. */
function getPriceEnvKey(tier: ApplianceLicenseTier, transport: ApplianceLicenseTransport): string {
  const map: Record<string, string> = {
    'pro:connected-monthly':  'STRIPE_APPLIANCE_PRO_CONNECTED_MONTHLY_PRICE_ID',
    'pro:connected-annual':   'STRIPE_APPLIANCE_PRO_CONNECTED_ANNUAL_PRICE_ID',
    'pro:airgap-annual':      'STRIPE_APPLIANCE_PRO_AIRGAP_ANNUAL_PRICE_ID',
  };
  return map[`${tier}:${transport}`] ?? '';
}

function getAppBaseUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || process.env.NEXTAUTH_URL || 'https://localhost:3000';
}

/**
 * Creates a Stripe Checkout Session for an appliance license purchase.
 *
 * Context-driven: the caller supplies `knex`/`tenant` and the already-validated
 * order params (the SR submission has already authenticated the requester), so
 * this does NOT re-auth. Stamps the tenant, the submission_id and the order params
 * into session metadata so the `checkout.session.completed` webhook can correlate
 * back and fire issuance even if the submission row is removed in the meantime.
 * Persistence of the session id onto the submission is the caller's responsibility
 * (the SR submit service overwrites `workflow_execution_id` from the execution
 * result, so the provider returns the stamp rather than writing it here).
 */
export async function createApplianceLicenseCheckout(
  input: CreateApplianceLicenseCheckoutInput
): Promise<ApplianceLicenseCheckout> {
  const { submissionId, clientId, tier, seats, transport } = input;

  // Hard gate: only the Nine Minds distribution tenant may create a license
  // checkout. This is the execution-layer chokepoint — it holds no matter how a
  // definition was authored (template, manual execution-provider selection, or a
  // direct action call), so another tenant can never run Checkout sessions
  // against Nine Minds' Stripe account.
  if (!isLicenseDistributionTenant(input.tenant)) {
    throw new Error('Appliance license checkout is not available for this tenant');
  }

  // Validate
  if (tier !== 'pro') throw new Error('Invalid tier');
  if (!Number.isInteger(seats) || seats < 1) throw new Error('seats must be a positive integer');
  if (!['connected-monthly', 'connected-annual', 'airgap-annual'].includes(transport)) {
    throw new Error('Invalid transport');
  }

  const priceEnvKey = getPriceEnvKey(tier, transport);
  const priceId = process.env[priceEnvKey];
  if (!priceId) {
    throw new Error(`Stripe price not configured for ${tier}:${transport} (env: ${priceEnvKey})`);
  }

  const stripe = await createOperatorStripeClient();

  const isSubscription = transport !== 'airgap-annual';
  const baseUrl = getAppBaseUrl();

  // One session per submission: a repeated attempt gets the first session back (Stripe keeps
  // idempotency keys for about 24 hours).
  const checkoutSession = await stripe.checkout.sessions.create({
    mode: isSubscription ? 'subscription' : 'payment',
    line_items: [{ price: priceId, quantity: seats }],
    success_url: `${baseUrl}/client-portal/licenses?checkout=success&submission_id=${submissionId}`,
    cancel_url:  `${baseUrl}/client-portal/licenses?checkout=cancelled`,
    metadata: {
      is_license_order: 'true',
      // The tenant travels with the session so issuance never depends on the submission row
      // still being there (an MSP user may delete a service request submission).
      tenant: input.tenant,
      service_request_submission_id: submissionId,
      client_id: clientId,
      tier,
      seats: String(seats),
      transport,
    },
  }, { idempotencyKey: `service-request:${submissionId}` });

  if (!checkoutSession.url) {
    throw new Error('Stripe did not return a checkout URL');
  }

  logger.info('[applianceLicense] checkout session created', {
    submissionId,
    checkoutSessionId: checkoutSession.id,
    tier,
    seats,
    transport,
  });

  return {
    checkoutUrl: checkoutSession.url,
    checkoutSessionId: checkoutSession.id,
    createdAt: checkoutSession.created,
    expiresAt: checkoutSession.expires_at,
  };
}

/**
 * Authenticated direct-call entry: creates the checkout for the current session's
 * user and records the `stripe_session_<id>` stamp on the submission. The wired
 * path is the `license-order-stripe` SR execution provider (which calls
 * {@link createApplianceLicenseCheckout} and returns the stamp through the submit
 * service); this wrapper remains for any UI that creates the checkout directly.
 */
export async function purchaseApplianceLicense(
  input: PurchaseApplianceLicenseInput
): Promise<PurchaseApplianceLicenseResult> {
  const session = await getSession();
  if (!session?.user) throw new Error('Unauthorized');

  const { knex, tenant } = await createTenantKnex();
  if (!tenant) throw new Error('Tenant not found');
  const { checkoutUrl, checkoutSessionId } = await createApplianceLicenseCheckout({
    knex,
    tenant,
    submissionId: input.submissionId,
    clientId: input.clientId,
    tier: input.tier,
    seats: input.seats,
    transport: input.transport,
  });

  await tenantDb(knex, tenant).table('service_request_submissions')
    .where({ submission_id: input.submissionId })
    // Never over an existing stamp: it may already hold the issued license.
    .whereNull('workflow_execution_id')
    .update({ workflow_execution_id: `stripe_session_${checkoutSessionId}`, updated_at: knex.fn.now() });

  return { checkoutUrl };
}
