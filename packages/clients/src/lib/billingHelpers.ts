'use server';

import type { Knex } from 'knex';
import { createTenantKnex, withTransaction, tenantDb } from '@alga-psa/db';
import { isMspPrincipalUserType, resolveProductCode } from '@alga-psa/types';
import type { ResolvedTemplateAmounts } from '@alga-psa/shared/billingClients/templateAmounts';
import { withAuth, withAuthCheck } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { assertCommercialReadPermission } from '@alga-psa/auth/lib/commercialAccess';
import { catalogCostPolicyForUser } from '@alga-psa/auth/lib/catalogCostPolicy';
import {
  getPrepaidBalanceAlertSettingsDb,
  updatePrepaidBalanceAlertSettingsDb,
  getPrepaidReplenishmentContractOverridesDb,
  updatePrepaidReplenishmentContractOverrideDb,
  prepaidBalanceAlertSettingsInputSchema,
  type PrepaidBalanceAlertSettingsInput,
  type PrepaidBalanceAlertSettingsWithDefault,
  type PrepaidReplenishmentContractOverride,
} from '@shared/billingClients/prepaidBalanceAlertSettings';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type {
  BillingCycleType,
  IContract,
  IContractLine,
  IContractLineService,
  IInvoiceTemplate,
  IService,
  ITaxRate,
  ITaxRegion,
  ISO8601String,
  TaxSource,
  IClientTaxSettings,
} from '@alga-psa/types';
import {
  addTaxRate,
  canClientOverrideTaxSource,
  cloneTemplateContractLine,
  createDefaultTaxSettings,
  createNextBillingCycle,
  getActiveTaxRegions,
  getClientBillingCycleAnchor,
  getClientBillingSettings,
  getClientTaxExemptStatus,
  getClientTaxSettings,
  getContracts,
  getContractLineServices,
  getContractLines,
  getDefaultInvoiceTemplate,
  getEffectiveTaxSourceForClient,
  getInvoiceTemplates,
  createService,
  updateService,
  deleteService,
  canAccessCatalogDeletionDependencies,
  getServiceCategories,
  getServices,
  getServiceTypesForSelection,
  getTaxRates,
  previewBillingPeriodsForSchedule,
  previewBillingHistoryBootstrap,
  normalizeAnchorSettingsForCycle,
  setClientTemplate,
  updateClientBillingSettings,
  updateClientTaxExemptStatus,
  updateClientTaxSettings,
  type BillingCycleAnchorSettingsInput,
  type BillingCyclePeriodPreview,
  type BillingCyclePeriodPreviewResult,
  type ClientBillingCycleAnchorConfig,
  type ClientCadenceScheduleContext,
  type BillingCycleCreationResult,
  type BillingHistoryBootstrapPreview,
  type ClientBillingSettings,
  type CreditDrawdownPolicy,
  resolveCreditDrawdownPolicy,
  type ServiceListOptions,
  type PaginatedServicesResponse,
  type UpdateClientBillingScheduleInput,
  type ClientTaxSourceInfo,
  applyClientCadenceChange,
  previewClientCadenceScheduleChange,
  type ClientCadenceChangePreview,
  InvalidDefaultTimeEntryServiceError,
} from '@alga-psa/shared/billingClients';

export const createDefaultTaxSettingsAsync = withAuth(async (
  user,
  { tenant },
  clientId: string
): Promise<IClientTaxSettings | null | ActionPermissionError> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    // Tax settings are a billing concept; AlgaDesk tenants have no tax rates to
    // assign, and requiring one would block client creation outright.
    const tenantRow = await tenantDb(trx, tenant).table('tenants').first('product_code');
    if (resolveProductCode(tenantRow?.product_code).productCode === 'algadesk') {
      return null;
    }
    if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'update', trx)) {
      return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
    }
    return createDefaultTaxSettings(trx, tenant, clientId);
  });
});

