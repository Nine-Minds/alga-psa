import type { AutopayOverviewResult } from '@alga-psa/types';
import logger from '@alga-psa/core/logger';
import { isMissingEnterprisePaymentsModule } from '@alga-psa/shared/billingClients/billingProfilePayments';
import { loadEnterprisePaymentsModule } from './enterprisePaymentsBridge';
import { ownerPermitsDirectAutopay, resolveInvoiceCollectionOwner } from './invoiceCollectionOwner';

/**
 * Server-internal bridge from CE packages to the EE saved-card / auto-pay services.
 *
 * These functions take a caller-supplied tenantId and perform NO authorization.
 * They must never live in a 'use server' module: every export of such a module is
 * a publicly callable server action. Callers (withAuth-wrapped actions, the
 * finalize hook) are responsible for authenticating the user and checking
 * permissions before calling in.
 * The EE module is reached only through ./enterprisePaymentsBridge.
 */

async function loadEnterpriseAutopay(): Promise<{ AutopayService?: any; SavedPaymentMethodService?: any } | null> {
  const mod = await loadEnterprisePaymentsModule();
  if (!mod) return null;
  return {
    AutopayService: mod.AutopayService,
    SavedPaymentMethodService: mod.SavedPaymentMethodService,
  };
}

function loadAutopayForDisplay() {
  return loadEnterpriseAutopay().catch((error: unknown) => {
    if (isMissingEnterprisePaymentsModule(error)) return null;
    throw error;
  });
}

export type InvoiceAutopayContext = { scheduledFor: string; type?: string; brand: string | null; last4: string; status: string };

export async function startSavedPaymentMethodSetup(tenantId: string, clientId: string, billingProfileId: string, returnTo?: string, publicConfirmation = false, bankAccount = false): Promise<{ url: string } | null> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.SavedPaymentMethodService) return null;
  return (await ee.SavedPaymentMethodService.create(tenantId)).startSetup(clientId, billingProfileId, returnTo, publicConfirmation, bankAccount);
}

export async function inspectSavedPaymentMethodSetup(tenantId: string, sessionId: string): Promise<{ clientId: string; billingProfileId: string; tenantId: string; status: string; paymentMethodId: string | null } | null> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.SavedPaymentMethodService) return null;
  return (await ee.SavedPaymentMethodService.create(tenantId)).inspectSetup(sessionId);
}

export async function resolvePublicSavedPaymentMethodSetupTenant(token: string): Promise<{ tenantId: string; clientId: string; billingProfileId: string } | null> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.SavedPaymentMethodService) return null;
  return ee.SavedPaymentMethodService.resolvePublicSetupTenantContext(token);
}

export async function completeSavedPaymentMethodSetup(tenantId: string, sessionId: string): Promise<{ paymentMethodId: string | null; verification?: string } | null> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.SavedPaymentMethodService) return null;
  return (await ee.SavedPaymentMethodService.create(tenantId)).completeSetup(sessionId);
}

export async function removeSavedPaymentMethod(tenantId: string, paymentMethodId: string): Promise<boolean> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.SavedPaymentMethodService) return false;
  await (await ee.SavedPaymentMethodService.create(tenantId)).removeMethod(paymentMethodId);
  return true;
}

export async function getAutopayProfileOverview(tenantId: string, billingProfileId: string): Promise<AutopayOverviewResult | null> {
  const ee = await loadAutopayForDisplay();
  if (!ee?.AutopayService) return { enabled: false, status: 'unavailable' };
  const service: { getProfileOverview(id: string): Promise<AutopayOverviewResult | null> } = await ee.AutopayService.create(tenantId);
  return service.getProfileOverview(billingProfileId);
}

export async function enrollBillingProfileAutopay(tenantId: string, billingProfileId: string, paymentMethodId: string, authorization: Record<string, unknown>): Promise<boolean> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.AutopayService) return false;
  await (await ee.AutopayService.create(tenantId)).enroll(billingProfileId, paymentMethodId, authorization);
  return true;
}

export async function disableBillingProfileAutopay(tenantId: string, billingProfileId: string, reason: string, actor: string | null): Promise<boolean> {
  const ee = await loadEnterpriseAutopay();
  if (!ee?.AutopayService) return false;
  await (await ee.AutopayService.create(tenantId)).disenroll(billingProfileId, reason, actor);
  return true;
}

/** Caller must already have restricted invoiceIds to what the user may see. */
export async function getInvoiceAutopayContextsForTenant(tenantId: string, invoiceIds: string[]): Promise<Record<string, InvoiceAutopayContext>> {
  if (invoiceIds.length === 0) return {};
  const ee = await loadAutopayForDisplay();
  if (!ee?.AutopayService) return {};
  return (await ee.AutopayService.create(tenantId)).getInvoiceAutopayContexts(invoiceIds);
}

/** Best-effort finalize producer. It is intentionally isolated from finalize and never throws. */
export async function startInvoiceAutopay(_knex: unknown, tenantId: string, invoiceId: string): Promise<void> {
  try {
    // One collector per invoice: a delegated (non-direct) invoice never gets a direct scheduler.
    const resolution = await resolveInvoiceCollectionOwner({ tenantId, invoiceId, purpose: 'autopay', knex: _knex });
    if (!ownerPermitsDirectAutopay(resolution)) {
      logger.info('[billing/autopayBridge] Invoice is not collected directly; skipping direct auto-pay kickoff', { tenantId, invoiceId, owner: resolution.owner });
      return;
    }
    const ee = await loadEnterpriseAutopay();
    if (!ee?.AutopayService) return;
    await ee.AutopayService.startInvoiceAutopay(tenantId, invoiceId);
  } catch (error) {
    logger.error('[billing/autopayBridge] Failed to start invoice auto-pay workflow', { tenantId, invoiceId, error });
  }
}

export async function signalAutopayInvoiceSettled(tenantId: string, invoiceId: string): Promise<void> {
  try {
    const ee = await loadEnterpriseAutopay();
    await ee?.AutopayService?.signalInvoiceSettled(tenantId, invoiceId);
  } catch (error) {
    logger.warn('[billing/autopayBridge] Failed to signal invoice settlement', { tenantId, invoiceId, error });
  }
}

export async function chargeInvoiceWithAutopayNow(tenantId: string, invoiceId: string): Promise<boolean> {
  const resolution = await resolveInvoiceCollectionOwner({ tenantId, invoiceId, purpose: 'autopay' });
  if (!ownerPermitsDirectAutopay(resolution)) return false;
  const ee = await loadEnterpriseAutopay();
  if (!ee?.AutopayService) return false;
  await ee.AutopayService.chargeInvoiceNow(tenantId, invoiceId);
  return true;
}

export async function assertSavedPaymentMethodDefaultEligible(tenantId: string, paymentMethodId: string): Promise<void> {
  const ee = await loadEnterpriseAutopay();
  if (ee?.AutopayService) await (await ee.AutopayService.create(tenantId)).assertDefaultEligible(paymentMethodId);
}
