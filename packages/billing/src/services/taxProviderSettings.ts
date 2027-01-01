/**
 * Tax provider settings: what the server actions and the REST API both run.
 *
 * Callers check the feature flag (`isTaxProviderFeatureEnabled`) and the
 * caller's permission first; nothing here does. Every lookup is scoped to the
 * tenant, and client and location lookups to the caller's visible clients.
 *
 * No result or error carries any part of a stored credential. Provider failures
 * are reported with our own message for their `reason`, because a provider's
 * message can quote a credential (Avalara's names the company code).
 *
 * Not a 'use server' module: its exports are plain helpers, not server actions.
 */
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { isFeatureFlagEnabled } from '@alga-psa/core/features';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { ensureClientDefaultBillingProfile } from '@alga-psa/shared/billingClients/billingProfiles';
import { initializeClientDefaultTax, InvalidDefaultTaxRateError } from '@alga-psa/shared/billingClients/defaultTaxRate';
import type { IUserWithRoles } from '@alga-psa/types';
import type { Knex } from 'knex';
import { resolveEffectiveTaxProvider, type EffectiveTaxProvider } from '../lib/billing/resolveEffectiveTaxProvider';
import { fetchClientTaxAddressRow, toAddress } from '../lib/tax-provider/buildTaxableDocument';
import { isTaxProviderError, type TaxProviderFailureReason } from '../lib/tax-provider/errors';
import { TAX_PROVIDER_FEATURE_FLAG } from '../lib/tax-provider/featureFlag';
import { findTaxProviderDefinition, getTaxProvider } from '../lib/tax-provider/registry';
import type {
  TaxProvider,
  TaxProviderAddress,
  TaxProviderAddressCheck,
  TaxProviderConnection,
  TaxProviderTaxCode,
} from '../lib/tax-provider/types';

export const AVALARA_PROVIDER_ID = 'avalara';

/** The client override that means "no provider", as distinct from NULL (inherit). */
const NONE = 'none';
const MAX_TAX_CODE_LENGTH = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TaxProviderSettingsErrorCode =
  | TaxProviderFailureReason
  | 'invalid_input'
  | 'client_not_found'
  | 'location_not_found'
  | 'service_not_found'
  | 'not_connected'
  | 'invalid_default_tax_rate';

/** An expected refusal. `message` is safe to show; `status` is its HTTP status. */
export class TaxProviderSettingsError extends Error {
  constructor(
    readonly code: TaxProviderSettingsErrorCode,
    message: string,
    readonly status: 400 | 404 | 422 | 502,
    readonly fields?: string[],
  ) {
    super(message);
    this.name = 'TaxProviderSettingsError';
  }
}

const invalid = (message: string, fields?: string[]) =>
  new TaxProviderSettingsError('invalid_input', message, 400, fields);

export interface AvalaraConnectionView {
  /** False where this build has no Avalara (Community Edition). */
  available: boolean;
  connected: boolean;
  /** This deployment sends Avalara calls to one address, not the chosen environment's. */
  endpoint_overridden: boolean;
}

export interface TaxProviderSettingsView {
  default_tax_provider: string | null;
  default_provider_tax_code: string | null;
  avalara: AvalaraConnectionView;
}

export interface TaxProviderSettingsInput {
  default_tax_provider?: string | null;
  default_provider_tax_code?: string | null;
}

export interface ClearAvalaraCredentialsResult {
  connected: boolean;
  /** Choices that still name Avalara. Clearing credentials leaves them alone. */
  still_selected: { tenant_default: boolean; client_overrides: number };
}

export type AvalaraConnectionTest =
  | { ok: true; endpoint_overridden: boolean }
  | { ok: false; reason: TaxProviderSettingsErrorCode; message: string; endpoint_overridden: boolean };

export interface TaxCodeSearchInput {
  query: string;
  by?: 'description' | 'code';
  limit?: number;
}