export async function cloneTemplateContractLineAsync(
  trx: Knex.Transaction,
  options: {
    tenant: string;
    templateContractLineId: string;
    contractLineId: string;
    templateContractId?: string | null;
    overrideRate?: number | null;
    effectiveDate?: string | null;
    /** The template's amounts resolved for the target contract's currency. */
    amounts: ResolvedTemplateAmounts;
  }
): Promise<{ appliedCustomRate: number | null }> {
  return cloneTemplateContractLine(trx, options);
}

export const getClientContractLineSettingsAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<ClientBillingSettings | null> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getClientBillingSettings(trx, tenant, clientId);
  });
});

export const updateClientContractLineSettingsAsync = withAuth(async (
  user,
  { tenant },
  clientId: string,
  settings: ClientBillingSettings | null
): Promise<{ success: true } | ActionPermissionError | ActionMessageError> => {
  // Client billing settings are billing configuration: mirror the tenant-level
  // gate in billingSettingsActions so authentication alone cannot mutate them.
  if (!await hasPermission(user, 'billing_settings', 'update')) {
    return permissionError('Permission denied: Cannot update billing settings', 'msp/clients:errors.billingSettings.updateDenied');
  }

  const { knex } = await createTenantKnex();

  try {
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await updateClientBillingSettings(trx, tenant, clientId, settings);
    });
  } catch (error) {
    // The shared writer validates a non-null default service (active hourly and
    // applicable to the client) and throws this typed error; surface it as an
    // actionable action error so the UI does not report a successful save.
    if (error instanceof InvalidDefaultTimeEntryServiceError) {
      return actionError(error.message);
    }
    throw error;
  }

  return { success: true };
});

export const getResolvedCreditDrawdownPolicyAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<CreditDrawdownPolicy> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return resolveCreditDrawdownPolicy(trx, tenant, clientId);
  });
});

export const createNextBillingCycleAsync = withAuth(async (
  user,
  { tenant },
  clientId: string,
  effectiveDate?: string
): Promise<BillingCycleCreationResult | ActionPermissionError> => {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'create')) {
    return permissionError('Permission denied: billing create required', 'msp/billing:errors.permissions.billingCreate');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return createNextBillingCycle(trx, tenant, clientId, effectiveDate);
  });
});

export const updateClientBillingScheduleAsync = withAuth(async (
  user,
  { tenant },
  input: UpdateClientBillingScheduleInput
): Promise<{ success: true } | ActionPermissionError> => {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'update')) {
    return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
  }
  const { knex } = await createTenantKnex();

  // Route through the shared cadence-change layer so the scalar, anchor, cycle
  // windows, and recurring_service_periods ledger are updated together. Calling
  // the bare schedule mutation used to leave the ledger stale, which stranded the
  // client in a "repair required" state on the invoicing screen.
  await withTransaction(knex, async (trx: Knex.Transaction) => {
    await applyClientCadenceChange(trx, tenant, input);
  });

  return { success: true };
});

export const previewClientCadenceChangeAsync = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; billingCycle: BillingCycleType; anchor: BillingCycleAnchorSettingsInput }
): Promise<ClientCadenceChangePreview> => {
  // Contract rates require MSP billing access; client scope only narrows it.
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'read')) {
    throw new Error('Permission denied: billing read required');
  }
  const { knex } = await createTenantKnex();

  // The preview reports how many of this client's contract lines follow the
  // schedule and what one of them charges per period, so the actor's client
  // scope has to reach the client: a client their bundle rules hide is not one
  // whose contract amounts they may read.
  if (!(await (await createClientScopeContext(knex, tenant, user)).permits('client', input.clientId))) {
    throw new Error('Permission denied: you do not have access to this client’s billing.');
  }

  // Read-only: computes how many unbilled periods would regenerate (and whether
  // billed periods are in range) without writing anything.
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const normalized = normalizeAnchorSettingsForCycle(input.billingCycle, input.anchor);
    return previewClientCadenceScheduleChange(trx, {
      tenant,
      clientId: input.clientId,
      billingCycle: input.billingCycle,
      anchor: normalized,
    });
  });
});

export const getClientBillingCycleAnchorAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<{
  billingCycle: ClientBillingCycleAnchorConfig['billingCycle'];
  anchor: ClientBillingCycleAnchorConfig['anchor'];
  cadenceContext: ClientCadenceScheduleContext;
}> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getClientBillingCycleAnchor(trx, tenant, clientId);
  });
});

