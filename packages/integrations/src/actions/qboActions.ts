/* eslint-env node */
'use server';

import { quickBooksTermRule, type QuickBooksTermFields } from '@alga-psa/shared/billingClients/paymentTermMapping';
import type { PaymentTermRule } from '@alga-psa/shared/billingClients/paymentTermRules';
import logger from '@alga-psa/core/logger';
import { withAuth } from '@alga-psa/auth';
import { revalidatePath } from 'next/cache';
import { ISecretProvider } from '@alga-psa/core';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, writeAccountingAudit } from '@alga-psa/db';
import {
  isQboAutomatedSalesTaxEnabled,
  setQboAutomatedSalesTaxEnabled
} from '../lib/qbo/qboTaxSettings';
import { setTenantQboEnvironmentSetting } from '../lib/qbo/qboEnvironmentSettings';
import {
  clearQboCompanyCountryCacheForTenant,
  getQboCompanyCountry,
  isUnitedStatesQboCountry
} from '../lib/qbo/qboCompanyCountry';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  QboClientService,
  QBO_CLIENT_ID_SECRET_NAME,
  QBO_CLIENT_SECRET_SECRET_NAME,
  getExplicitTenantQboEnvironment,
  getQboEnvironment,
  getQboOAuthScopes,
  getQboRedirectUri,
  resolveQboOAuthCredentials,
  type QboEnvironment
} from '../lib/qbo/qboClientService';
import {
  PROVIDER_QBO,
  disconnectProvider,
  forceFinalizeProviderDisconnect,
  getProviderDisconnectStatusInfo,
  type ProviderDisconnectStatusInfo,
  type DisconnectServiceResult,
} from '../lib/providerDisconnect';
import type { IUserWithRoles } from '@alga-psa/types';

// Corrected QboCredentials interface (using ISO strings for dates)
interface QboCredentials {
  accessToken: string;
  refreshToken: string;
  realmId: string;
  accessTokenExpiresAt: string; // Store as ISO string
  refreshTokenExpiresAt: string; // Store as ISO string
  environment?: QboEnvironment; // Stamped at callback time; absent on older connections
}

// Define the expected response structure based on Sec 5.5.2
export interface QboConnectionSummary {
  realmId: string;
  displayName: string;
  status: 'active' | 'expired' | 'error';
  lastValidatedAt?: string | null;
  error?: string | null;
  /** The Intuit environment this realm lives in; drives the app.qbo deep link. */
  environment?: QboEnvironment;
}

export interface QboCredentialStatus {
  clientIdConfigured: boolean;
  clientSecretConfigured: boolean;
  ready: boolean;
  clientIdMasked?: string;
  clientSecretMasked?: string;
  /**
   * Which Intuit app the OAuth flow will actually use: 'tenant' for credentials
   * this tenant registered itself, 'app' for the deployment-wide app a hosted
   * operator configured. Null when neither resolves. Provenance only — the
   * app-level values themselves never leave the server.
   */
  source?: 'tenant' | 'app' | null;
}

export interface QboConnectionStatus {
  connected: boolean;
  connections: QboConnectionSummary[];
  defaultRealmId?: string | null;
  defaultConnection?: QboConnectionSummary;
  redirectUri: string;
  scopes: string[];
  environment: QboEnvironment;
  /**
   * Where `environment` came from: 'tenant' when this tenant explicitly chose
   * it, 'deployment' when it is only the deployment-wide default. The two are
   * not interchangeable — Intuit accepts an app's Development keys only against
   * sandbox companies, so a tenant that deliberately picked sandbox must bring
   * its own app, while a deployment-wide sandbox default (dev, self-host) may
   * legitimately use the shared app. Callers that gate on "needs own keys" must
   * read this, not `environment` alone.
   */
  environmentSource: 'tenant' | 'deployment';
  credentials: QboCredentialStatus;
  /**
   * Durable disconnect state, when a disconnect has been started. Non-null
   * while provider-side cleanup is pending or after it concluded; the settings
   * UI uses it to show pending/partial/force-finalize states.
   */
  disconnect?: ProviderDisconnectStatusInfo | null;
  error?: string;
  errorCode?: 'FORBIDDEN' | 'ENTERPRISE_REQUIRED';
}

type QboCatalogActionError = ActionMessageError | ActionPermissionError;
type QboCatalogResult<T> = Promise<T[] | QboCatalogActionError>;

function isEnterpriseEdition(): boolean {
  return (
    (process.env.EDITION ?? '').toLowerCase() === 'ee' ||
    (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise'
  );
}

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 4) return '•'.repeat(value.length);
  return `${'•'.repeat(Math.max(0, value.length - 4))}${value.slice(-4)}`;
}

function qboConnectionStatusError(
  error: string,
  errorCode: NonNullable<QboConnectionStatus['errorCode']>
): QboConnectionStatus {
  return {
    connected: false,
    connections: [],
    redirectUri: '',
    scopes: getQboOAuthScopes(),
    environment: getQboEnvironment(),
    environmentSource: 'deployment',
    credentials: {
      clientIdConfigured: false,
      clientSecretConfigured: false,
      ready: false,
    },
    error,
    errorCode,
  };
}

type QboCatalog =
  | 'accounts'
  | 'classes'
  | 'departments'
  | 'items'
  | 'taxCodes'
  | 'customers'
  | 'paymentTerms';

const QBO_CATALOG_LABELS: Record<QboCatalog, string> = {
  accounts: 'QuickBooks accounts',
  classes: 'QuickBooks classes',
  departments: 'QuickBooks departments',
  items: 'QuickBooks items',
  taxCodes: 'QuickBooks tax codes',
  customers: 'QuickBooks customers',
  paymentTerms: 'QuickBooks payment terms',
};

