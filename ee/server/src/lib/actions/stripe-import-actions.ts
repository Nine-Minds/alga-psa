'use server';

/**
 * Server actions for importing existing Stripe customers and their saved payment methods (EE).
 *
 * review (list + match) -> read customers in batches -> (choices and attestation, all local)
 * -> execute. Execute rechecks each row server-side and applies only the rows that are still
 * what the reviewer saw.
 */

import { createTenantKnex } from '@/lib/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { setClientAutopay } from '@alga-psa/clients/actions';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { buildClientCreatedPayload } from '@alga-psa/workflow-streams';
import {
  StripeCustomerImportService,
  type BillingEmailGaps,
  type ImportRowResult,
  type ReviewedImportRow,
  type StripeCustomerRead,
  type StripeImportReview,
} from '../payments/StripeCustomerImportService';
import type { AlgaState } from '../payments/stripeImportClassifier';
import { redactAlgaState, redactCustomer } from '../payments/stripeImportRedaction';
import { STRIPE_ACCOUNT_MISMATCH_MESSAGE, StripeAccountRefusalError } from '../payments/stripeTenantAccount';

interface ActionResult<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
}

const IMPORT_CONFIGURATION_ERRORS: Record<string, string> = {
  'stripe-import/no-tenant-stripe-account': 'This tenant has no Stripe account configured. Connect a tenant Stripe account in Billing settings to enable imports.',
  'stripe-import/account-unbound': 'The tenant Stripe account has not been verified. Reconnect Stripe in Billing settings before importing.',
  'stripe-import/account-mismatch': STRIPE_ACCOUNT_MISMATCH_MESSAGE,
};

function importActionError(error: unknown, fallback: string): ActionResult<never> {
  const message = error instanceof Error ? error.message : '';
  if (error instanceof StripeAccountRefusalError) return { success: false, error: message, code: error.code };
  const code = (error as { code?: string } | null)?.code ?? message;
  const actionable = IMPORT_CONFIGURATION_ERRORS[code];
  return actionable
    ? { success: false, error: actionable, code }
    : { success: false, error: message || fallback };
}

/** How many customers the screen may ask for at once; each costs about four Stripe requests. */
const MAX_READ_BATCH = 25;

async function assertCanImport(user: any, knex: any): Promise<void> {
  // Import writes tenant-wide billing data, so it needs the same permission as managing auto-pay.
  if (!(await hasPermission(user, 'billing', 'update', knex))) {
    throw new Error('Permission denied: Cannot import Stripe customers');
  }
}

/** Creating records needs what the client screens need for the same thing. */
async function createPermissions(user: any, knex: any): Promise<AlgaState['permissions']> {
  const msp = user?.user_type === 'internal';
  const [createClient, createProfile] = await Promise.all([
    msp && hasPermission(user, 'client', 'create', knex),
    msp && hasPermission(user, 'client', 'update', knex),
  ]);
  return { createClient, createProfile };
}

export const getStripeImportReviewAction = withAuth(async (
  user,
  { tenant },
): Promise<ActionResult<StripeImportReview>> => {
  try {
    const { knex } = await createTenantKnex();
    await assertCanImport(user, knex);
    const service = await StripeCustomerImportService.create(tenant);
    const review = await service.review(await createPermissions(user, knex));
    return { success: true, data: { ...review, customers: review.customers.map(redactCustomer), alga: redactAlgaState(review.alga) } };
  } catch (error) {
    return importActionError(error, 'Failed to list Stripe customers');
  }
});

export const readStripeImportCustomersAction = withAuth(async (
  user,
  { tenant },
  input: { customerIds: string[] },
): Promise<ActionResult<{ customers: StripeCustomerRead[] }>> => {
  try {
    const { knex } = await createTenantKnex();
    await assertCanImport(user, knex);
    const service = await StripeCustomerImportService.create(tenant);
    const reads = await service.readCustomers(input.customerIds.slice(0, MAX_READ_BATCH));
    return { success: true, data: { customers: reads.map((read) => ({ ...read, snapshot: read.snapshot && redactCustomer(read.snapshot) })) } };
  } catch (error) {
    return importActionError(error, 'Failed to read Stripe customers');
  }
});

export const executeStripeImportAction = withAuth(async (
  user,
  { tenant },
  input: { rows: ReviewedImportRow[] },
): Promise<ActionResult<{ results: ImportRowResult[]; alga: AlgaState; billingEmailGaps?: BillingEmailGaps }>> => {
  try {
    const { knex } = await createTenantKnex();
    await assertCanImport(user, knex);
    const service = await StripeCustomerImportService.create(tenant);
    const permissions = await createPermissions(user, knex);
    const config = await tenantDb(knex, tenant).table('payment_provider_configs').where({ provider_type: 'stripe', is_enabled: true }).first('settings');
    const consentTextVersion = String((config?.settings as any)?.autopayConsentTextVersion ?? '1');
    const results = await service.execute(input.rows, {
      permissions,
      actorUserId: user.user_id,
      // Enrollment goes through the existing setClientAutopay so its permission check, audit trail and workflow events fire.
      enroll: async (row, paymentMethodId) => {
        await setClientAutopay({
          clientId: row.clientId, billingProfileId: row.billingProfileId, paymentMethodId,
          enabled: true, consentTextVersion, clientAuthorized: true,
        });
      },
      onClientCreated: async ({ clientId, clientName, createdAt }) => {
        await publishWorkflowEvent({
          eventType: 'CLIENT_CREATED',
          payload: buildClientCreatedPayload({ clientId, clientName, createdByUserId: user.user_id, createdAt, status: 'active' }),
          ctx: { tenantId: tenant, occurredAt: createdAt, actor: { actorType: 'USER' as const, actorUserId: user.user_id } },
          idempotencyKey: `client_created:${clientId}`,
        });
      },
    });
    const alga = await service.loadAlgaState(permissions);
    // The rows are already applied, so a failure here must not report the import as failed.
    const billingEmailGaps = await service.billingEmailGaps(alga).catch((error) => {
      logger.warn('[StripeCustomerImport] Billing email check failed after import', { tenantId: tenant, error });
      return undefined;
    });
    return { success: true, data: { results, alga: redactAlgaState(alga), billingEmailGaps } };
  } catch (error) {
    return importActionError(error, 'Failed to import Stripe customers');
  }
});