export interface TaxAddressCheckResult extends TaxProviderAddressCheck {
  /** The stored address that was checked. It is never changed. */
  address: TaxProviderAddress;
  endpoint_overridden: boolean;
}

export interface ClientTaxProviderView {
  client_id: string;
  /** NULL inherits the tenant default; 'none' is an explicit "no provider". */
  tax_provider_override: string | null;
  effective: { provider_id: string | null; source: EffectiveTaxProvider['source'] };
}

export interface ServiceProviderTaxCodeView {
  service_id: string;
  provider_tax_code: string | null;
}

export function isTaxProviderFeatureEnabled(tenant: string): Promise<boolean> {
  return isFeatureFlagEnabled(TAX_PROVIDER_FEATURE_FLAG, { tenantId: tenant });
}

// ── Providers and failures ────────────────────────────────────────────────

const FAILURE_MESSAGES: Record<TaxProviderFailureReason, string> = {
  bad_credentials:
    'Avalara did not accept the saved credentials. Check the account ID, license key, company code and environment.',
  unavailable: 'Avalara or its saved credentials could not be reached. Try again shortly.',
  invalid_address: 'Avalara could not use that address.',
  not_found: 'Avalara could not find what was requested.',
  rejected: 'Avalara refused the request.',
  locked: 'Avalara has locked that record.',
  provider_unavailable: 'Avalara is only available in the Enterprise Edition.',
};

/** Runs provider work so that a failure carries only our own words. */
async function viaProvider<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isTaxProviderError(error)) throw error;
    // The reason only: a provider's message and cause can quote a credential.
    console.warn('[taxProviderSettings] provider call failed', { reason: error.reason });
    const status = error.reason === 'unavailable' ? 502 : 422;
    throw new TaxProviderSettingsError(error.reason, FAILURE_MESSAGES[error.reason], status);
  }
}

async function findAvalaraConnection(): Promise<TaxProviderConnection | null> {
  return (await findTaxProviderDefinition(AVALARA_PROVIDER_ID))?.connection ?? null;
}

async function requireAvalaraConnection(): Promise<TaxProviderConnection> {
  const connection = await findAvalaraConnection();
  if (!connection) {
    throw new TaxProviderSettingsError('provider_unavailable', FAILURE_MESSAGES.provider_unavailable, 422);
  }
  return connection;
}

async function connectedAvalara(tenant: string): Promise<{ provider: TaxProvider; endpointOverridden: boolean }> {
  const connection = await requireAvalaraConnection();
  return viaProvider(async () => {
    const { connected, endpointOverridden } = await connection.status(tenant);
    if (!connected) {
      throw new TaxProviderSettingsError('not_connected', 'Avalara is not connected. Enter your Avalara credentials.', 422);
    }
    return { provider: await getTaxProvider(AVALARA_PROVIDER_ID, tenant), endpointOverridden };
  });
}

/**
 * Refuses a provider this build does not have. A newly chosen provider must
 * also be connected; keeping an existing choice needs no credentials.
 */
async function assertSelectableProvider(tenant: string, providerId: string, current: string | null): Promise<void> {
  const definition = await findTaxProviderDefinition(providerId);
  if (!definition) {
    throw invalid(
      providerId === AVALARA_PROVIDER_ID
        ? FAILURE_MESSAGES.provider_unavailable
        : 'That tax provider is not available in this installation.',
    );
  }
  if (providerId === current || !definition.connection) return;
  const { connection } = definition;
  const { connected } = await viaProvider(() => connection.status(tenant));
  if (!connected) {
    throw new TaxProviderSettingsError('not_connected', 'Connect Avalara before choosing it.', 422);
  }
}

/** A trimmed string, or null for null and blank. */
function optionalText(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') throw invalid(`${field} must be a string or null.`, [field]);
  const trimmed = value.trim();
  if (trimmed.length > MAX_TAX_CODE_LENGTH) {
    throw invalid(`${field} must be ${MAX_TAX_CODE_LENGTH} characters or fewer.`, [field]);
  }
  return trimmed || null;
}