// A frame plus an English catalogue name does not translate, so every catalogue
// names its own whole sentence.
const QBO_CATALOG_KEYS: Record<QboCatalog, { notConnected: string; reconnect: string; loadFailed: string }> = {
  accounts: {
    notConnected: 'msp/integrations:errors.qbo.accounts.notConnected',
    reconnect: 'msp/integrations:errors.qbo.accounts.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.accounts.loadFailed',
  },
  classes: {
    notConnected: 'msp/integrations:errors.qbo.classes.notConnected',
    reconnect: 'msp/integrations:errors.qbo.classes.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.classes.loadFailed',
  },
  departments: {
    notConnected: 'msp/integrations:errors.qbo.departments.notConnected',
    reconnect: 'msp/integrations:errors.qbo.departments.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.departments.loadFailed',
  },
  items: {
    notConnected: 'msp/integrations:errors.qbo.items.notConnected',
    reconnect: 'msp/integrations:errors.qbo.items.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.items.loadFailed',
  },
  taxCodes: {
    notConnected: 'msp/integrations:errors.qbo.taxCodes.notConnected',
    reconnect: 'msp/integrations:errors.qbo.taxCodes.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.taxCodes.loadFailed',
  },
  customers: {
    notConnected: 'msp/integrations:errors.qbo.customers.notConnected',
    reconnect: 'msp/integrations:errors.qbo.customers.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.customers.loadFailed',
  },
  paymentTerms: {
    notConnected: 'msp/integrations:errors.qbo.paymentTerms.notConnected',
    reconnect: 'msp/integrations:errors.qbo.paymentTerms.reconnect',
    loadFailed: 'msp/integrations:errors.qbo.paymentTerms.loadFailed',
  },
};

function qboCatalogNotConnected(catalog: QboCatalog): QboCatalogActionError {
  return actionError(
    `Connect QuickBooks before loading ${QBO_CATALOG_LABELS[catalog]}.`,
    QBO_CATALOG_KEYS[catalog].notConnected,
  );
}

function isQboReconnectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes('re-authentic') ||
    message.includes('refresh token') ||
    message.includes('invalid_grant') ||
    message.includes('unauthorized') ||
    message.includes('expired') ||
    message.includes('401')
  );
}

function qboErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') {
    return null;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function qboConnectionStatusMessage(error: unknown): string {
  const code = qboErrorCode(error);

  if (code === 'QBO_CONFIG_MISSING') {
    return 'QuickBooks client credentials are not configured. Add credentials and reconnect QuickBooks.';
  }

  if (code === 'QBO_SETUP_INCOMPLETE') {
    return 'No QuickBooks company is connected yet. Click Connect QuickBooks to authorize one.';
  }

  if (code === 'QBO_AUTH_ERROR' || isQboReconnectError(error)) {
    return 'Your QuickBooks connection has expired. Reconnect QuickBooks to continue.';
  }

  if (code === 'QBO_REFRESH_FAILED') {
    return 'QuickBooks token refresh failed. Reconnect QuickBooks if the problem persists.';
  }

  if (code === 'QBO_INIT_FAILED') {
    return 'Failed to initialize the QuickBooks connection. Reconnect QuickBooks and try again.';
  }

  return 'Could not check QuickBooks connection status. Try again, or reconnect QuickBooks if the problem persists.';
}

function qboCatalogFetchError(catalog: QboCatalog, errors: unknown[]): QboCatalogActionError {
  const catalogName = QBO_CATALOG_LABELS[catalog];
  if (errors.some(isQboReconnectError)) {
    return actionError(
      `Reconnect QuickBooks before loading ${catalogName}.`,
      QBO_CATALOG_KEYS[catalog].reconnect,
    );
  }

  return actionError(
    `Could not load ${catalogName}. Try again, or reconnect QuickBooks if the problem persists.`,
    QBO_CATALOG_KEYS[catalog].loadFailed,
  );
}

async function getQboUpdateAccessError(user: IUserWithRoles): Promise<string | null> {
  if (!isEnterpriseEdition()) {
    return 'QuickBooks Online integration is only available in Enterprise Edition.';
  }

  const allowed = await hasPermission(user, 'accounting_integrations', 'connections_manage');
  if (!allowed) {
    return 'Forbidden: You do not have permission to manage QuickBooks integration connections.';
  }

  return null;
}

// --- Helper Functions using ISecretProvider ---

const QBO_CREDENTIALS_SECRET_NAME = 'qbo_credentials';
const CATALOG_CACHE_TTL_MS = 60_000;

type QboCredentialsMap = Record<string, QboCredentials>;
type CacheEntry<T> = {
  value: T;
  expiresAt: number;
};

type QboItemRow = {
  Id?: string;
  id?: string;
  Name?: string;
  name?: string;
};

type QboTaxCodeRow = {
  Id?: string;
  id?: string;
  Name?: string;
  name?: string;
  Description?: string;
  Active?: boolean;
  SalesTaxRateList?: {
    TaxRateDetail?: Array<{
      TaxRateRef?: { value?: string; name?: string };
      TaxTypeApplicable?: string;
    }>;
  };
};

type QboTaxRateRow = {
  Id?: string;
  RateValue?: number | string;
};

type QboTermRow = QuickBooksTermFields & {
  Id?: string;
  id?: string;
  Name?: string;
  name?: string;
};

type QboClientInfoRow = {
  ClientName?: string;
  Name?: string;
  name?: string;
  CompanyName?: string;
  companyName?: string;
};

type QboCustomerRow = {
  Id: string;
  DisplayName?: string;
  Active?: boolean;
};

function buildCacheKey(tenantId: string, realmId: string | null, scope: string): string {
  return `${tenantId}:${realmId ?? 'default'}:${scope}`;
}

const QBO_QUERY_PAGE_SIZE = 1000;

/**
 * Pages through a QBO query using STARTPOSITION/MAXRESULTS until exhausted.
 * QBO returns only 100 rows when MAXRESULTS is omitted and caps it at 1000, so
 * an unpaged query silently truncates any catalog past the first hundred — an
 * Automated Sales Tax company accumulates a tax code per jurisdiction it bills
 * into, and a long-lived company file outgrows that quickly.
 */
