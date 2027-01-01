'use server';

/**
 * Tax provider settings for MSP users. Every action checks, in order: the
 * `tax-provider-engine` flag, that the caller is not a client portal user, and
 * the permission, all before any secret read, database write or vendor call.
 * The REST routes under ApiTaxProviderController apply the same rules.
 */
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { actionError, permissionError, type ActionMessageError, type ActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { TaxProviderTaxCode } from '../lib/tax-provider/types';
import * as settings from '../services/taxProviderSettings';
import type {
  AvalaraConnectionTest,
  ClearAvalaraCredentialsResult,
  ClientTaxProviderView,
  ServiceProviderTaxCodeView,
  TaxAddressCheckResult,
  TaxCodeSearchInput,
  TaxProviderSettingsInput,
  TaxProviderSettingsView,
} from '../services/taxProviderSettings';

export type TaxProviderActionError = ActionMessageError | ActionPermissionError;

type Permission = readonly [resource: string, action: string];

async function run<T>(
  user: IUserWithRoles,
  tenant: string,
  permissions: readonly Permission[],
  work: () => Promise<T>,
): Promise<T | TaxProviderActionError> {
  if (!(await settings.isTaxProviderFeatureEnabled(tenant))) {
    return actionError('Tax providers are not enabled for this account.');
  }
  if (user.user_type === 'client') {
    return permissionError('Permission denied: tax provider settings are not available in the client portal.');
  }
  for (const [resource, action] of permissions) {
    if (!(await hasPermission(user, resource, action))) {
      return permissionError(`Permission denied: ${resource} ${action} required.`);
    }
  }
  try {
    return await work();
  } catch (error) {
    if (error instanceof settings.TaxProviderSettingsError) return actionError(error.message);
    throw error;
  }
}

const database = async () => (await createTenantKnex()).knex;

const BILLING_READ: readonly Permission[] = [['billing', 'read']];
const BILLING_UPDATE: readonly Permission[] = [['billing', 'update']];
// Returns a client's stored address as well as the provider's suggestion.
const ADDRESS_CHECK: readonly Permission[] = [['billing', 'read'], ['client', 'read']];

export const getTaxProviderSettings = withAuth(async (user, { tenant }): Promise<TaxProviderSettingsView | TaxProviderActionError> =>
  run(user, tenant, BILLING_READ, async () => settings.getTaxProviderSettings(await database(), tenant)));

export const updateTaxProviderSettings = withAuth(async (
  user,
  { tenant },
  input: TaxProviderSettingsInput,
): Promise<TaxProviderSettingsView | TaxProviderActionError> =>
  run(user, tenant, BILLING_UPDATE, async () => settings.updateTaxProviderSettings(await database(), tenant, input)));

export const saveAvalaraCredentials = withAuth(async (
  user,
  { tenant },
  credentials: { accountId: string; licenseKey: string; companyCode: string; environment: 'sandbox' | 'production' },
): Promise<{ connected: true } | TaxProviderActionError> =>
  run(user, tenant, BILLING_UPDATE, () => settings.saveAvalaraCredentials(tenant, credentials)));

export const clearAvalaraCredentials = withAuth(async (
  user,
  { tenant },
): Promise<ClearAvalaraCredentialsResult | TaxProviderActionError> =>
  run(user, tenant, BILLING_UPDATE, async () => settings.clearAvalaraCredentials(await database(), tenant)));

export const testAvalaraConnection = withAuth(async (
  user,
  { tenant },
): Promise<AvalaraConnectionTest | TaxProviderActionError> =>
  run(user, tenant, BILLING_UPDATE, () => settings.testAvalaraConnection(tenant)));

export const searchAvalaraTaxCodes = withAuth(async (
  user,
  { tenant },
  input: TaxCodeSearchInput,
): Promise<readonly TaxProviderTaxCode[] | TaxProviderActionError> =>
  run(user, tenant, BILLING_READ, () => settings.searchAvalaraTaxCodes(tenant, input)));

export const getClientTaxProvider = withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<ClientTaxProviderView | TaxProviderActionError> =>
  run(user, tenant, BILLING_READ, async () => settings.getClientTaxProvider(await database(), tenant, user, clientId)));

export const setClientTaxProvider = withAuth(async (
  user,
  { tenant },
  clientId: string,
  override: string | null,
): Promise<ClientTaxProviderView | TaxProviderActionError> =>
  run(user, tenant, BILLING_UPDATE, async () => settings.setClientTaxProvider(await database(), tenant, user, clientId, override)));

export const checkClientTaxAddress = withAuth(async (
  user,
  { tenant },
  clientId: string,
): Promise<TaxAddressCheckResult | TaxProviderActionError> =>
  run(user, tenant, ADDRESS_CHECK, async () => settings.checkClientTaxAddress(await database(), tenant, user, clientId)));

export const checkClientLocationTaxAddress = withAuth(async (
  user,
  { tenant },
  clientId: string,
  locationId: string,
): Promise<TaxAddressCheckResult | TaxProviderActionError> =>
  run(user, tenant, ADDRESS_CHECK, async () =>
    settings.checkClientLocationTaxAddress(await database(), tenant, user, clientId, locationId)));

export const getServiceProviderTaxCode = withAuth(async (
  user,
  { tenant },
  serviceId: string,
): Promise<ServiceProviderTaxCodeView | TaxProviderActionError> =>
  run(user, tenant, [['service', 'read']], async () => settings.getServiceProviderTaxCode(await database(), tenant, serviceId)));

export const setServiceProviderTaxCode = withAuth(async (
  user,
  { tenant },
  serviceId: string,
  taxCode: string | null,
): Promise<ServiceProviderTaxCodeView | TaxProviderActionError> =>
  run(user, tenant, [['service', 'update']], async () =>
    settings.setServiceProviderTaxCode(await database(), tenant, serviceId, taxCode)));