// ── Tenant settings and credentials ───────────────────────────────────────

async function readTenantSettings(knex: Knex | Knex.Transaction, tenant: string) {
  const row = await tenantDb(knex, tenant).table('tenant_settings')
    .first('default_tax_provider', 'default_provider_tax_code');
  return {
    default_tax_provider: (row?.default_tax_provider as string | null | undefined) ?? null,
    default_provider_tax_code: (row?.default_provider_tax_code as string | null | undefined) ?? null,
  };
}

export async function getTaxProviderSettings(knex: Knex, tenant: string): Promise<TaxProviderSettingsView> {
  const settings = await readTenantSettings(knex, tenant);
  const connection = await findAvalaraConnection();
  // A store that cannot be read throws here rather than reading as "not connected".
  const status = connection ? await viaProvider(() => connection.status(tenant)) : null;
  return {
    ...settings,
    avalara: {
      available: Boolean(connection),
      connected: status?.connected ?? false,
      endpoint_overridden: status?.endpointOverridden ?? false,
    },
  };
}

/** Writes only the settings named in the input. */
export async function updateTaxProviderSettings(
  knex: Knex,
  tenant: string,
  input: TaxProviderSettingsInput,
): Promise<TaxProviderSettingsView> {
  const changes: TaxProviderSettingsInput = {};
  if (input?.default_tax_provider !== undefined) {
    const chosen = optionalText(input.default_tax_provider, 'default_tax_provider');
    // A tenant has nothing to inherit from, so "none" is simply no default.
    changes.default_tax_provider = chosen === NONE ? null : chosen;
    if (changes.default_tax_provider) {
      const current = (await readTenantSettings(knex, tenant)).default_tax_provider;
      await assertSelectableProvider(tenant, changes.default_tax_provider, current);
    }
  }
  if (input?.default_provider_tax_code !== undefined) {
    changes.default_provider_tax_code = optionalText(input.default_provider_tax_code, 'default_provider_tax_code');
  }
  if (Object.keys(changes).length === 0) {
    throw invalid('Provide default_tax_provider or default_provider_tax_code.');
  }

  await tenantDb(knex, tenant).table('tenant_settings')
    .insert({ tenant, ...changes })
    .onConflict('tenant')
    .merge(changes);
  return getTaxProviderSettings(knex, tenant);
}

export async function saveAvalaraCredentials(tenant: string, credentials: unknown): Promise<{ connected: true }> {
  const connection = await requireAvalaraConnection();
  const { invalidFields } = await viaProvider(() => connection.save(tenant, credentials));
  if (invalidFields.length) {
    throw invalid(`Enter a valid value for: ${invalidFields.join(', ')}.`, invalidFields);
  }
  return { connected: true };
}

export async function clearAvalaraCredentials(knex: Knex, tenant: string): Promise<ClearAvalaraCredentialsResult> {
  const connection = await requireAvalaraConnection();
  await viaProvider(() => connection.clear(tenant));
  const { connected } = await viaProvider(() => connection.status(tenant));

  const db = tenantDb(knex, tenant);
  const query = db.table('client_tax_settings as cts');
  db.tenantJoin(query, 'client_billing_profiles as cbp', 'cts.billing_profile_id', 'cbp.billing_profile_id');
  const overrides = await query
    .where({ 'cts.tax_provider_override': AVALARA_PROVIDER_ID, 'cbp.is_default': true })
    .select('cts.client_id');
  const settings = await readTenantSettings(knex, tenant);
  return {
    connected,
    still_selected: {
      tenant_default: settings.default_tax_provider === AVALARA_PROVIDER_ID,
      client_overrides: overrides.length,
    },
  };
}