async function queryAllPages<T>(qboClient: QboClientService, baseQuery: string): Promise<T[]> {
  const rows: T[] = [];
  let startPosition = 1;

  while (true) {
    const page = await qboClient.query<T>(
      `${baseQuery} STARTPOSITION ${startPosition} MAXRESULTS ${QBO_QUERY_PAGE_SIZE}`
    );
    rows.push(...page);
    if (page.length < QBO_QUERY_PAGE_SIZE) break;
    startPosition += QBO_QUERY_PAGE_SIZE;
  }

  return rows;
}

function getCachedValue<T>(
  cache: Map<string, CacheEntry<T>>,
  key: string
): T | null {
  const entry = cache.get(key);
  if (!entry) {
    return null;
  }
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedValue<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T): void {
  cache.set(key, {
    value,
    expiresAt: Date.now() + CATALOG_CACHE_TTL_MS
  });
}

const itemCache = new Map<string, CacheEntry<QboItem[]>>();
const taxCodeCache = new Map<string, CacheEntry<QboTaxCode[]>>();
const termCache = new Map<string, CacheEntry<QboTerm[]>>();
const customerCache = new Map<string, CacheEntry<QboCustomer[]>>();
const accountCache = new Map<string, CacheEntry<QboAccount[]>>();
const classCache = new Map<string, CacheEntry<QboClass[]>>();
const departmentCache = new Map<string, CacheEntry<QboDepartment[]>>();

function clearCacheEntriesForTenant<T>(
  cache: Map<string, CacheEntry<T>>,
  tenantId: string
): void {
  const prefix = `${tenantId}:`;
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
    }
  }
}

function clearAllCatalogCachesForTenant(tenantId: string): void {
  clearCacheEntriesForTenant(itemCache, tenantId);
  clearCacheEntriesForTenant(taxCodeCache, tenantId);
  clearCacheEntriesForTenant(termCache, tenantId);
  clearCacheEntriesForTenant(customerCache, tenantId);
  clearCacheEntriesForTenant(accountCache, tenantId);
  clearCacheEntriesForTenant(classCache, tenantId);
  clearCacheEntriesForTenant(departmentCache, tenantId);
  clearQboCompanyCountryCacheForTenant(tenantId);
}

export async function resetQboCatalogCacheForTenant(tenantId: string): Promise<void> {
  clearAllCatalogCachesForTenant(tenantId);
}

function normalizeItemRow(row: QboItemRow): QboItem {
  return {
    id: row.Id ?? row.id ?? '',
    name: row.Name ?? row.name ?? ''
  };
}

function normalizeTaxCodeRow(
  row: QboTaxCodeRow,
  ratePercentByTaxRateId: Map<string, number>
): QboTaxCode {
  // A tax code's effective rate is the sum of its sales-rate components
  // (TaxGroup codes combine several TaxRates, e.g. state + county).
  let ratePercent: number | null = null;
  for (const detail of row.SalesTaxRateList?.TaxRateDetail ?? []) {
    const rateId = detail.TaxRateRef?.value;
    if (!rateId) continue;
    const rate = ratePercentByTaxRateId.get(rateId);
    if (rate === undefined) continue;
    ratePercent = (ratePercent ?? 0) + rate;
  }

  const description = row.Description?.trim();
  return {
    id: row.Id ?? row.id ?? '',
    name: row.Name ?? row.name ?? '',
    description: description && description.length > 0 ? description : null,
    ratePercent
  };
}

function normalizeCustomerRow(row: QboCustomerRow): QboCustomer {
  return {
    id: row.Id,
    name: row.DisplayName ?? row.Id,
    active: row.Active !== false,
  };
}

function normalizeTermRow(row: QboTermRow): QboTerm {
  return {
    rule: quickBooksTermRule(row),
    id: row.Id ?? row.id ?? '',
    name: row.Name ?? row.name ?? ''
  };
}

async function checkBillingReadAccess(user: IUserWithRoles): Promise<void> {
  const allowed = await hasPermission(user, 'accounting_integrations', 'catalog_read');
  if (!allowed) {
    throw new Error('Forbidden: You do not have permission to view QuickBooks integration settings.');
  }
}

/**
 * Catalog contents (customers, accounts, classes, departments, items, tax
 * codes, terms) require accounting_integrations:catalog_read — granted by default to Admin
 * and Finance only. Connection diagnostics stay on billing_settings:read via
 * checkBillingReadAccess so status screens work without catalog access.
 */
async function getQboCatalogAccessError(user: IUserWithRoles): Promise<QboCatalogActionError | null> {
  if (!isEnterpriseEdition()) {
    return actionError('QuickBooks Online integration is only available in Enterprise Edition.', 'msp/integrations:errors.qbo.enterpriseOnly');
  }

  const allowed = await hasPermission(user, 'accounting_integrations', 'catalog_read');
  if (!allowed) {
    return permissionError('Forbidden: You do not have permission to view QuickBooks integration settings.', 'msp/integrations:errors.qbo.viewPermission');
  }

  return null;
}

async function getTenantCredentialMap(tenantId: string): Promise<QboCredentialsMap> {
  const secretProvider = await getSecretProviderInstance();
  const secret = await secretProvider.getTenantSecret(tenantId, QBO_CREDENTIALS_SECRET_NAME);
  if (!secret) {
    return {};
  }

  try {
    const parsed = JSON.parse(secret) as unknown;
    if (typeof parsed !== 'object' || parsed === null) {
      logger.warn('QBO credentials secret was not an object', { tenantId });
      return {};
    }
    const entries = Object.entries(parsed as Record<string, QboCredentials>).filter(
      ([realmId, creds]) => {
        if (!realmId) {
          return false;
        }
        if (
          typeof creds !== 'object' ||
          !creds ||
          !creds.accessToken ||
          !creds.refreshToken ||
          !creds.realmId
        ) {
          logger.warn('Skipping malformed QBO credential entry', {
            tenantId,
            realmId
          });
          return false;
        }
        return true;
      }
    );
    return Object.fromEntries(entries);
  } catch (error) {
    logger.error('Failed to parse QBO credential secret', { tenantId, error });
    return {};
  }
}

