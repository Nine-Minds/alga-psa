'use server'

import { withAuth } from '@alga-psa/auth';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex } from '@alga-psa/db';
import type { AutopayOverviewResult, IUserWithRoles } from '@alga-psa/types';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  getActiveTaxRegionsAsync,
  getClientBillingCycleAnchorAsync,
  getClientContractLineSettingsAsync,
  getDefaultTemplateAsync,
  getInvoiceTemplatesAsync,
  getPrepaidBalanceAlertSettingsAsync,
  getPrepaidReplenishmentContractOverridesAsync,
  getResolvedCreditDrawdownPolicyAsync,
  getServiceTypesForSelectionAsync,
  getServicesAsync,
  getTaxRatesAsync,
} from '../lib/billingHelpers';
import {
  getClientAutopaySettings,
  getClientBillingProfileCycles,
  getClientBillingProfiles,
  getTenantDefaultPaymentTerms,
} from './clientBillingProfileActions';
import { getClientTaxRates } from './clientTaxRateActions';
import { getInvoiceCopyRecipients } from './invoiceCopyRecipientActions';

/**
 * One part of the bundle: either the data, or an error marker. A failed or
 * permission-denied part never fails the whole bundle; the consumer falls back
 * to fetching that part itself (which surfaces the error the usual way).
 */
export type BillingSetupBundlePart<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

type Unwrap<T> = Exclude<Awaited<T>, { message: string } | { permissionError: string }>;
type PartOf<F extends (...args: any[]) => Promise<any>> = BillingSetupBundlePart<Unwrap<ReturnType<F>>>;

export interface ClientBillingSetupBundle {
  tenantDefaultPaymentTerms: PartOf<typeof getTenantDefaultPaymentTerms>;
  billingProfiles: PartOf<typeof getClientBillingProfiles>;
  billingProfileCycles: PartOf<typeof getClientBillingProfileCycles>;
  /** Auto-pay overview keyed by billing_profile_id (entries that failed are absent). */
  autopayByProfileId: Partial<Record<string, AutopayOverviewResult>>;
  clientTaxRates: PartOf<typeof getClientTaxRates>;
  taxRates: PartOf<typeof getTaxRatesAsync>;
  taxRegions: PartOf<typeof getActiveTaxRegionsAsync>;
  invoiceTemplates: PartOf<typeof getInvoiceTemplatesAsync>;
  defaultInvoiceTemplate: PartOf<typeof getDefaultTemplateAsync>;
  contractLineSettings: PartOf<typeof getClientContractLineSettingsAsync>;
  hourlyServices: PartOf<typeof getServicesAsync>;
  serviceTypes: PartOf<typeof getServiceTypesForSelectionAsync>;
  resolvedCreditDrawdownPolicy: PartOf<typeof getResolvedCreditDrawdownPolicyAsync>;
  prepaidAlertSettings: PartOf<typeof getPrepaidBalanceAlertSettingsAsync>;
  prepaidContractOverrides: PartOf<typeof getPrepaidReplenishmentContractOverridesAsync>;
  billingCycleAnchor: PartOf<typeof getClientBillingCycleAnchorAsync>;
  /** The client's own list; each billing profile loads its own. */
  invoiceCopyRecipients: PartOf<typeof getInvoiceCopyRecipients>;
}

async function settle<T>(load: () => Promise<T>): Promise<BillingSetupBundlePart<Unwrap<Promise<T>>>> {
  try {
    const value = await load();
    if (isActionMessageError(value) || isActionPermissionError(value)) {
      return { ok: false, error: getErrorMessage(value) };
    }
    return { ok: true, data: value as Unwrap<Promise<T>> };
  } catch (error) {
    return { ok: false, error: getErrorMessage(error) };
  }
}

/**
 * Everything the client Billing setup view needs on mount, in one server
 * round trip. Each part calls the same server action the individual component
 * used to call, so permission semantics are unchanged per part.
 */
export const getClientBillingSetupBundle = withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<ClientBillingSetupBundle> => {
  const { knex: db } = await createTenantKnex();
  const clientScope = await createClientScopeContext(db, tenant, user as IUserWithRoles);
  if (!(await clientScope.permits('client', clientId))) {
    throw new Error('Client not found');
  }

  const [
    tenantDefaultPaymentTerms,
    billingProfiles,
    billingProfileCycles,
    clientTaxRates,
    taxRates,
    taxRegions,
    invoiceTemplates,
    defaultInvoiceTemplate,
    contractLineSettings,
    hourlyServices,
    serviceTypes,
    resolvedCreditDrawdownPolicy,
    prepaidAlertSettings,
    prepaidContractOverrides,
    billingCycleAnchor,
    invoiceCopyRecipients,
  ] = await Promise.all([
    settle(() => getTenantDefaultPaymentTerms()),
    settle(() => getClientBillingProfiles(clientId, { includeInactive: true })),
    settle(() => getClientBillingProfileCycles(clientId)),
    settle(() => getClientTaxRates(clientId)),
    settle(() => getTaxRatesAsync()),
    settle(() => getActiveTaxRegionsAsync()),
    settle(() => getInvoiceTemplatesAsync()),
    settle(() => getDefaultTemplateAsync()),
    settle(() => getClientContractLineSettingsAsync(clientId)),
    settle(() => getServicesAsync(1, 999, { item_kind: 'service', is_active: true, billing_method: 'hourly' })),
    settle(() => getServiceTypesForSelectionAsync()),
    settle(() => getResolvedCreditDrawdownPolicyAsync(clientId)),
    settle(() => getPrepaidBalanceAlertSettingsAsync(clientId)),
    settle(() => getPrepaidReplenishmentContractOverridesAsync(clientId)),
    settle(() => getClientBillingCycleAnchorAsync(clientId)),
    settle(() => getInvoiceCopyRecipients({ clientId })),
  ]);

  const autopayByProfileId: Partial<Record<string, AutopayOverviewResult>> = {};
  if (billingProfiles.ok && Array.isArray(billingProfiles.data)) {
    const profiles = billingProfiles.data as Array<{ billing_profile_id: string; is_active?: boolean }>;
    await Promise.all(
      profiles
        .filter((profile) => profile.is_active !== false)
        .map(async (profile) => {
          const result = await settle(() => getClientAutopaySettings(clientId, profile.billing_profile_id));
          if (result.ok) autopayByProfileId[profile.billing_profile_id] = result.data;
        }),
    );
  }

  return {
    tenantDefaultPaymentTerms,
    billingProfiles,
    billingProfileCycles,
    autopayByProfileId,
    clientTaxRates,
    taxRates,
    taxRegions,
    invoiceTemplates,
    defaultInvoiceTemplate,
    contractLineSettings,
    hourlyServices,
    serviceTypes,
    resolvedCreditDrawdownPolicy,
    prepaidAlertSettings,
    prepaidContractOverrides,
    billingCycleAnchor,
    invoiceCopyRecipients,
  };
});