export async function testAvalaraConnection(tenant: string): Promise<AvalaraConnectionTest> {
  // Known before any credential read, so every failed result reports it too.
  const endpointOverridden = (await requireAvalaraConnection()).endpointOverridden();
  try {
    const { provider } = await connectedAvalara(tenant);
    await viaProvider(() => provider.testConnection());
    return { ok: true, endpoint_overridden: endpointOverridden };
  } catch (error) {
    // A failed test is the answer asked for.
    if (!(error instanceof TaxProviderSettingsError)) throw error;
    return { ok: false, reason: error.code, message: error.message, endpoint_overridden: endpointOverridden };
  }
}

export async function searchAvalaraTaxCodes(tenant: string, input: TaxCodeSearchInput): Promise<readonly TaxProviderTaxCode[]> {
  const text = typeof input?.query === 'string' ? input.query.trim() : '';
  if (text.length < 2 || text.length > 100) throw invalid('Enter between 2 and 100 characters to search for.', ['query']);
  const by = input.by ?? 'description';
  if (by !== 'description' && by !== 'code') throw invalid('by must be "description" or "code".', ['by']);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit must be from 1 to 100.', ['limit']);

  const { provider } = await connectedAvalara(tenant);
  return viaProvider(() => provider.searchTaxCodes!({ text, by, limit }));
}

// ── Clients and locations ─────────────────────────────────────────────────

/** Another tenant's client, and one the caller may not see, are both not found. */
async function assertVisibleClient(
  knex: Knex | Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
): Promise<void> {
  const found = UUID.test(clientId)
    && await tenantDb(knex, tenant).table('clients').where({ client_id: clientId }).first('client_id');
  const scope = found ? await createClientScopeContext(knex, tenant, user) : null;
  if (!scope || !(await scope.permits('client', clientId))) {
    throw new TaxProviderSettingsError('client_not_found', 'Client not found', 404);
  }
}

async function readClientOverride(knex: Knex | Knex.Transaction, tenant: string, clientId: string): Promise<string | null> {
  const db = tenantDb(knex, tenant);
  // The default billing profile's row, as resolveEffectiveTaxProvider reads it.
  const query = db.table('client_tax_settings as cts');
  db.tenantJoin(query, 'client_billing_profiles as cbp', 'cts.billing_profile_id', 'cbp.billing_profile_id');
  const row = await query
    .where({ 'cts.client_id': clientId, 'cbp.client_id': clientId, 'cbp.is_default': true })
    .first('cts.tax_provider_override');
  return (row?.tax_provider_override as string | null | undefined) ?? null;
}

async function clientView(knex: Knex, tenant: string, clientId: string): Promise<ClientTaxProviderView> {
  const override = await readClientOverride(knex, tenant, clientId);
  const { providerId, source } = await resolveEffectiveTaxProvider(knex, tenant, clientId);
  return { client_id: clientId, tax_provider_override: override, effective: { provider_id: providerId, source } };
}

export async function getClientTaxProvider(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
): Promise<ClientTaxProviderView> {
  await assertVisibleClient(knex, tenant, user, clientId);
  return clientView(knex, tenant, clientId);
}