type QboRealmResolution =
  | { realmId: string }
  | { failure: 'not_connected' | 'invalid_realm' };

/**
 * Resolves the single realm a catalog read is allowed to touch. An explicitly
 * requested realm must be one of the tenant's connected realms — otherwise the
 * request fails closed with no provider query at all. Only when no realm is
 * requested does the tenant's first connected realm serve as the default;
 * there is never a fallback from one realm to another.
 */
function resolveCatalogRealm(
  credentials: QboCredentialsMap,
  requestedRealmId: string | null
): QboRealmResolution {
  const realmIds = Object.keys(credentials);
  if (requestedRealmId) {
    return realmIds.includes(requestedRealmId)
      ? { realmId: requestedRealmId }
      : { failure: 'invalid_realm' };
  }
  const [defaultRealmId] = realmIds;
  return defaultRealmId ? { realmId: defaultRealmId } : { failure: 'not_connected' };
}

/**
 * Shared catalog fetch: resolve exactly one realm, contact the provider only
 * when that realm is valid, and surface a calm reconnect/not-connected error
 * otherwise.
 */
async function fetchQboCatalog<T>(
  tenant: string,
  catalog: QboCatalog,
  requestedRealmId: string | null,
  fetchRows: (client: QboClientService) => Promise<T[]>
): Promise<{ realmId: string; rows: T[] } | QboCatalogActionError> {
  const credentials = await getTenantCredentialMap(tenant);
  const resolution = resolveCatalogRealm(credentials, requestedRealmId);

  if ('failure' in resolution) {
    if (resolution.failure === 'invalid_realm') {
      logger.warn('QBO catalog requested for a realm that is not connected', {
        tenantId: tenant,
        catalog,
        requestedRealmId
      });
      return actionError(
        `Reconnect QuickBooks before loading ${QBO_CATALOG_LABELS[catalog]}.`,
        QBO_CATALOG_KEYS[catalog].reconnect,
      );
    }
    logger.warn('Unable to load QBO catalog: no credential entries found', {
      tenantId: tenant,
      catalog
    });
    return qboCatalogNotConnected(catalog);
  }

  try {
    logger.debug('Fetching QBO catalog', { tenantId: tenant, catalog, realmId: resolution.realmId });
    const qboClient = await QboClientService.create(tenant, resolution.realmId);
    const rows = await fetchRows(qboClient);
    return { realmId: resolution.realmId, rows };
  } catch (error) {
    logger.warn('Failed to fetch QBO catalog', {
      tenantId: tenant,
      catalog,
      realmId: resolution.realmId,
      error
    });
    return qboCatalogFetchError(catalog, [error]);
  }
}

export async function getTenantQboCredentials(
  secretProvider: ISecretProvider,
  tenantId: string,
  realmId: string
): Promise<QboCredentials | null> {
  const secret = await secretProvider.getTenantSecret(tenantId, QBO_CREDENTIALS_SECRET_NAME);
  if (!secret) {
    logger.warn('QBO credentials secret not found', { tenantId });
    return null;
  }
  try {
    const allCredentials = JSON.parse(secret) as Record<string, QboCredentials>;
    if (typeof allCredentials !== 'object' || allCredentials === null) {
      logger.warn('QBO credentials secret not an object', { tenantId });
      return null;
    }
    const credentials = allCredentials[realmId];
    if (
      credentials &&
      credentials.accessToken &&
      credentials.refreshToken &&
      credentials.realmId === realmId &&
      credentials.accessTokenExpiresAt &&
      credentials.refreshTokenExpiresAt
    ) {
      return credentials;
    }
    logger.warn('QBO credentials secret missing realm entry', { tenantId, realmId });
    return null;
  } catch (error) {
    logger.error('Unable to parse QBO credentials secret', { tenantId, realmId, error });
    return null;
  }
}

// --- Disconnect result types ---
export interface QboDisconnectActionResult {
  success: boolean;
  /**
   * 'disconnected' when provider cleanup was confirmed and local credentials
   * were removed; 'pending'/'partial' while retryable provider cleanup is in
   * flight; 'failed_permanent' when an operator force-finalize is required.
   */
  status: 'disconnected' | 'pending' | 'partial' | 'failed_permanent';
  error?: string;
  pendingTargets?: number;
  failedTargets?: number;
}

function mapDisconnectProgress(progress: DisconnectServiceResult): QboDisconnectActionResult {
  switch (progress.status) {
    case 'disconnected':
    case 'already_disconnected':
    case 'no_credentials':
      return { success: true, status: 'disconnected' };
    case 'partial':
      return {
        success: false,
        status: 'partial',
        error: progress.error,
        pendingTargets: progress.record?.targets.filter((t) => t.status === 'pending_revocation').length,
        failedTargets: progress.record?.targets.filter((t) => t.status === 'failed_permanent').length,
      };
    case 'pending':
      return { success: false, status: 'pending', error: progress.error };
    case 'failed_permanent':
      return { success: false, status: 'failed_permanent', error: progress.error };
  }
}

export const forceFinalizeQboDisconnect = withAuth(async (
  user,
  { tenant },
  input: { reason: string }
): Promise<{ success: boolean; error?: string }> => {
  try {
    const accessError = await getQboUpdateAccessError(user);
    if (accessError) {
      return { success: false, error: accessError };
    }

    if (!input?.reason?.trim()) {
      return { success: false, error: 'A reason is required to force-finalize a QuickBooks disconnect.' };
    }

    const { knex } = await createTenantKnex();
    const progress = await forceFinalizeProviderDisconnect(knex, tenant, PROVIDER_QBO, {
      userId: user.user_id,
      reason: input.reason.trim(),
    });

    revalidatePath('/msp/settings');
    if (progress.status === 'disconnected' || progress.status === 'already_disconnected') {
      return { success: true };
    }
    return { success: false, error: progress.error };
  } catch (error) {
    logger.error('QuickBooks force-finalize disconnect failed', { tenantId: tenant, error });
    return { success: false, error: 'Failed to finalize the QuickBooks disconnect. Please try again.' };
  }
});