export const previewBillingPeriodsForScheduleAsync = withAuthCheck(async (
  _user,
  billingCycle: BillingCycleType,
  anchor: BillingCycleAnchorSettingsInput,
  options: { count?: number; referenceDate?: ISO8601String } = {}
): Promise<{
  cadenceContext: BillingCyclePeriodPreviewResult['cadenceContext'];
  periods: BillingCyclePeriodPreview[];
}> => {
  return previewBillingPeriodsForSchedule(billingCycle, anchor, options);
});

export const previewBillingHistoryBootstrapAsync = withAuth(async (
  _user,
  { tenant },
  input: {
    clientId: string;
    billingCycle: BillingCycleType;
    anchor: BillingCycleAnchorSettingsInput;
    billingHistoryStartDate: ISO8601String;
  },
): Promise<BillingHistoryBootstrapPreview> => {
  const { knex } = await createTenantKnex();
  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return previewBillingHistoryBootstrap(trx, tenant, input);
  });
});

export const addTaxRateAsync = withAuth(async (
  user,
  { tenant },
  taxRate: Omit<ITaxRate, 'tax_rate_id'>
): Promise<ITaxRate | ActionPermissionError> => {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'create')) {
    return permissionError('Permission denied: Cannot create tax rates', 'msp/billing-settings:errors.permissions.createTaxRates');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return addTaxRate(trx, tenant, taxRate);
  });
});

export const getActiveTaxRegionsAsync = withAuth(async (
  _user,
  { tenant }
): Promise<Pick<ITaxRegion, 'region_code' | 'region_name'>[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getActiveTaxRegions(trx, tenant);
  });
});

export const getTaxRatesAsync = withAuth(async (
  _user,
  { tenant }
): Promise<ITaxRate[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getTaxRates(trx, tenant);
  });
});

export const getContractLinesAsync = withAuth(async (
  _user,
  { tenant }
): Promise<IContractLine[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getContractLines(trx, tenant);
  });
});

export const getContractLineServicesAsync = withAuth(async (
  _user,
  { tenant },
  contractLineId: string
): Promise<IContractLineService[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getContractLineServices(trx, tenant, contractLineId);
  });
});

export const getContractsAsync = withAuth(async (
  _user,
  { tenant }
): Promise<IContract[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getContracts(trx, tenant);
  });
});

export const getServiceCategoriesAsync = withAuth(async (
  _user,
  { tenant }
): Promise<any[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getServiceCategories(trx, tenant);
  });
});

export const getServicesAsync = withAuth(async (
  user,
  { tenant },
  page: number = 1,
  pageSize: number = 999,
  options: ServiceListOptions = {}
): Promise<PaginatedServicesResponse> => {
  await assertCommercialReadPermission(user);
  const costPolicy = await catalogCostPolicyForUser(user);
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const result = await getServices(trx, tenant, page, pageSize, options);
    return { ...result, services: result.services.map(costPolicy.project) };
  });
});

export const createServiceAsync = withAuth(async (
  user,
  { tenant },
  service: any
): Promise<IService | ActionPermissionError> => {
  if (!await hasPermission(user, 'service', 'create')) {
    return permissionError('Permission denied: Cannot create services/products', 'msp/service-catalog:errors.permissions.createServices');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return createService(trx, tenant, service);
  });
});

export const updateServiceAsync = withAuth(async (
  user,
  { tenant },
  serviceId: string,
  service: any
): Promise<IService | ActionPermissionError> => {
  if (!await hasPermission(user, 'service', 'update')) {
    return permissionError('Permission denied: Cannot update services/products', 'msp/service-catalog:errors.permissions.updateServices');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return updateService(trx, tenant, serviceId, service);
  });
});