export async function setClientTaxProvider(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  override: string | null,
): Promise<ClientTaxProviderView> {
  await assertVisibleClient(knex, tenant, user, clientId);
  if (override === undefined) throw invalid('tax_provider_override is required.', ['tax_provider_override']);
  const value = optionalText(override, 'tax_provider_override');
  if (value && value !== NONE) {
    await assertSelectableProvider(tenant, value, await readClientOverride(knex, tenant, clientId));
  }

  await withTransaction(knex, async (trx) => {
    const db = tenantDb(trx, tenant);
    if (value === null) {
      // Inheriting needs no row, so never create one just to say so.
      const profile = await db.table('client_billing_profiles')
        .where({ client_id: clientId, is_default: true })
        .first('billing_profile_id');
      if (profile) {
        await db.table('client_tax_settings')
          .where({ client_id: clientId, billing_profile_id: profile.billing_profile_id })
          .update({ tax_provider_override: null });
      }
      return;
    }
    const billingProfileId = await ensureClientDefaultBillingProfile(trx, tenant, clientId);
    const settings = () => db.table('client_tax_settings')
      .where({ client_id: clientId, billing_profile_id: billingProfileId });
    if (!(await settings().first('client_id'))) {
      // Billing reads an existing row as "default tax is already set up", so a
      // bare row here would leave the client without its default rate.
      try {
        await initializeClientDefaultTax(trx, tenant, clientId);
      } catch (error) {
        if (!(error instanceof InvalidDefaultTaxRateError)) throw error;
        throw new TaxProviderSettingsError(
          'invalid_default_tax_rate',
          `This client's default tax could not be set up, so nothing was saved. ${error.message}`,
          422,
        );
      }
    }
    await settings().update({ tax_provider_override: value });
  });
  return clientView(knex, tenant, clientId);
}

async function checkStoredAddress(
  tenant: string,
  row: Record<string, unknown> | undefined,
  missing: string,
): Promise<TaxAddressCheckResult> {
  const address = toAddress(row);
  if (!address) throw invalid(missing);
  const { provider, endpointOverridden } = await connectedAvalara(tenant);
  const check = await viaProvider(() => provider.checkAddress!(address));
  return { address, ...check, endpoint_overridden: endpointOverridden };
}

/** Checks the client's tax address: billing, then default. */
export async function checkClientTaxAddress(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
): Promise<TaxAddressCheckResult> {
  await assertVisibleClient(knex, tenant, user, clientId);
  return checkStoredAddress(
    tenant,
    await fetchClientTaxAddressRow(knex, tenant, clientId),
    'This client has no billing or default address to check.',
  );
}

export async function checkClientLocationTaxAddress(
  knex: Knex,
  tenant: string,
  user: IUserWithRoles,
  clientId: string,
  locationId: string,
): Promise<TaxAddressCheckResult> {
  await assertVisibleClient(knex, tenant, user, clientId);
  const row = UUID.test(locationId)
    ? await tenantDb(knex, tenant).table('client_locations')
      .where({ client_id: clientId, location_id: locationId })
      .first('address_line1', 'address_line2', 'address_line3', 'city', 'state_province', 'postal_code', 'country_code')
    : undefined;
  if (!row) throw new TaxProviderSettingsError('location_not_found', 'Location not found', 404);
  return checkStoredAddress(tenant, row, 'This location has no address to check.');
}

// ── Services ──────────────────────────────────────────────────────────────

const serviceNotFound = () => new TaxProviderSettingsError('service_not_found', 'Service not found', 404);

export async function getServiceProviderTaxCode(
  knex: Knex,
  tenant: string,
  serviceId: string,
): Promise<ServiceProviderTaxCodeView> {
  const row = UUID.test(serviceId)
    ? await tenantDb(knex, tenant).table('service_catalog').where({ service_id: serviceId }).first('provider_tax_code')
    : undefined;
  if (!row) throw serviceNotFound();
  return { service_id: serviceId, provider_tax_code: (row.provider_tax_code as string | null) ?? null };
}

export async function setServiceProviderTaxCode(
  knex: Knex,
  tenant: string,
  serviceId: string,
  taxCode: string | null,
): Promise<ServiceProviderTaxCodeView> {
  if (taxCode === undefined) throw invalid('provider_tax_code is required.', ['provider_tax_code']);
  const value = optionalText(taxCode, 'provider_tax_code');
  const updated = UUID.test(serviceId)
    ? await tenantDb(knex, tenant).table('service_catalog')
      .where({ service_id: serviceId })
      .update({ provider_tax_code: value })
    : 0;
  if (!updated) throw serviceNotFound();
  return { service_id: serviceId, provider_tax_code: value };
}