// --- QBO API Call Helper ---

// --- QBO Entity Types ---

export interface QboItem { // Exporting for use in components
  id: string; // QBO ItemRef.value
  name: string; // Qbo Item Name
}

export interface QboTaxCode { // Exporting for use in components
  id: string; // QBO TaxCodeRef.value
  name: string; // Qbo TaxCode Name
  /** QBO TaxCode.Description when it adds information beyond the name. */
  description?: string | null;
  /** Combined sales rate (%) summed from the code's TaxRate components, when resolvable. */
  ratePercent?: number | null;
}

export interface QboTerm { // Exporting for use in components
  rule: PaymentTermRule | null;
  id: string; // QBO SalesTermRef.value
  name: string; // Qbo Term Name
}

export interface QboCustomer { // Exporting for use in components
  id: string; // QBO Customer.Id
  name: string; // QBO Customer.DisplayName
  active: boolean; // QBO Customer.Active
}

export interface QboAccount { // Exporting for use in components
  id: string; // QBO Account.Id
  name: string; // QBO Account.Name
  accountType: string; // QBO Account.AccountType
}

export interface QboClass { // Exporting for use in components
  id: string; // QBO Class.Id
  name: string; // QBO Class.Name
}

export interface QboDepartment { // Exporting for use in components
  id: string; // QBO Department.Id
  name: string; // QBO Department.Name
}

type QboAccountRow = {
  Id?: string;
  id?: string;
  Name?: string;
  name?: string;
  AccountType?: string;
  accountType?: string;
};

type QboClassRow = {
  Id?: string;
  id?: string;
  Name?: string;
  name?: string;
  Active?: boolean;
};

type QboDepartmentRow = {
  Id?: string;
  id?: string;
  Name?: string;
  name?: string;
};

const DEPOSIT_ACCOUNT_TYPES = new Set(['Bank', 'Other Current Asset']);

function normalizeAccountRow(row: QboAccountRow): QboAccount {
  return {
    id: row.Id ?? row.id ?? '',
    name: row.Name ?? row.name ?? '',
    accountType: row.AccountType ?? row.accountType ?? ''
  };
}

function normalizeClassRow(row: QboClassRow): QboClass {
  return {
    id: row.Id ?? row.id ?? '',
    name: row.Name ?? row.name ?? ''
  };
}

function normalizeDepartmentRow(row: QboDepartmentRow): QboDepartment {
  return {
    id: row.Id ?? row.id ?? '',
    name: row.Name ?? row.name ?? ''
  };
}

// --- Server Actions ---

/**
 * Fetches QBO Accounts filtered to valid payment deposit targets:
 * AccountType in ('Bank', 'Other Current Asset').
 * Mirrors the getQboItems cache/realm-priority/EE+read-gate pattern.
 */
export const getQboAccounts = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboAccount> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'accounts');
  const cached = getCachedValue(accountCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'accounts', targetRealm, async (qboClient) => {
    const rows = await qboClient.query<QboAccountRow>('SELECT Id, Name, AccountType FROM Account');
    return rows
      .map(normalizeAccountRow)
      .filter((a) => DEPOSIT_ACCOUNT_TYPES.has(a.accountType));
  });
  if (!('rows' in result)) return result;

  setCachedValue(accountCache, buildCacheKey(tenant, result.realmId, 'accounts'), result.rows);
  return [...result.rows];
});

/**
 * Fetches QBO Classes (active only) for use in per-line ClassRef assignment.
 * Mirrors the getQboItems cache/realm-priority/EE+read-gate pattern.
 */
export const getQboClasses = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboClass> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'classes');
  const cached = getCachedValue(classCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'classes', targetRealm, async (qboClient) => {
    const rows = await qboClient.query<QboClassRow>('SELECT Id, Name FROM Class');
    return rows
      .filter((r) => r.Active !== false)
      .map(normalizeClassRow);
  });
  if (!('rows' in result)) return result;

  setCachedValue(classCache, buildCacheKey(tenant, result.realmId, 'classes'), result.rows);
  return [...result.rows];
});

/**
 * Fetches QBO Departments for use in invoice-header DepartmentRef assignment.
 * Mirrors the getQboItems cache/realm-priority/EE+read-gate pattern.
 */
export const getQboDepartments = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboDepartment> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'departments');
  const cached = getCachedValue(departmentCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'departments', targetRealm, async (qboClient) => {
    const rows = await qboClient.query<QboDepartmentRow>('SELECT Id, Name FROM Department');
    return rows.map(normalizeDepartmentRow);
  });
  if (!('rows' in result)) return result;

  setCachedValue(departmentCache, buildCacheKey(tenant, result.realmId, 'departments'), result.rows);
  return [...result.rows];
});

/**
 * Fetches a list of Items (Products/Services) from QuickBooks Online.
 * When a realmId is provided, attempts to load catalog data for that realm first.
 * Falls back to any other connected realms if necessary.
 */
export const getQboItems = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboItem> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'items');
  const cached = getCachedValue(itemCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'items', targetRealm, async (qboClient) => {
    const qboItems = await queryAllPages<QboItemRow>(qboClient, 'SELECT Id, Name FROM Item');
    return qboItems.map(normalizeItemRow);
  });
  if (!('rows' in result)) return result;

  setCachedValue(itemCache, buildCacheKey(tenant, result.realmId, 'items'), result.rows);
  return [...result.rows];
});

/**
 * Server Action to fetch the current QuickBooks Online connection status for the tenant.
 * Uses QboClientService which automatically handles token refresh.
 * Corresponds to Task 82.
 */