export const deleteServiceAsync = withAuth(async (
  user,
  { tenant },
  serviceId: string
): Promise<void> => {
  if (!await hasPermission(user, 'service', 'delete')) {
    return permissionError('Permission denied: Cannot delete services', 'msp/service-catalog:errors.permissions.deleteServices');
  }
  const { knex } = await createTenantKnex();
  if (!await canAccessCatalogDeletionDependencies(knex, tenant, user)) {
    return permissionError('Permission denied: Cannot delete services', 'msp/service-catalog:errors.permissions.deleteServices');
  }
  await deleteService(knex, tenant, serviceId, user.user_id);
});

export const getInvoiceTemplatesAsync = withAuth(async (
  _user,
  { tenant }
): Promise<IInvoiceTemplate[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getInvoiceTemplates(trx, tenant);
  });
});

export const getDefaultTemplateAsync = withAuth(async (
  _user,
  { tenant }
): Promise<IInvoiceTemplate | null> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getDefaultInvoiceTemplate(trx, tenant);
  });
});

export const setClientTemplateAsync = withAuth(async (
  user,
  { tenant },
  clientId: string,
  templateId: string | null
): Promise<void | ActionPermissionError> => {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'update')) {
    return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
  }
  const { knex } = await createTenantKnex();

  await withTransaction(knex, async (trx: Knex.Transaction) => {
    await setClientTemplate(trx, tenant, clientId, templateId);
  });
});

export const getServiceTypesForSelectionAsync = withAuth(async (
  _user,
  { tenant }
): Promise<
  Array<{ id: string; name: string; is_standard: boolean }>
> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getServiceTypesForSelection(trx, tenant);
  });
});

export const getPlanTypeDisplayAsync = withAuthCheck(async (
  _user
): Promise<Record<string, string>> => {
  return {
    Fixed: 'Fixed',
    Hourly: 'Hourly',
    Usage: 'Usage based',
  };
});

export const getClientTaxSettingsAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<IClientTaxSettings | null> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getClientTaxSettings(trx, tenant, clientId);
  });
});

export const updateClientTaxSettingsAsync = withAuth(async (
  user,
  { tenant },
  clientId: string,
  taxSettings: Omit<IClientTaxSettings, 'tenant'>
): Promise<IClientTaxSettings | null | ActionPermissionError> => {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'billing', 'update')) {
    return permissionError('Permission denied: billing update required', 'msp/billing:errors.permissions.billingUpdate');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return updateClientTaxSettings(trx, tenant, clientId, taxSettings);
  });
});

export const getClientTaxExemptStatusAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<{ is_tax_exempt: boolean; tax_exemption_certificate?: string } | null> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getClientTaxExemptStatus(trx, tenant, clientId);
  });
});

export const updateClientTaxExemptStatusAsync = withAuth(async (
  user,
  { tenant },
  clientId: string,
  isTaxExempt: boolean,
  taxExemptionCertificate?: string
): Promise<{ is_tax_exempt: boolean; tax_exemption_certificate?: string } | ActionPermissionError> => {
  if (!isMspPrincipalUserType(user.user_type) || !await hasPermission(user, 'client', 'update')) {
    return permissionError('Permission denied: Cannot update clients', 'msp/clients:errors.permissions.updateClients');
  }
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return updateClientTaxExemptStatus(trx, tenant, clientId, isTaxExempt, taxExemptionCertificate);
  });
});

export const canClientOverrideTaxSourceAsync = withAuth(async (
  _user,
  { tenant }
): Promise<boolean> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return canClientOverrideTaxSource(trx, tenant);
  });
});

export const getEffectiveTaxSourceForClientAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string
): Promise<ClientTaxSourceInfo> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    return getEffectiveTaxSourceForClient(trx, tenant, clientId);
  });
});

// ---------------------------------------------------------------------------
// Prepaid balance alert policy (task 29.8.20). Clients UI path: gated on
// billing_settings read/update permissions, delegating persistence to the
// shared module.
// ---------------------------------------------------------------------------

export type PrepaidBalanceAlertSettingsReadResult =
  | PrepaidBalanceAlertSettingsWithDefault
  | ActionMessageError
  | ActionPermissionError;

export type PrepaidBalanceAlertSettingsUpdateResult =
  | { success: true }
  | ActionMessageError
  | ActionPermissionError;

export const getPrepaidBalanceAlertSettingsAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string | null
): Promise<PrepaidBalanceAlertSettingsReadResult> => {
  if (!tenant) {
    return actionError('Tenant context not found', 'msp/clients:errors.billingSettings.tenantContextMissing');
  }
  if (!(await hasPermission(_user, 'billing_settings', 'read'))) {
    return permissionError('Permission denied: billing_settings read required', 'msp/clients:errors.billingSettings.readRequired');
  }

  const { knex } = await createTenantKnex();
  if (!clientId) {
    return actionError('Client context not found', 'msp/clients:errors.billingSettings.clientContextMissing');
  }
  const result = await getPrepaidBalanceAlertSettingsDb(knex, tenant, clientId);
  return result ?? actionError('Client not found', 'msp/clients:errors.client.notFound');
});

export const updatePrepaidBalanceAlertSettingsAsync = withAuth(async (
  _user,
  { tenant },
  input: PrepaidBalanceAlertSettingsInput
): Promise<PrepaidBalanceAlertSettingsUpdateResult> => {
  if (!tenant) {
    return actionError('Tenant context not found', 'msp/clients:errors.billingSettings.tenantContextMissing');
  }
  if (!(await hasPermission(_user, 'billing_settings', 'update'))) {
    return permissionError('Permission denied: billing_settings update required', 'msp/clients:errors.billingSettings.updateRequired');
  }

  const parsed = prepaidBalanceAlertSettingsInputSchema.safeParse(input);
  if (!parsed.success) {
    return actionError('Invalid prepaid balance alert settings', 'msp/clients:errors.billingSettings.invalidPrepaidAlertSettings');
  }

  try {
    const { knex } = await createTenantKnex();
    await withTransaction(knex, async (trx: Knex.Transaction) => {
      await updatePrepaidBalanceAlertSettingsDb(trx, tenant, parsed.data);
    });
    return { success: true };
  } catch (error) {
    console.error('Error updating prepaid balance alert settings:', error);
    return actionError('Failed to update prepaid balance alert settings', 'msp/clients:errors.billingSettings.prepaidAlertUpdateFailed');
  }
});

export const getPrepaidReplenishmentContractOverridesAsync = withAuth(async (
  _user,
  { tenant },
  clientId: string,
): Promise<PrepaidReplenishmentContractOverride[] | ActionMessageError | ActionPermissionError> => {
  if (!tenant) return actionError('Tenant context not found', 'msp/clients:errors.billingSettings.tenantContextMissing');
  if (!(await hasPermission(_user, 'billing_settings', 'read'))) return permissionError('Permission denied: billing_settings read required', 'msp/clients:errors.billingSettings.readRequired');
  const { knex } = await createTenantKnex();
  return getPrepaidReplenishmentContractOverridesDb(knex, tenant, clientId);
});

export const updatePrepaidReplenishmentContractOverrideAsync = withAuth(async (
  _user,
  { tenant },
  input: {
    clientId: string;
    clientContractId: string;
    prepaidReplenishmentTier: 'notify' | 'draft' | 'auto_issue' | null;
    prepaidCreditReplenishmentAmount: number | null;
    prepaidBucketReplenishmentMinutes: number | null;
    prepaidReplenishmentHorizonDays: number | null;
  },
): Promise<{ success: true } | ActionMessageError | ActionPermissionError> => {
  if (!tenant) return actionError('Tenant context not found', 'msp/clients:errors.billingSettings.tenantContextMissing');
  if (!(await hasPermission(_user, 'billing_settings', 'update'))) return permissionError('Permission denied: billing_settings update required', 'msp/clients:errors.billingSettings.updateRequired');
  try {
    const { knex } = await createTenantKnex();
    await updatePrepaidReplenishmentContractOverrideDb(knex, tenant, input);
    return { success: true };
  } catch {
    return actionError('Failed to update contract replenishment policy', 'msp/clients:errors.billingSettings.contractReplenishmentUpdateFailed');
  }
});

export type { PrepaidBalanceAlertSettingsInput } from '@shared/billingClients/prepaidBalanceAlertSettings';
