import type { Knex } from 'knex';

/**
 * Server-internal bridge from the clients package to the EE auto-pay services.
 *
 * Clients must not depend on @alga-psa/billing (billing already reaches clients
 * through notifications -> telephony), so this loads @enterprise/lib/payments
 * directly, the same way entraClientSyncActions reaches its EE workflow client.
 *
 * These functions take a caller-supplied tenantId and perform NO authorization.
 * They must never live in a 'use server' module: every export of such a module is
 * a publicly callable server action. Callers (withAuth-wrapped actions) are
 * responsible for authenticating the user and checking permissions first.
 */

import type { AutopayOverviewResult } from '@alga-psa/types';
import { isMissingEnterprisePaymentsModule } from '@alga-psa/shared/billingClients/billingProfilePayments';

function isEnterpriseBuild(): boolean {
  return process.env.EDITION === 'ee' || process.env.NEXT_PUBLIC_EDITION === 'enterprise';
}

// LEVERAGE: pattern ee-payments-loader — billing consolidated its loaders into
// packages/billing/src/services/enterprisePaymentsBridge.ts; this copy stays because
// clients must not depend on billing (package cycle).
async function loadEnterpriseAutopay(): Promise<{ AutopayService?: any; SavedPaymentMethodService?: any } | null> {
  if (!isEnterpriseBuild()) return null;
  const mod = await import('@enterprise/lib/payments');
  return {
    AutopayService: (mod as any).AutopayService,
    SavedPaymentMethodService: (mod as any).SavedPaymentMethodService,
  };
}

export async function startSavedPaymentMethodSetup(tenantId: string, clientId: string, billingProfileId: string, returnTo?: string, publicConfirmation = false, trx?: Knex.Transaction): Promise<{ url: string } | null> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.SavedPaymentMethodService) return null;
  return (await ee.SavedPaymentMethodService.create(tenantId, ...(trx ? [trx] : []))).startSetup(clientId, billingProfileId, returnTo, publicConfirmation);
}

export async function getAutopayProfileOverview(tenantId: string, billingProfileId: string): Promise<AutopayOverviewResult | null> {
  const ee = await loadEnterpriseAutopay().catch((error: unknown) => {
    if (isMissingEnterprisePaymentsModule(error)) return null;
    throw error;
  });
  if (!ee?.AutopayService) return { enabled: false, status: 'unavailable' };
  const service: { getProfileOverview(id: string): Promise<AutopayOverviewResult | null> } = await ee.AutopayService.create(tenantId);
  return service.getProfileOverview(billingProfileId);
}

export async function enrollBillingProfileAutopay(tenantId: string, billingProfileId: string, paymentMethodId: string, authorization: Record<string, unknown>, trx?: Knex.Transaction): Promise<boolean> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.AutopayService) return false;
  await (await ee.AutopayService.create(tenantId, ...(trx ? [trx] : []))).enroll(billingProfileId, paymentMethodId, authorization);
  return true;
}

export async function disableBillingProfileAutopay(tenantId: string, billingProfileId: string, reason: string, actor: string | null, trx?: Knex.Transaction): Promise<boolean> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.AutopayService) return false;
  await (await ee.AutopayService.create(tenantId, ...(trx ? [trx] : []))).disenroll(billingProfileId, reason, actor);
  return true;
}