export const getQboConnectionStatus = withAuth(async (
  user,
  { tenant }
): Promise<QboConnectionStatus> => {
  if (!isEnterpriseEdition()) {
    return qboConnectionStatusError(
      'QuickBooks Online integration is only available in Enterprise Edition.',
      'ENTERPRISE_REQUIRED',
    );
  }

  try {
    await checkBillingReadAccess(user);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Forbidden')) {
      return qboConnectionStatusError(error.message, 'FORBIDDEN');
    }
    throw error;
  }

  const secretProvider = await getSecretProviderInstance();
  const [storedClientId, storedClientSecret, redirectUri, resolvedCredentials] = await Promise.all([
    secretProvider.getTenantSecret(tenant, QBO_CLIENT_ID_SECRET_NAME),
    secretProvider.getTenantSecret(tenant, QBO_CLIENT_SECRET_SECRET_NAME),
    getQboRedirectUri(secretProvider),
    resolveQboOAuthCredentials(tenant, secretProvider).catch(() => null)
  ]);
  const clientId = typeof storedClientId === 'string' ? storedClientId.trim() : '';
  const clientSecret = typeof storedClientSecret === 'string' ? storedClientSecret.trim() : '';
  const credentialStatus: QboCredentialStatus = {
    clientIdConfigured: Boolean(clientId),
    clientSecretConfigured: Boolean(clientSecret),
    ready: Boolean(resolvedCredentials),
    clientIdMasked: clientId ? maskSecret(clientId) : undefined,
    clientSecretMasked: clientSecret ? maskSecret(clientSecret) : undefined,
    source: resolvedCredentials?.source ?? null
  };
  const explicitEnvironment = await getExplicitTenantQboEnvironment(tenant);
  const tenantEnvironment = explicitEnvironment ?? getQboEnvironment();
  const baseStatus = {
    redirectUri,
    scopes: getQboOAuthScopes(),
    environment: tenantEnvironment,
    environmentSource: (explicitEnvironment ? 'tenant' : 'deployment') as 'tenant' | 'deployment',
    credentials: credentialStatus
  };

  const { knex } = await createTenantKnex();
  const disconnect = await getProviderDisconnectStatusInfo(knex, tenant, PROVIDER_QBO).catch(() => null);
  const disconnectBlocking = disconnect !== null && disconnect.status !== 'finalized';

  try {
    const credentialMap = await getTenantCredentialMap(tenant);
    const entries = Object.entries(credentialMap);

    if (entries.length === 0) {
      logger.warn('No QuickBooks credentials stored for tenant', { tenantId: tenant });
      return {
        ...baseStatus,
        connected: false,
        connections: [],
        disconnect,
        error: disconnectBlocking
          ? 'QuickBooks is being disconnected. Sync and exports are paused until the disconnect completes.'
          : credentialStatus.ready
            ? 'No QuickBooks company is connected yet. Click Connect QuickBooks to authorize one.'
            : 'Add a QuickBooks client ID and client secret before connecting QuickBooks Online.'
      };
    }

    const summaries: QboConnectionSummary[] = [];
    let hasActiveConnection = false;
    let defaultRealmId: string | null = null;
    let aggregatedError: string | undefined;

    for (const [realmId, credentials] of entries) {
      let displayName = credentials.realmId ?? realmId;
      let status: QboConnectionSummary['status'] = 'error';
      let lastValidatedAt: string | null = null;
      let summaryError: string | null = null;

      try {
        logger.debug('Validating QuickBooks connection', { tenantId: tenant, realmId });
        const qboClient = await QboClientService.create(tenant, realmId);
        const clientInfoResult = await qboClient.query<QboClientInfoRow>('SELECT CompanyName FROM CompanyInfo');
        const clientInfo = clientInfoResult?.[0];
        const clientName =
          clientInfo?.CompanyName ??
          clientInfo?.ClientName ??
          clientInfo?.Name ??
          clientInfo?.name ??
          clientInfo?.companyName ??
          null;

        displayName = clientName ?? displayName;
        status = 'active';
        hasActiveConnection = true;
        lastValidatedAt = new Date().toISOString();

        if (!defaultRealmId) {
          defaultRealmId = realmId;
        }
      } catch (rawError) {
        const message = qboConnectionStatusMessage(rawError);
        summaryError = message;
        const treatedAsAuthError = isQboReconnectError(rawError);

        status = treatedAsAuthError ? 'expired' : 'error';
        if (!aggregatedError) {
          aggregatedError = message;
        }
        logger.warn('QuickBooks connection validation failed', {
          tenantId: tenant,
          realmId,
          error: message
        });
      }

      summaries.push({
        realmId,
        displayName,
        status,
        lastValidatedAt,
        error: summaryError,
        environment: credentials.environment ?? tenantEnvironment
      });
    }

    if (!defaultRealmId && summaries.length > 0) {
      defaultRealmId = summaries[0]?.realmId ?? null;
    }

    const defaultConnection = summaries.find((summary) => summary.realmId === defaultRealmId);

    return {
      ...baseStatus,
      connected: hasActiveConnection,
      connections: summaries,
      defaultRealmId,
      defaultConnection,
      disconnect,
      error: hasActiveConnection
        ? undefined
        : aggregatedError ?? 'QuickBooks connections require attention. Please reconnect.'
    };
  } catch (error) {
    const message = qboConnectionStatusMessage(error);
    logger.error('QuickBooks connection status check failed', { tenantId: tenant, error });
    return {
      ...baseStatus,
      connected: false,
      connections: [],
      disconnect,
      error: message
    };
  }
});

/**
 * Saves tenant-owned QuickBooks OAuth client credentials. Tenant-owned credentials
 * take precedence over the application-level fallback when starting the OAuth flow
 * and when refreshing tokens.
 */
export const saveQboCredentials = withAuth(async (
  user,
  { tenant },
  input: { clientId: string; clientSecret: string }
): Promise<{ success: boolean; error?: string }> => {
  try {
    const accessError = await getQboUpdateAccessError(user);
    if (accessError) {
      return { success: false, error: accessError };
    }

    const clientId = input.clientId?.trim();
    if (!clientId) {
      return { success: false, error: 'QuickBooks client ID is required.' };
    }

    const clientSecret = input.clientSecret?.trim();
    if (!clientSecret) {
      return { success: false, error: 'QuickBooks client secret is required.' };
    }

    const secretProvider = await getSecretProviderInstance();
    await secretProvider.setTenantSecret(tenant, QBO_CLIENT_ID_SECRET_NAME, clientId);
    await secretProvider.setTenantSecret(tenant, QBO_CLIENT_SECRET_SECRET_NAME, clientSecret);

    logger.info('Saved tenant-owned QuickBooks OAuth credentials', {
      tenantId: tenant,
      clientIdConfigured: true,
      clientSecretConfigured: true
    });

    const { knex: auditKnex } = await createTenantKnex();
    await writeAccountingAudit(auditKnex, tenant, 'accounting_credentials_saved', {
      userId: user.user_id,
      provider: 'qbo',
      details: { action: 'replace_client_credentials', source: 'tenant' },
    }).catch((error) => {
      logger.warn('Failed to write QBO credentials audit entry', { tenantId: tenant, error });
    });

    revalidatePath('/msp/settings');
    return { success: true };
  } catch (error) {
    logger.error('Failed to save tenant-owned QuickBooks OAuth credentials', {
      tenantId: tenant,
      error
    });
    return {
      success: false,
      error: 'Failed to save QuickBooks credentials. Please try again.'
    };
  }
});

/**
 * Disconnects the QuickBooks Online integration for the current tenant.
 *
 * Durable, provider-first workflow: credentials are tombstoned immediately so
 * sync/export paths stop using them, then each connected realm's OAuth grant
 * is revoked with Intuit before local deletion. Transient provider failures
 * leave the disconnect pending (retried by the scheduled job); permanent
 * failures require an operator force-finalize. Repeat calls are idempotent.
 * Corresponds to Task 84.
 */
export const disconnectQbo = withAuth(async (
  user,
  { tenant }
): Promise<QboDisconnectActionResult> => {
  try {
    const accessError = await getQboUpdateAccessError(user);
    if (accessError) {
      return { success: false, status: 'failed_permanent', error: accessError };
    }

    logger.info('Disconnecting QuickBooks integration', { tenantId: tenant });

    // Drop any cached QBO catalog data immediately; the tombstone already stops
    // the sync/export path, and the cache would otherwise serve up to 60s of
    // stale data.
    clearAllCatalogCachesForTenant(tenant);

    const { knex } = await createTenantKnex();
    const progress = await disconnectProvider(knex, tenant, PROVIDER_QBO, {
      userId: user.user_id,
    });

    const { knex: auditKnex } = await createTenantKnex();
    await writeAccountingAudit(auditKnex, tenant, 'accounting_disconnected', {
      userId: user.user_id,
      provider: 'qbo',
      details: { disconnectStatus: progress.status },
    }).catch((error) => {
      logger.warn('Failed to write QBO disconnect audit entry', { tenantId: tenant, error });
    });

    revalidatePath('/msp/settings');
    return mapDisconnectProgress(progress);
  } catch (error: unknown) {
    logger.error('QuickBooks disconnect failed', { tenantId: tenant, error });
    return {
      success: false,
      status: 'pending',
      error: 'Failed to disconnect QuickBooks. Please try again.'
    };
  }
});


/**
 * Fetches a list of TaxCodes from QuickBooks Online.
 * A requested realm must be connected; unknown realms return a validation error.
 */
export const getQboTaxCodes = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboTaxCode> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'tax-codes');
  const cached = getCachedValue(taxCodeCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'taxCodes', targetRealm, async (qboClient) => {
    // SELECT * so the nested SalesTaxRateList comes back — Intuit's own
    // documented TaxCode response carries the rate components only under it,
    // and naming columns omits them. TaxRates then supply the percentages so
    // labels can read "Name (7.25%)". Normalization below keeps only the
    // id/name/description/rate fields the pick list renders.
    const [taxCodeRows, taxRateRows] = await Promise.all([
      queryAllPages<QboTaxCodeRow>(qboClient, 'SELECT * FROM TaxCode'),
      queryAllPages<QboTaxRateRow>(qboClient, 'SELECT Id, RateValue FROM TaxRate')
    ]);

    const ratePercentByTaxRateId = new Map<string, number>();
    for (const rate of taxRateRows) {
      if (!rate.Id) continue;
      const value = Number(rate.RateValue);
      if (Number.isFinite(value)) {
        ratePercentByTaxRateId.set(rate.Id, value);
      }
    }

    // Filtered here rather than as `WHERE Active = true`, which QBO does
    // support: Intuit's published TaxCode response omits Active entirely on
    // the TAX and NON pseudo codes, so a server-side filter would silently
    // drop exactly the two entries an Automated Sales Tax company needs.
    // Inactive codes leave the pick list either way; existing mappings that
    // point at them stay readable via the persisted display-name metadata.
    return taxCodeRows
      .filter((row) => row.Active !== false)
      .map((row) => normalizeTaxCodeRow(row, ratePercentByTaxRateId));
  });
  if (!('rows' in result)) return result;

  setCachedValue(taxCodeCache, buildCacheKey(tenant, result.realmId, 'tax-codes'), result.rows);
  return [...result.rows];
});

/**
 * Chooses the Intuit environment this tenant connects to.
 *
 * Only valid while nothing is connected: a realm ID and its tokens exist in one
 * environment only, so switching with a live connection would leave the stored
 * credentials pointing at a host that does not know them. Sandbox additionally
 * requires the tenant's own Intuit app (Development keys) — enforced where the
 * OAuth credentials are resolved, not here, so the connect route and the
 * settings card both see it.
 */
export const setQboEnvironment = withAuth(async (
  user,
  { tenant },
  options: { environment: QboEnvironment }
): Promise<{ success: boolean; environment?: QboEnvironment; error?: string }> => {
  try {
    const accessError = await getQboUpdateAccessError(user);
    if (accessError) {
      return { success: false, error: accessError };
    }

    const environment = options?.environment;
    if (environment !== 'sandbox' && environment !== 'production') {
      return { success: false, error: 'Choose either the Intuit sandbox or production environment.' };
    }

    const { knex } = await createTenantKnex();

    const disconnect = await getProviderDisconnectStatusInfo(knex, tenant, PROVIDER_QBO).catch(() => null);
    if (disconnect && disconnect.status !== 'finalized') {
      return {
        success: false,
        error: 'QuickBooks is being disconnected. Wait for the disconnect to finish before changing the Intuit environment.'
      };
    }

    const credentials = await getTenantCredentialMap(tenant);
    if (Object.keys(credentials).length > 0) {
      return {
        success: false,
        error: 'Disconnect QuickBooks before changing the Intuit environment. The connected company and its tokens exist only in the environment they were authorized in.'
      };
    }

    await setTenantQboEnvironmentSetting(knex, tenant, environment);

    logger.info('QBO Intuit environment updated', { tenantId: tenant, environment });

    await writeAccountingAudit(knex, tenant, 'accounting_environment_changed', {
      userId: user.user_id,
      provider: 'qbo',
      details: { environment },
    }).catch((error) => {
      logger.warn('Failed to write QBO environment audit entry', { tenantId: tenant, error });
    });

    revalidatePath('/msp/settings');
    return { success: true, environment };
  } catch (error: unknown) {
    logger.error('Failed to update the QBO Intuit environment', { tenantId: tenant, error });
    return { success: false, error: 'Failed to update the Intuit environment. Please try again.' };
  }
});

/**
 * Reads whether QuickBooks Automated Sales Tax (AST) mode is enabled for a realm.
 */
export const getQboAutomatedSalesTaxMode = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): Promise<{ enabled: boolean } | QboCatalogActionError> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const { knex } = await createTenantKnex();
  const enabled = await isQboAutomatedSalesTaxEnabled(knex, tenant, options.realmId ?? null);
  return { enabled };
});

/**
 * Reads the connected QuickBooks company's country for a realm.
 *
 * The tax-code pick list needs it because Intuit's "only TAX/NON on the line"
 * rule applies to US Automated Sales Tax companies only; a Canadian AST
 * company keeps using its own codes. Cached per (tenant, realm) in
 * qboCompanyCountry.ts; an unreadable company reports isUnitedStates false.
 */
export const getQboCompanyCountryInfo = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): Promise<{ country: string | null; isUnitedStates: boolean } | QboCatalogActionError> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const country = await getQboCompanyCountry(tenant, options.realmId ?? null);
  return { country, isUnitedStates: isUnitedStatesQboCountry(country) };
});

/**
 * Enables or disables QuickBooks Automated Sales Tax (AST) mode for a realm.
 * With AST on, tax-delegated exports carry line TaxCodeRefs (mapped value,
 * else TAX/NON) so Intuit's AST engine taxes the lines; the computed tax then
 * flows back through the existing external tax import path.
 */
export const setQboAutomatedSalesTaxMode = withAuth(async (
  user,
  { tenant },
  options: { realmId: string; enabled: boolean }
): Promise<{ success: boolean; enabled?: boolean; error?: string }> => {
  try {
    const accessError = await getQboUpdateAccessError(user);
    if (accessError) {
      return { success: false, error: accessError };
    }

    if (!options.realmId) {
      return { success: false, error: 'A connected QuickBooks company is required to change Automated Sales Tax mode.' };
    }

    const { knex } = await createTenantKnex();
    const realms = await setQboAutomatedSalesTaxEnabled(knex, tenant, options.realmId, options.enabled);

    // The tax-code pick list is assembled from the cached catalog plus the
    // TAX/NON pseudo codes, and the pseudo codes appear only under AST — so the
    // cached list is wrong the moment this flag flips.
    clearAllCatalogCachesForTenant(tenant);

    logger.info('QBO Automated Sales Tax mode updated', {
      tenantId: tenant,
      realmId: options.realmId,
      enabled: options.enabled
    });

    return { success: true, enabled: realms.includes(options.realmId) };
  } catch (error: unknown) {
    logger.error('Failed to update QBO Automated Sales Tax mode', {
      tenantId: tenant,
      realmId: options.realmId,
      error
    });
    return { success: false, error: 'Failed to update Automated Sales Tax mode. Please try again.' };
  }
});

/**
 * Fetches a list of Terms from QuickBooks Online.
 * A requested realm must be connected; unknown realms return a validation error.
 */
/**
 * Fetches a paged list of Customers from QuickBooks Online.
 * Pages through all results using STARTPOSITION/MAXRESULTS (1000 per page).
 * A requested realm must be connected; unknown realms return a validation error.
 * Results are cached for CATALOG_CACHE_TTL_MS per (tenant, realm) pair.
 */
export const getQboCustomers = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboCustomer> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'customers');
  const cached = getCachedValue(customerCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'customers', targetRealm, async (qboClient) => {
    const customerRows = await queryAllPages<QboCustomerRow>(
      qboClient,
      'SELECT Id, DisplayName, Active FROM Customer'
    );
    return customerRows.map(normalizeCustomerRow);
  });
  if (!('rows' in result)) return result;

  setCachedValue(customerCache, buildCacheKey(tenant, result.realmId, 'customers'), result.rows);
  return [...result.rows];
});

export const getQboTerms = withAuth(async (
  user,
  { tenant },
  options: { realmId?: string | null } = {}
): QboCatalogResult<QboTerm> => {
  const accessError = await getQboCatalogAccessError(user);
  if (accessError) return accessError;

  const targetRealm = options.realmId ?? null;
  const cacheKey = buildCacheKey(tenant, targetRealm, 'terms');
  const cached = getCachedValue(termCache, cacheKey);
  if (cached) {
    return [...cached];
  }

  const result = await fetchQboCatalog(tenant, 'paymentTerms', targetRealm, async (qboClient) => {
    const qboTerms = await qboClient.query<QboTermRow>('SELECT * FROM Term');
    return qboTerms.filter(row => row.Active !== false).map(normalizeTermRow);
  });
  if (!('rows' in result)) return result;

  setCachedValue(termCache, buildCacheKey(tenant, result.realmId, 'terms'), result.rows);
  return [...result.rows];
});
