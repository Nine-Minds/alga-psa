import axios, { AxiosError, AxiosRequestConfig } from 'axios';
import logger from '@alga-psa/core/logger';
import { getSecretProviderInstance, type ISecretProvider } from '@alga-psa/core/secrets';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { retireTerminalDisconnectRecord } from '../providerDisconnect/retire';
import {
  getProviderCredentialWriteDisposition,
  withProviderCredentialLock,
} from '../providerDisconnect/lock';
import { PROVIDER_XERO } from '../providerDisconnect/types';
import { notifyAccountingConnectionChanged } from '../accountingConnectionChangeProvider';
import { XERO_REFERENCE_PO_SEPARATOR, referenceCarriesNumber } from './xeroReference';
import {
  resolveXeroDefaultSelection,
  type XeroDefaultSelection
} from './xeroRealmIdentity';
import { AppError, fromMinorUnits, sanitizeLogString, sanitizeProviderMessage, toMinorUnits, toSafeProviderError } from '@alga-psa/core';
import type {
  ExternalCompanyRecord,
  NormalizedCompanyPayload
} from '@alga-psa/types';

// Re-export types for dependent modules
export type { ExternalCompanyRecord, NormalizedCompanyPayload } from '@alga-psa/types';

// Env overrides exist so test environments can point at a local Xero
// provider simulator (tools/smoke-sim/accounting-provider-simulator.cjs or
// packages/emulators/xero), mirroring QBO_OAUTH_TOKEN_URL/QBO_API_BASE_URL
// for QBO and MICROSOFT_GRAPH_BASE_URL for Graph. They resolve lazily so a
// test can set them after module load; when unset every call targets the real
// Xero hosts.
const XERO_TOKEN_ENDPOINT_DEFAULT = 'https://identity.xero.com/connect/token';
const XERO_API_BASE_URL_DEFAULT = 'https://api.xero.com/api.xro/2.0';
const XERO_CONNECTIONS_URL_DEFAULT = 'https://api.xero.com/connections';
const XERO_REVOCATION_URL_DEFAULT = 'https://identity.xero.com/connect/revocation';
const XERO_CREDENTIALS_SECRET = 'xero_credentials';
const XERO_CLIENT_ID_SECRET = 'xero_client_id';
const XERO_CLIENT_SECRET_SECRET = 'xero_client_secret';
const ACCESS_TOKEN_BUFFER_SECONDS = 300;
// Minimum scope set covering shipped functionality: invoice export (POST/GET
// /Invoices), contact export (GET/POST /Contacts), read-only settings lookups
// (GET /Accounts, /Items, /TaxRates, /TrackingCategories — covered by
// accounting.settings.read), and inbound payment polling (GET /Payments —
// accounting.payments.read, read-only). No shipped flow writes payments,
// credit notes or voids, so the write scopes are deliberately absent.
const DEFAULT_XERO_SCOPES = [
  'offline_access',
  'accounting.settings.read',
  'accounting.invoices',
  'accounting.payments.read',
  'accounting.contacts'
];

/** The read-only Payments scope required for Xero inbound payment polling. */
export const XERO_PAYMENT_READ_SCOPE = 'accounting.payments.read';

// Xero still honours the pre-granular broad scopes for authorizations granted
// before the split (until its legacy cutoff). A stored connection carrying one
// of these satisfies the granular scope it covers, so existing broad-scope
// connections are never falsely flagged as missing permissions.
const XERO_LEGACY_SCOPE_EQUIVALENTS: Record<string, readonly string[]> = {
  'accounting.settings.read': ['accounting.settings'],
  // Invoice export writes (POST /Invoices), so only the read+write broad scope
  // satisfies it. `accounting.transactions.read` is read-only and must NOT
  // satisfy the invoice write requirement — a read-only legacy grant can poll
  // Payments but cannot export.
  'accounting.invoices': ['accounting.transactions'],
  [XERO_PAYMENT_READ_SCOPE]: [
    'accounting.payments',
    'accounting.transactions',
    'accounting.transactions.read'
  ],
  // Write access to Payments (AlgaPay refund payments). Not a default scope.
  'accounting.payments': ['accounting.transactions'],
  'accounting.contacts': []
};

/**
 * Scopes in `required` that the granted scope string does not satisfy, taking
 * legacy broad-scope equivalents into account.
 *
 * An absent/empty granted scope returns an empty list: the stored grant is
 * unknown, and guessing would block a legacy connection that may be perfectly
 * entitled. Callers use this only to produce an actionable reauthorization
 * message, never to assume a grant exists.
 */
export function computeMissingXeroScopes(
  grantedScope: string | null | undefined,
  required: readonly string[] = DEFAULT_XERO_SCOPES
): string[] {
  if (!grantedScope || grantedScope.trim() === '') {
    return [];
  }
  const granted = new Set(grantedScope.split(/\s+/).filter(Boolean));
  return required.filter((scope) => {
    if (granted.has(scope)) {
      return false;
    }
    const legacy = XERO_LEGACY_SCOPE_EQUIVALENTS[scope] ?? [];
    return !legacy.some((alternative) => granted.has(alternative));
  });
}

/**
 * Whether a stored grant positively includes `scope`. Unlike
 * computeMissingXeroScopes, an unknown grant is not permission: use this
 * before writes that must not be attempted on a guess.
 */
export function hasXeroScopeGrant(grantedScope: string | null | undefined, scope: string): boolean {
  return Boolean(grantedScope?.trim()) && computeMissingXeroScopes(grantedScope, [scope]).length === 0;
}

// Bounds how long an accounting write can still be in flight when a later
// worker looks for it (Xero keeps an Idempotency-Key for six minutes).
const ADJUSTMENT_WRITE_TIMEOUT_MS = 30_000;

// Provider endpoint overrides so test environments can point at the local
// provider simulator (tools/smoke-sim/accounting-provider-simulator.cjs)
// without touching production hosts. They resolve lazily so a test can set
// them after module load; when unset every call targets the real Xero hosts.
function readEndpointOverride(key: string, fallback: string): string {
  return process.env[key]?.trim() || fallback;
}

export function getXeroTokenUrl(): string {
  return readEndpointOverride('XERO_OAUTH_TOKEN_URL', XERO_TOKEN_ENDPOINT_DEFAULT);
}

export function getXeroApiBaseUrl(): string {
  return readEndpointOverride('XERO_API_BASE_URL', XERO_API_BASE_URL_DEFAULT);
}

export function getXeroConnectionsUrl(): string {
  return readEndpointOverride('XERO_CONNECTIONS_URL', XERO_CONNECTIONS_URL_DEFAULT);
}

export function getXeroRevocationUrl(): string {
  return readEndpointOverride('XERO_REVOCATION_URL', XERO_REVOCATION_URL_DEFAULT);
}

// OAuth scope tokens are dot-separated lowercase identifiers such as
// offline_access or accounting.settings.read.
const XERO_SCOPE_TOKEN_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

export const XERO_TOKEN_URL = getXeroTokenUrl();
export const XERO_CREDENTIALS_SECRET_NAME = XERO_CREDENTIALS_SECRET;
export const XERO_CLIENT_ID_SECRET_NAME = XERO_CLIENT_ID_SECRET;
export const XERO_CLIENT_SECRET_SECRET_NAME = XERO_CLIENT_SECRET_SECRET;

const XERO_CLIENT_ID_ENV_FALLBACKS = [
  XERO_CLIENT_ID_SECRET,
  'XERO_CLIENT_ID',
  'XERO_OAUTH_CLIENT_ID',
  'NEXT_PUBLIC_XERO_CLIENT_ID'
];

const XERO_CLIENT_SECRET_ENV_FALLBACKS = [
  XERO_CLIENT_SECRET_SECRET,
  'XERO_CLIENT_SECRET',
  'XERO_OAUTH_CLIENT_SECRET'
];

function resolveEnvSecret(candidateKeys: string[]): string | undefined {
  for (const key of candidateKeys) {
    const value = typeof process !== 'undefined' ? process.env?.[key] : undefined;
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

async function resolveAppSecret(
  secretProvider: ISecretProvider,
  secretName: string,
  envKeys: string[]
): Promise<string | undefined> {
  const secretValue = await secretProvider.getAppSecret(secretName);
  if (typeof secretValue === 'string' && secretValue.trim().length > 0) {
    return secretValue.trim();
  }
  return resolveEnvSecret(envKeys);
}

export async function getXeroClientId(secretProvider?: ISecretProvider): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return resolveAppSecret(provider, XERO_CLIENT_ID_SECRET, XERO_CLIENT_ID_ENV_FALLBACKS);
}

export async function getXeroClientSecret(secretProvider?: ISecretProvider): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return resolveAppSecret(provider, XERO_CLIENT_SECRET_SECRET, XERO_CLIENT_SECRET_ENV_FALLBACKS);
}

function readTrimmedSecret(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export async function getTenantOwnedXeroClientId(
  tenantId: string,
  secretProvider?: ISecretProvider
): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return readTrimmedSecret(await provider.getTenantSecret(tenantId, XERO_CLIENT_ID_SECRET));
}

export async function getTenantOwnedXeroClientSecret(
  tenantId: string,
  secretProvider?: ISecretProvider
): Promise<string | undefined> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  return readTrimmedSecret(await provider.getTenantSecret(tenantId, XERO_CLIENT_SECRET_SECRET));
}

export type XeroCredentialSource = 'tenant' | 'app';

export interface ResolvedXeroOAuthCredentials {
  clientId: string;
  clientSecret: string;
  source: XeroCredentialSource;
}

function computeBaseUrl(envValue?: string | null): string {
  const raw = (envValue || '').trim();
  if (!raw) {
    return 'http://localhost:3000';
  }

  try {
    const parsed = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return 'http://localhost:3000';
  }
}

export async function getXeroDeploymentBaseUrl(secretProvider?: ISecretProvider): Promise<string> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  const base =
    process.env.NEXT_PUBLIC_BASE_URL ||
    (await provider.getAppSecret('NEXT_PUBLIC_BASE_URL')) ||
    process.env.NEXTAUTH_URL ||
    (await provider.getAppSecret('NEXTAUTH_URL')) ||
    'http://localhost:3000';

  return computeBaseUrl(base);
}

export type XeroOAuthScopeSource = 'default' | 'override';

export interface XeroOAuthScopeConfig {
  scopes: string[];
  source: XeroOAuthScopeSource;
  /** Override tokens rejected by validation; only present when an override was ignored. */
  invalidOverrideScopes?: string[];
}

/**
 * Resolve the OAuth scopes for new Xero authorizations.
 *
 * The XERO_OAUTH_SCOPES environment variable is an explicit deployment
 * override (space-separated scope tokens). It is honoured only when every
 * token is a well-formed scope; a malformed override is ignored in favour of
 * the defaults, with the rejected tokens surfaced in the returned config so
 * diagnostics can show them without inspecting the environment.
 */
export function getXeroOAuthScopeConfig(): XeroOAuthScopeConfig {
  const configured = readTrimmedSecret(process.env.XERO_OAUTH_SCOPES);
  if (!configured) {
    return { scopes: [...DEFAULT_XERO_SCOPES], source: 'default' };
  }

  const requested = Array.from(
    new Set(
      configured
        .split(/\s+/)
        .map((scope) => scope.trim())
        .filter(Boolean)
    )
  );
  const invalidScopes = requested.filter((scope) => !XERO_SCOPE_TOKEN_PATTERN.test(scope));

  if (requested.length === 0 || invalidScopes.length > 0) {
    logger.warn('[XeroClientService] ignoring malformed XERO_OAUTH_SCOPES override; using default scopes', {
      invalidScopes
    });
    return {
      scopes: [...DEFAULT_XERO_SCOPES],
      source: 'default',
      invalidOverrideScopes: invalidScopes
    };
  }

  return { scopes: requested, source: 'override' };
}

export function getXeroOAuthScopes(): string[] {
  return getXeroOAuthScopeConfig().scopes;
}

export function getXeroOAuthScopesString(): string {
  return getXeroOAuthScopes().join(' ');
}

export async function getXeroRedirectUri(secretProvider?: ISecretProvider): Promise<string> {
  return `${await getXeroDeploymentBaseUrl(secretProvider)}/api/integrations/xero/callback`;
}

export interface XeroTrackingCategoryOption {
  name: string;
  option: string;
}

export interface XeroTaxComponentPayload {
  taxComponentId?: string;
  name?: string;
  rate?: number;
  amountCents?: number | null;
}

export interface XeroInvoiceLinePayload {
  lineId: string;
  /**
   * Xero-assigned LineItemID from a prior export of the same invoice, when known.
   * Omit on a fresh create — Xero will generate and return one, which we then
   * persist on the invoice mapping for future updates. On a retry / update we
   * MUST send the Xero LineItemID for every previously-posted line, otherwise
   * Xero's upsert-by-InvoiceNumber rejects the line with "Could not find line
   * item(s) with the following id(s)".
   */
  externalLineItemId?: string | null;
  amountCents: number;
  description?: string | null;
  quantity?: number | null;
  unitAmountCents?: number | null;
  itemCode?: string | null;
  accountCode?: string | null;
  taxType?: string | null;
  taxAmountCents?: number | null;
  taxComponents?: XeroTaxComponentPayload[] | null;
  tracking?: XeroTrackingCategoryOption[] | Record<string, string> | null;
  servicePeriodStart?: string | null;
  servicePeriodEnd?: string | null;
}

export interface XeroInvoicePayload {
  invoiceId: string;
  /**
   * Xero-assigned InvoiceID from a prior export of the same Alga invoice, when known.
   * Setting this turns the POST into an explicit update rather than an
   * upsert-by-InvoiceNumber, which is what makes retries idempotent.
   */
  externalInvoiceId?: string | null;
  contactId: string;
  currency?: string | null;
  /**
   * Plain Alga invoice_number (no PO suffix). Sent as Xero InvoiceNumber on create only;
   * never derived from `reference` or `invoiceId`. When absent Xero auto-numbers the invoice.
   */
  invoiceNumber?: string | null;
  reference?: string | null;
  invoiceDate?: string | null;
  dueDate?: string | null;
  lineAmountType?: 'Exclusive' | 'Inclusive' | 'NoTax';
  amountCents: number;
  lines: XeroInvoiceLinePayload[];
  metadata?: Record<string, unknown>;
}

export interface XeroInvoiceCreateSuccess {
  status: 'success';
  invoiceId: string;
  documentId: string;
  invoiceNumber?: string;
  raw?: Record<string, unknown>;
}

export interface XeroInvoiceCreateFailure {
  status: 'error';
  documentId?: string;
  message: string;
  validationErrors?: Array<{ message: string; field?: string }>;
  raw?: unknown;
}

export interface XeroAccount {
  accountId: string;
  code?: string;
  name: string;
  type?: string;
  status?: string;
}

export interface XeroItem {
  itemId: string;
  code?: string;
  name: string;
  status?: string;
  isTrackedAsInventory?: boolean;
}

export interface XeroTaxRate {
  taxRateId: string;
  name: string;
  taxType?: string;
  status?: string;
  effectiveRate?: number | null;
  components?: Array<{ name: string; rate: number }>;
}

export interface XeroTrackingOption {
  trackingOptionId: string;
  name: string;
  status?: string;
}

export interface XeroTrackingCategory {
  trackingCategoryId: string;
  name: string;
  status?: string;
  options: XeroTrackingOption[];
}

export interface XeroConnectionSummary {
  connectionId: string;
  xeroTenantId: string;
  tenantName?: string;
  status?: 'connected' | 'expired';
  /** Scope granted by Xero on the authorization that created this connection. */
  scope?: string;
  /**
   * Required scopes the granted scope does not satisfy. Empty/absent when the
   * grant is unknown (legacy stored connection without a scope) or complete.
   */
  missingScopes?: string[];
}

export interface XeroConnectionsStore {
  [connectionId: string]: XeroStoredConnection;
}

/** Tax component details from a Xero line item */
export interface XeroLineItemTaxComponent {
  name: string;
  rate: number;
  /** Tax amount in cents */
  amount: number;
}

/** Line item details from a fetched Xero invoice */
export interface XeroLineItemDetails {
  lineItemId?: string;
  description?: string;
  quantity: number;
  /** Unit amount in cents */
  unitAmount: number;
  /** Line amount in cents (before tax) */
  lineAmount: number;
  /** Tax amount in cents */
  taxAmount: number;
  taxType?: string;
  accountCode?: string;
  itemCode?: string;
  /** Detailed tax component breakdown (Xero provides this per line) */
  taxComponents?: XeroLineItemTaxComponent[];
}

/** Full invoice details from Xero including tax information */
export interface XeroInvoiceDetails {
  invoiceId: string;
  invoiceNumber?: string;
  reference?: string;
  status?: string;
  currencyCode?: string;
  /** Total amount in cents (including tax) */
  total: number;
  /** Total tax in cents */
  totalTax: number;
  /** Subtotal in cents (before tax) */
  subTotal: number;
  lineAmountTypes?: 'Exclusive' | 'Inclusive' | 'NoTax';
  lineItems: XeroLineItemDetails[];
  raw?: Record<string, unknown>;
}

/** One page of changed records returned by Xero's modified-since polling. */
export interface XeroChangedPage {
  records: Array<Record<string, any>>;
  /** True when the page was full (100 records) — request the next page. */
  hasMore: boolean;
}

export interface XeroStoredConnection {
  connectionId: string;
  xeroTenantId: string;
  tenantName?: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
  refreshTokenExpiresAt?: string;
  scope?: string;
}

interface XeroAppSecrets {
  clientId: string;
  clientSecret: string;
}

export class XeroClientService {
  private constructor(
    private readonly tenantId: string,
    private connection: XeroStoredConnection,
    private readonly connections: XeroConnectionsStore,
    private readonly appSecrets: XeroAppSecrets
  ) {}

  static async create(tenantId: string, connectionId?: string | null): Promise<XeroClientService> {
    const [connections, appSecrets] = await Promise.all([
      getTenantConnections(tenantId),
      getAppSecrets(tenantId)
    ]);

    if (!connections || Object.keys(connections).length === 0) {
      throw new AppError('XERO_NOT_CONFIGURED', `No Xero connections configured for tenant ${tenantId}`);
    }

    const selectedConnection = connectionId
      ? connections[connectionId] ??
        Object.values(connections).find((connection) => connection.xeroTenantId === connectionId)
      : connections[Object.keys(connections)[0]];

    if (!selectedConnection) {
      throw new AppError('XERO_CONNECTION_NOT_FOUND', `Xero connection ${connectionId ?? 'default'} not found`, {
        availableConnections: Object.keys(connections)
      });
    }

    const service = new XeroClientService(tenantId, selectedConnection, connections, appSecrets);
    await service.ensureAccessToken();
    logger.debug('[XeroClientService] initialized client', {
      tenantId,
      connectionId: selectedConnection.connectionId,
      xeroTenantId: selectedConnection.xeroTenantId
    });
    return service;
  }

  async createInvoices(
    payloads: XeroInvoicePayload[],
    options: { idempotencyKey?: string | null } = {}
  ): Promise<XeroInvoiceCreateSuccess[]> {
    if (payloads.length === 0) {
      return [];
    }

    // Invoice export is a write. A connection whose known grant is read-only
    // (e.g. legacy accounting.transactions.read) can poll but not export; fail
    // with actionable reauthorization instead of sending a request Xero will
    // reject. An unknown/absent stored scope is not guessed at.
    const missingInvoiceWrite = computeMissingXeroScopes(this.connection.scope, [
      'accounting.invoices'
    ]);
    if (missingInvoiceWrite.length > 0) {
      throw new AppError(
        'XERO_SCOPE_INSUFFICIENT',
        `This Xero connection does not have permission to write invoices (missing ${missingInvoiceWrite.join(', ')}). Reconnect Xero to grant invoice write access — refreshing the existing connection keeps its current permissions and will not add them.`,
        { missingScopes: missingInvoiceWrite, connectionId: this.connection.connectionId }
      );
    }

    const requestBody = {
      Invoices: payloads.map(mapInvoicePayload)
    };

    try {
      const response = await this.request<{ Invoices: Array<Record<string, any>> }>({
        method: 'POST',
        url: '/Invoices?unitdp=4',
        data: requestBody,
        // Optional second layer for retries of Xero-numbered creates. Correctness
        // never depends on it: the adapter's Reference lookup covers every retry.
        ...(options.idempotencyKey ? { headers: { 'Idempotency-Key': options.idempotencyKey } } : {})
      });

      const invoices = Array.isArray(response?.Invoices) ? response.Invoices : [];
      return invoices.map((invoice, index) => ({
        status: 'success',
        invoiceId: invoice.InvoiceID ?? invoice.InvoiceNumber ?? invoice.InvoiceID ?? payloads[index]?.invoiceId,
        documentId: payloads[index]?.invoiceId ?? invoice.InvoiceID ?? invoice.InvoiceNumber,
        invoiceNumber: invoice.InvoiceNumber ?? undefined,
        raw: invoice
      }));
    } catch (error) {
      throw this.normalizeError(error, payloads);
    }
  }

  async listAccounts(params: { status?: 'ACTIVE' | 'ARCHIVED' } = {}): Promise<XeroAccount[]> {
    const response = await this.request<{ Accounts: Array<Record<string, any>> }>({
      method: 'GET',
      url: '/Accounts'
    });

    const accounts = Array.isArray(response?.Accounts) ? response.Accounts : [];
    return accounts
      .map((account) => ({
        accountId: account.AccountID,
        code: account.Code ?? undefined,
        name: account.Name,
        type: account.Type ?? undefined,
        status: account.Status ?? undefined
      }))
      .filter((account) => {
        if (!params.status) return true;
        return account.status === params.status;
      });
  }

  async listItems(): Promise<XeroItem[]> {
    const response = await this.request<{ Items: Array<Record<string, any>> }>({
      method: 'GET',
      url: '/Items'
    });

    const items = Array.isArray(response?.Items) ? response.Items : [];
    return items.map((item) => ({
      itemId: item.ItemID,
      code: item.Code ?? undefined,
      name: item.Name,
      status: item.Status ?? undefined,
      isTrackedAsInventory: Boolean(item.IsTrackedAsInventory)
    }));
  }

  async listTaxRates(): Promise<XeroTaxRate[]> {
    const response = await this.request<{ TaxRates: Array<Record<string, any>> }>({
      method: 'GET',
      url: '/TaxRates'
    });

    const rates = Array.isArray(response?.TaxRates) ? response.TaxRates : [];
    return rates.map((rate) => ({
      taxRateId: rate.TaxRateID,
      name: rate.Name,
      taxType: rate.TaxType ?? undefined,
      status: rate.Status ?? undefined,
      effectiveRate: typeof rate.EffectiveRate === 'number' ? rate.EffectiveRate : null,
      components: Array.isArray(rate.TaxComponents)
        ? rate.TaxComponents.map((component: Record<string, any>) => ({
            name: component.Name,
            rate: typeof component.Rate === 'number' ? component.Rate : 0
          }))
        : []
    }));
  }

  async listTrackingCategories(): Promise<XeroTrackingCategory[]> {
    const response = await this.request<{ TrackingCategories: Array<Record<string, any>> }>({
      method: 'GET',
      url: '/TrackingCategories'
    });

    const categories = Array.isArray(response?.TrackingCategories) ? response.TrackingCategories : [];
    return categories.map((category) => ({
      trackingCategoryId: category.TrackingCategoryID,
      name: category.Name,
      status: category.Status ?? undefined,
      options: Array.isArray(category.Options)
        ? category.Options.map((option: Record<string, any>) => ({
            trackingOptionId: option.TrackingOptionID,
            name: option.Name,
            status: option.Status ?? undefined
          }))
        : []
    }));
  }

  /**
   * Changed-invoice polling. Xero caps each page at 100 records; callers page
   * until `hasMore` is false. `modifiedAfter` is an ISO 8601 timestamp matched
   * against each record's UpdatedDateUTC.
   */
  async listChangedInvoices(modifiedAfter: string, page: number): Promise<XeroChangedPage> {
    return this.listChangedPage('/Invoices', modifiedAfter, page, { modifiedAfter });
  }

  /** Changed-payment polling (payments applied to invoices or credit notes). */
  async listChangedPayments(modifiedAfter: string, page: number): Promise<XeroChangedPage> {
    return this.listChangedPage('/Payments', modifiedAfter, page);
  }

  /** Changed-credit-note polling, including each note's current allocations. */
  async listChangedCreditNotes(modifiedAfter: string, page: number): Promise<XeroChangedPage> {
    return this.listChangedPage('/CreditNotes', modifiedAfter, page);
  }

  private async listChangedPage(
    path: string,
    modifiedAfter: string,
    page: number,
    extraParams: Record<string, unknown> = {}
  ): Promise<XeroChangedPage> {
    let response: Record<string, any>;
    try {
      response = await this.request<Record<string, any>>({
        method: 'GET',
        url: path,
        params: { page, ...extraParams },
        headers: { 'If-Modified-Since': modifiedAfter }
      });
    } catch (error) {
      // Xero answers 304 when nothing changed since If-Modified-Since.
      // https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering
      if (axios.isAxiosError(error) && error.response?.status === 304) {
        return { records: [], hasMore: false };
      }
      // Normalize so polling callers classify 401s and expired credentials as
      // terminal auth failures instead of a generic request error.
      const normalized = this.normalizeError(error);
      // A persistent 401 on the Payments feed (the client already retried after
      // a token refresh) is the signature of a connection authorized without
      // the payment read scope. Surface the missing grant as actionable
      // reauthorization rather than a generic authentication failure. A token
      // refresh keeps the original grant, so only a fresh authorization adds
      // the scope.
      if (normalized.code === 'XERO_UNAUTHORIZED' && path === '/Payments') {
        const missingScopes = computeMissingXeroScopes(this.connection.scope, [
          XERO_PAYMENT_READ_SCOPE
        ]);
        if (missingScopes.length > 0) {
          throw new AppError(
            'XERO_SCOPE_INSUFFICIENT',
            `This Xero connection was not authorized for payments polling (missing ${missingScopes.join(', ')}). Reconnect Xero to grant the updated permissions — refreshing the existing connection keeps its current permissions and will not add them.`,
            { missingScopes, connectionId: this.connection.connectionId }
          );
        }
      }
      throw normalized;
    }

    const collectionKey = path.replace(/^\//, '');
    const records = Array.isArray(response?.[collectionKey]) ? response[collectionKey] : [];
    return { records, hasMore: records.length >= 100 };
  }

  /**
   * Fetch a single invoice by its Xero Invoice ID.
   * Returns the full invoice including line items with tax details.
   */
  async getInvoice(invoiceId: string): Promise<XeroInvoiceDetails | null> {    try {
      const response = await this.request<{ Invoices: Array<Record<string, any>> }>({
        method: 'GET',
        url: `/Invoices/${invoiceId}`
      });

      const invoice = Array.isArray(response?.Invoices) ? response.Invoices[0] : undefined;
      if (!invoice) {
        return null;
      }

      return this.mapInvoiceDetails(invoice);
    } catch (error) {
      const normalized = this.normalizeError(error);
      if (normalized.code === 'XERO_API_ERROR') {
        logger.warn('[XeroClientService] failed to fetch invoice', {
          tenantId: this.tenantId,
          connectionId: this.connection.connectionId,
          invoiceId,
          error: normalized.message
        });
        return null;
      }
      throw normalized;
    }
  }

  /**
   * Find sales invoices (ACCREC) that an earlier export of these provisional
   * invoice numbers created: Reference is the number itself, or the number
   * followed by the PO suffix (see `referenceCarriesNumber`). Matching is
   * anchored, so `INV-1` never finds `INV-10`, and it does not depend on the
   * PO being what it was when the invoice was first sent.
   *
   * Used to recover a Xero-numbered create whose response or mapping was lost:
   * without an InvoiceNumber there is nothing else for Xero to match a retry on.
   * Clauses are OR'd and split into chunks so the `where` query string stays
   * within URL length limits.
   */
  async findInvoicesByProvisionalNumber(numbers: string[]): Promise<XeroInvoiceDetails[]> {
    const unique = [...new Set(numbers.filter((number) => typeof number === 'string' && number.length > 0))];
    const found = new Map<string, XeroInvoiceDetails>();
    for (const where of buildProvisionalNumberWhereClauses(unique)) {
      try {
        // Paged because Xero omits line items from an unpaged list, and the
        // caller needs the line ids. A short page is the last one.
        for (let page = 1; ; page += 1) {
          const response = await this.request<{ Invoices?: Array<Record<string, any>> }>({
            method: 'GET',
            url: '/Invoices',
            params: { where, page }
          });
          const invoices = Array.isArray(response?.Invoices) ? response.Invoices : [];
          for (const invoice of invoices) {
            // The server filter is a prefix; keep only what the anchored rule accepts.
            if (invoice?.InvoiceID && unique.some((number) => referenceCarriesNumber(invoice.Reference, number))) {
              found.set(invoice.InvoiceID, this.mapInvoiceDetails(invoice));
            }
          }
          if (invoices.length < 100) break;
        }
      } catch (error) {
        throw this.normalizeError(error);
      }
    }
    return [...found.values()];
  }

  private mapInvoiceDetails(invoice: Record<string, any>): XeroInvoiceDetails {
    const lineItems = Array.isArray(invoice.LineItems) ? invoice.LineItems : [];
    const currency = typeof invoice.CurrencyCode === 'string' && invoice.CurrencyCode ? invoice.CurrencyCode : 'USD';

    return {
      invoiceId: invoice.InvoiceID,
      invoiceNumber: invoice.InvoiceNumber ?? undefined,
      reference: invoice.Reference ?? undefined,
      status: invoice.Status ?? undefined,
      currencyCode: invoice.CurrencyCode ?? undefined,
      total: typeof invoice.Total === 'number' ? toMinorUnits(invoice.Total, 'en-US', currency) : 0,
      totalTax: typeof invoice.TotalTax === 'number' ? toMinorUnits(invoice.TotalTax, 'en-US', currency) : 0,
      subTotal: typeof invoice.SubTotal === 'number' ? toMinorUnits(invoice.SubTotal, 'en-US', currency) : 0,
      lineAmountTypes: invoice.LineAmountTypes ?? 'Exclusive',
      lineItems: lineItems.map((line: Record<string, any>) => this.mapLineItemDetails(line, currency)),
      raw: invoice
    };
  }

  private mapLineItemDetails(line: Record<string, any>, currency: string): XeroLineItemDetails {
    const taxComponents = Array.isArray(line.TaxComponents)
      ? line.TaxComponents.map((component: Record<string, any>) => ({
          name: component.Name ?? '',
          rate: typeof component.Rate === 'number' ? component.Rate : 0,
          amount: typeof component.TaxAmount === 'number' ? toMinorUnits(component.TaxAmount, 'en-US', currency) : 0
        }))
      : undefined;

    return {
      lineItemId: line.LineItemID ?? undefined,
      description: line.Description ?? undefined,
      quantity: typeof line.Quantity === 'number' ? line.Quantity : 1,
      unitAmount: typeof line.UnitAmount === 'number' ? toMinorUnits(line.UnitAmount, 'en-US', currency) : 0,
      lineAmount: typeof line.LineAmount === 'number' ? toMinorUnits(line.LineAmount, 'en-US', currency) : 0,
      taxAmount: typeof line.TaxAmount === 'number' ? toMinorUnits(line.TaxAmount, 'en-US', currency) : 0,
      taxType: line.TaxType ?? undefined,
      accountCode: line.AccountCode ?? undefined,
      itemCode: line.ItemCode ?? undefined,
      taxComponents
    };
  }

  async findContactByName(name: string): Promise<ExternalCompanyRecord | null> {
    const safeName = name.replace(/"/g, '\\"');
    try {
      const response = await this.request<{ Contacts: Array<Record<string, any>> }>({
        method: 'GET',
        url: '/Contacts',
        params: {
          where: `Name=="${safeName}"`
        }
      });
      const contact = Array.isArray(response?.Contacts) ? response.Contacts[0] : undefined;
      return contact ? this.mapContactRecord(contact) : null;
    } catch (error) {
      const normalized = this.normalizeError(error);
      if (normalized.code === 'XERO_API_ERROR') {
        return null;
      }
      throw normalized;
    }
  }

  async createOrUpdateContact(payload: NormalizedCompanyPayload): Promise<ExternalCompanyRecord> {
    const contactPayload = this.buildContactPayload(payload);

    try {
      const response = await this.request<{ Contacts: Array<Record<string, any>> }>({
        method: 'POST',
        url: '/Contacts',
        data: {
          Contacts: [contactPayload]
        }
      });

      const contact = Array.isArray(response?.Contacts) ? response.Contacts[0] : undefined;
      if (!contact) {
        throw new AppError('XERO_CONTACT_CREATION_FAILED', 'Xero returned no contact data');
      }
      return this.mapContactRecord(contact);
    } catch (error) {
      const normalized = this.normalizeError(error);
      const existing = await this.safeFindContactByName(payload.name);
      if (existing) {
        return existing;
      }
      throw normalized;
    }
  }

  private buildContactPayload(payload: NormalizedCompanyPayload): Record<string, any> {
    const contact: Record<string, any> = {
      Name: payload.name
    };

    if (payload.primaryEmail) {
      contact.EmailAddress = payload.primaryEmail;
    }

    const primaryPhone =
      payload.primaryPhone ??
      payload.contacts?.find((contactItem) => contactItem.phone)?.phone ??
      null;
    if (primaryPhone) {
      contact.Phones = [
        {
          PhoneType: 'DEFAULT',
          PhoneNumber: primaryPhone
        }
      ];
    }

    if (payload.billingAddress) {
      contact.Addresses = [
        {
          AddressType: 'STREET',
          AddressLine1: payload.billingAddress.line1 ?? undefined,
          AddressLine2: payload.billingAddress.line2 ?? undefined,
          City: payload.billingAddress.city ?? undefined,
          Region: payload.billingAddress.region ?? undefined,
          PostalCode: payload.billingAddress.postalCode ?? undefined,
          Country: payload.billingAddress.country ?? undefined
        }
      ];
    }

    if (payload.taxNumber) {
      contact.TaxNumber = payload.taxNumber;
    }

    if (payload.notes) {
      contact.Notes = payload.notes;
    }

    return contact;
  }

  private mapContactRecord(contact: Record<string, any>): ExternalCompanyRecord {
    return {
      externalId: contact.ContactID ?? contact.ContactNumber ?? '',
      displayName: contact.Name ?? '',
      syncToken: contact.ContactNumber ?? undefined,
      raw: contact
    };
  }

  private async safeFindContactByName(name: string): Promise<ExternalCompanyRecord | null> {
    try {
      return await this.findContactByName(name);
    } catch (error) {
      logger.warn('[XeroClientService] failed to lookup contact after create', {
        tenantId: this.tenantId,
        connectionId: this.connection.connectionId,
        error: toSafeProviderError('xero', error, { operation: 'findContactByName' })
      });
      return null;
    }
  }

  // --- AlgaPay adjustment records ---
  // Raw provider records. Reads return null only when Xero says the record does
  // not exist; every other failure throws so callers never read it as absence.

  get grantedScope(): string | undefined {
    return this.connection.scope;
  }

  async getInvoiceRecord(invoiceId: string): Promise<Record<string, any> | null> {
    return this.getRecord('/Invoices', 'Invoices', invoiceId);
  }

  async getCreditNote(creditNoteId: string): Promise<Record<string, any> | null> {
    return this.getRecord('/CreditNotes', 'CreditNotes', creditNoteId);
  }

  async getPayment(paymentId: string): Promise<Record<string, any> | null> {
    return this.getRecord('/Payments', 'Payments', paymentId);
  }

  async getAccountRecord(accountId: string): Promise<Record<string, any> | null> {
    return this.getRecord('/Accounts', 'Accounts', accountId);
  }

  async getBaseCurrency(): Promise<string | undefined> {
    const response = await this.adjustmentRequest({ method: 'GET', url: '/Organisation' });
    const currency = response?.Organisations?.[0]?.BaseCurrency;
    return typeof currency === 'string' ? currency : undefined;
  }

  async findCreditNotesByNumber(creditNoteNumber: string): Promise<Array<Record<string, any>>> {
    return this.findRecords('/CreditNotes', 'CreditNotes', 'CreditNoteNumber', creditNoteNumber);
  }

  async findPaymentsByReference(reference: string): Promise<Array<Record<string, any>>> {
    return this.findRecords('/Payments', 'Payments', 'Reference', reference);
  }

  /** Create only (PUT): Xero refuses a duplicate receivable credit note number. */
  async createCreditNote(creditNote: Record<string, unknown>, idempotencyKey: string): Promise<void> {
    await this.adjustmentWrite('accounting.invoices', {
      method: 'PUT', url: '/CreditNotes?unitdp=4', data: { CreditNotes: [creditNote] }
    }, idempotencyKey);
  }

  /** Records money movement in the books only; it does not move any money. */
  async createPayment(payment: Record<string, unknown>, idempotencyKey: string): Promise<void> {
    await this.adjustmentWrite('accounting.payments', {
      method: 'PUT', url: '/Payments', data: { Payments: [payment] }
    }, idempotencyKey);
  }

  async createCreditNoteAllocation(
    creditNoteId: string,
    allocation: { invoiceId: string; amount: number; date: string },
    idempotencyKey: string
  ): Promise<void> {
    await this.adjustmentWrite('accounting.invoices', {
      method: 'PUT',
      url: `/CreditNotes/${encodeURIComponent(creditNoteId)}/Allocations`,
      data: {
        Allocations: [{ Invoice: { InvoiceID: allocation.invoiceId }, Amount: allocation.amount, Date: allocation.date }]
      }
    }, idempotencyKey);
  }

  async deleteCreditNoteAllocation(creditNoteId: string, allocationId: string): Promise<void> {
    await this.adjustmentWrite('accounting.invoices', {
      method: 'DELETE',
      url: `/CreditNotes/${encodeURIComponent(creditNoteId)}/Allocations/${encodeURIComponent(allocationId)}`
    });
  }

  private async adjustmentRequest(config: AxiosRequestConfig): Promise<Record<string, any>> {
    try {
      return await this.request<Record<string, any>>({ timeout: ADJUSTMENT_WRITE_TIMEOUT_MS, ...config });
    } catch (error) {
      throw this.normalizeError(error);
    }
  }

  private async adjustmentWrite(scope: string, config: AxiosRequestConfig, idempotencyKey?: string): Promise<void> {
    if (!hasXeroScopeGrant(this.connection.scope, scope)) {
      throw new AppError('XERO_SCOPE_INSUFFICIENT', `This Xero connection has not been granted ${scope}`, {
        missingScopes: [scope], connectionId: this.connection.connectionId
      });
    }
    await this.adjustmentRequest({
      ...config,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}
    });
  }

  private async getRecord(path: string, key: string, id: string): Promise<Record<string, any> | null> {
    try {
      const response = await this.adjustmentRequest({ method: 'GET', url: `${path}/${encodeURIComponent(id)}` });
      return response?.[key]?.[0] ?? null;
    } catch (error) {
      if (error instanceof AppError && (error.details as { status?: number } | undefined)?.status === 404) return null;
      throw error;
    }
  }

  private async findRecords(path: string, key: string, field: string, value: string) {
    const response = await this.adjustmentRequest({
      method: 'GET', url: path, params: { where: `${field}=="${value.replace(/["\\]/g, '\\$&')}"` }
    });
    const records = response?.[key];
    if (!Array.isArray(records)) {
      throw new AppError('XERO_API_ERROR', `Xero returned no ${key} collection`);
    }
    return records as Array<Record<string, any>>;
  }

  private async request<T>(config: AxiosRequestConfig, retry = true): Promise<T> {
    await this.ensureAccessToken();
    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.connection.accessToken}`,
      'Xero-tenant-id': this.connection.xeroTenantId,
      ...config.headers
    };

    try {
      const response = await axios.request<T>({
        baseURL: getXeroApiBaseUrl(),
        ...config,
        headers
      });
      return response.data;
    } catch (error) {
      if (retry && axios.isAxiosError(error) && error.response?.status === 401) {
        logger.warn('[XeroClientService] 401 received, attempting token refresh', {
          tenantId: this.tenantId,
          connectionId: this.connection.connectionId
        });
        await this.refreshAccessToken(true);
        return this.request<T>(config, false);
      }
      throw error;
    }
  }

  private async ensureAccessToken(forceRefresh = false): Promise<void> {
    if (forceRefresh || this.isAccessTokenExpired()) {
      if (this.isRefreshTokenExpired()) {
        throw new AppError('XERO_REFRESH_EXPIRED', 'Xero refresh token expired; re-authentication required', {
          tenantId: this.tenantId,
          connectionId: this.connection.connectionId
        });
      }
      await this.refreshAccessToken();
    }
  }

  private isAccessTokenExpired(): boolean {
    const expiresAt = new Date(this.connection.accessTokenExpiresAt).getTime();
    return Date.now() >= expiresAt - ACCESS_TOKEN_BUFFER_SECONDS * 1000;
    }

  private isRefreshTokenExpired(): boolean {
    if (!this.connection.refreshTokenExpiresAt) {
      return false;
    }
    return Date.now() >= new Date(this.connection.refreshTokenExpiresAt).getTime();
  }

  private async refreshAccessToken(force = false): Promise<void> {
    if (!force && !this.isAccessTokenExpired()) {
      return;
    }

    logger.info('[XeroClientService] refreshing access token', {
      tenantId: this.tenantId,
      connectionId: this.connection.connectionId
    });

    try {
      const params = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.connection.refreshToken,
        client_id: this.appSecrets.clientId,
        client_secret: this.appSecrets.clientSecret
      });

      const response = await axios.post(getXeroTokenUrl(), params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      const data = response.data ?? {};
      const now = Date.now();
      const accessTokenExpiresIn = typeof data.expires_in === 'number' ? data.expires_in : 1800;
      const refreshTokenExpiresIn = typeof data.refresh_token_expires_in === 'number' ? data.refresh_token_expires_in : 60 * 60 * 24 * 60;

      this.connection = {
        ...this.connection,
        accessToken: data.access_token,
        refreshToken: data.refresh_token ?? this.connection.refreshToken,
        accessTokenExpiresAt: new Date(now + accessTokenExpiresIn * 1000).toISOString(),
        refreshTokenExpiresAt: new Date(now + refreshTokenExpiresIn * 1000).toISOString(),
        scope: data.scope ?? this.connection.scope
      };

      this.connections[this.connection.connectionId] = this.connection;
      // Persist through the gated upsert (not a raw store): a refresh from a
      // client instantiated before a disconnect started must not write the
      // live credential secret back while the disconnect is in flight. Only
      // the refreshed connection is passed so a concurrently updated sibling
      // connection is not clobbered with this client's stale copy. QBO's
      // refresh path does the same via upsertStoredQboCredentials.
      await upsertStoredXeroConnections(this.tenantId, {
        [this.connection.connectionId]: this.connection
      });
    } catch (error) {
      // Terminal token failures (revoked/expired refresh token, rejected
      // client) require re-authentication and must be classified as such at
      // the client boundary — the sync cycle turns them into a
      // connection-expired exception. Transient failures (network, 5xx) stay
      // retryable.
      if (isTerminalXeroTokenFailure(error)) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        const oauthError = getXeroOAuthError(error);
        throw new AppError(
          'XERO_REFRESH_FAILED',
          'Xero refresh token was rejected; re-authentication is required',
          { status, oauthError }
        );
      }
      const normalized = this.normalizeError(error);
      if (normalized.code === 'XERO_API_ERROR') {
        normalized.message = 'Failed to refresh Xero access token';
      }
      throw normalized;
    }
  }

  private normalizeError(error: unknown, payloads?: XeroInvoicePayload[]): AppError {
    if (error instanceof AppError) {
      return error;
    }

    if (axios.isAxiosError(error)) {
      const axiosError = error as AxiosError;
      const status = axiosError.response?.status;
      const rawData = axiosError.response?.data;
      const data =
        rawData && typeof rawData === 'object' && !Array.isArray(rawData)
          ? (rawData as Record<string, any>)
          : undefined;
      const correlationId = readResponseHeader(axiosError.response?.headers, 'xero-correlation-id');

      if (status === 400 && data && isXeroValidationPayload(data)) {
        const providerErrorType = firstNonEmptyString(data.Type);
        const providerErrorCode =
          typeof data.ErrorNumber === 'number' ||
          (typeof data.ErrorNumber === 'string' && data.ErrorNumber.trim().length > 0)
            ? sanitizeLogString(String(data.ErrorNumber).trim())
            : providerErrorType
              ? sanitizeLogString(providerErrorType)
              : undefined;
        const rawTopLevelMessage = firstNonEmptyString(data.Message, data.Detail, data.Title);
        const topLevelProviderMessage = rawTopLevelMessage
          ? capXeroErrorSummary(sanitizeProviderMessage(rawTopLevelMessage))
          : undefined;

        const submittedInvoiceNumbers = new Set(
          (payloads ?? [])
            .map((payload) => firstNonEmptyString(payload?.invoiceNumber))
            .filter((value): value is string => Boolean(value))
        );
        const rawElements = Array.isArray(data.Elements) ? data.Elements : [];
        const elements = rawElements.map((element: unknown, index: number) => {
          const entry =
            element && typeof element === 'object' && !Array.isArray(element)
              ? (element as Record<string, any>)
              : {};
          const providerInvoiceNumber = firstNonEmptyString(
            entry?.Invoice?.InvoiceNumber,
            entry?.InvoiceNumber
          );
          // When payloads carry submitted invoice numbers, only trust a provider-echoed
          // InvoiceNumber that matches a submitted invoice; otherwise fall back to our own
          // payload invoiceId so untrusted/unexpected provider identifiers never leak.
          const trustedInvoiceNumber =
            providerInvoiceNumber &&
            (submittedInvoiceNumbers.size === 0 || submittedInvoiceNumbers.has(providerInvoiceNumber))
              ? providerInvoiceNumber
              : undefined;
          const resolvedDocumentId = firstNonEmptyString(
            trustedInvoiceNumber,
            payloads?.[index]?.invoiceId,
            entry?.Invoice?.InvoiceID,
            entry?.InvoiceID
          );
          const documentId = resolvedDocumentId ? sanitizeLogString(resolvedDocumentId) : undefined;
          const validationErrors = Array.isArray(entry?.ValidationErrors)
            ? entry.ValidationErrors.map((validation: unknown) => {
                const item =
                  validation && typeof validation === 'object' && !Array.isArray(validation)
                    ? (validation as Record<string, any>)
                    : {};
                const rawMessage = firstNonEmptyString(item.Message) ?? 'Validation error';
                const sanitizedMessage = sanitizeProviderMessage(rawMessage);
                const rawField = rawMessage.includes(':') ? rawMessage.split(':')[0]?.trim() : undefined;
                return {
                  message: sanitizedMessage,
                  field: rawField ? sanitizeProviderMessage(rawField) : undefined
                };
              })
            : [];

          const uniqueElementMessages = Array.from(
            new Set(validationErrors.map((item) => item.message).filter(Boolean))
          );

          // Allowlisted fields only — never attach the raw provider element:
          // it carries the full invoice (customer, line items, amounts).
          return {
            documentId,
            validationErrors,
            message: capXeroErrorSummary(
              uniqueElementMessages.length > 0
                ? uniqueElementMessages.join('; ')
                : (topLevelProviderMessage ?? 'Validation error')
            )
          };
        });

        const uniqueValidationMessages = Array.from(
          new Set(
            elements.flatMap((element) =>
              element.validationErrors.map((item) => item.message).filter(Boolean)
            )
          )
        );
        const providerMessage =
          uniqueValidationMessages.length > 0
            ? capXeroErrorSummary(uniqueValidationMessages.join('; '))
            : topLevelProviderMessage;

        const baseMessage = 'Xero rejected one or more invoices';
        const errorMessage = providerMessage
          ? capXeroErrorSummary(`${baseMessage}: ${providerMessage}`)
          : baseMessage;
        const errorCount = elements.reduce(
          (total, element) => total + element.validationErrors.length,
          0
        );

        logger.warn('[XeroClientService] Xero rejected request', {
          status,
          correlationId,
          providerErrorCode,
          providerMessage,
          errorCount
        });

        return new AppError('XERO_VALIDATION_ERROR', errorMessage, {
          status,
          correlationId,
          providerErrorCode,
          ...(providerErrorType ? { providerErrorType: sanitizeLogString(providerErrorType) } : {}),
          providerMessage,
          errors: elements
        });
      }

      if (status === 401) {
        const safe = toSafeProviderError('xero', error, { correlationId });
        logger.warn('[XeroClientService] Xero rejected request', {
          status,
          correlationId: safe.correlationId,
          providerErrorCode: safe.providerErrorCode,
          providerMessage: safe.message,
          errorCount: 0
        });
        return new AppError('XERO_UNAUTHORIZED', 'Xero authentication failed', {
          status,
          correlationId: safe.correlationId,
          providerErrorCode: safe.providerErrorCode,
          providerMessage: safe.message
        });
      }

      // Reduce the provider response to allowlisted fields; the body itself
      // can contain tokens, contact data, and invoice contents.
      const safe = toSafeProviderError('xero', error, { correlationId });
      const apiProviderMessage =
        safe.message && safe.message !== 'Unknown provider error' ? safe.message : undefined;
      logger.warn('[XeroClientService] Xero rejected request', {
        status,
        correlationId: safe.correlationId,
        providerErrorCode: safe.providerErrorCode,
        providerMessage: safe.message,
        errorCount: 0
      });
      return new AppError(
        'XERO_API_ERROR',
        apiProviderMessage
          ? capXeroErrorSummary(`Unexpected Xero API error: ${apiProviderMessage}`)
          : 'Unexpected Xero API error',
        {
          status,
          correlationId: safe.correlationId,
          providerErrorCode: safe.providerErrorCode,
          providerMessage: safe.message
        }
      );
    }

    return new AppError('XERO_UNKNOWN_ERROR', 'Unknown Xero client error', {
      originalError: toSafeProviderError('xero', error)
    });
  }
}

const MAX_XERO_ERROR_SUMMARY_LENGTH = 500;

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function readResponseHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function capXeroErrorSummary(value: string, maxLength = MAX_XERO_ERROR_SUMMARY_LENGTH): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

function isXeroValidationPayload(data: Record<string, any>): boolean {
  if (Array.isArray(data.Elements)) {
    return true;
  }
  // OAuth token-endpoint 400 responses ({ error: 'invalid_grant', error_description: ... })
  // must stay on the API/OAuth error path so providerErrorCode and refresh classification remain intact.
  if (
    typeof data.error === 'string' &&
    data.ErrorNumber === undefined &&
    typeof data.Type !== 'string' &&
    typeof data.Message !== 'string'
  ) {
    return false;
  }
  return (
    data.ErrorNumber !== undefined ||
    typeof data.Type === 'string' ||
    typeof data.Message === 'string' ||
    typeof data.Detail === 'string' ||
    typeof data.Title === 'string'
  );
}

const TERMINAL_XERO_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client'
]);

function getXeroOAuthError(error: unknown): string | undefined {
  if (!axios.isAxiosError(error)) {
    return undefined;
  }
  const data = error.response?.data as Record<string, unknown> | undefined;
  return typeof data?.error === 'string' ? data.error : undefined;
}

/**
 * Whether a failed refresh can never succeed without re-authentication.
 * Revoked/expired refresh tokens and rejected clients surface as OAuth errors
 * or a 400/401 from the token endpoint; everything else (network, 5xx) stays
 * retryable.
 */
function isTerminalXeroTokenFailure(error: unknown): boolean {
  if (error instanceof AppError) {
    return ['XERO_REFRESH_EXPIRED', 'XERO_UNAUTHORIZED', 'XERO_REFRESH_FAILED'].includes(error.code);
  }
  if (!axios.isAxiosError(error)) {
    return false;
  }
  const oauthError = getXeroOAuthError(error);
  if (oauthError && TERMINAL_XERO_OAUTH_ERRORS.has(oauthError)) {
    return true;
  }
  const status = error.response?.status;
  return status === 400 || status === 401;
}

export async function getXeroConnectionSummaries(tenantId: string): Promise<XeroConnectionSummary[]> {
  const connections = await getTenantConnections(tenantId);
  const summaries: XeroConnectionSummary[] = [];

  for (const connection of Object.values(connections)) {
    const expiresAt = new Date(connection.accessTokenExpiresAt).getTime();
    const missingScopes = computeMissingXeroScopes(connection.scope);
    summaries.push({
      connectionId: connection.connectionId,
      xeroTenantId: connection.xeroTenantId,
      tenantName: connection.tenantName,
      status: Date.now() < expiresAt ? 'connected' : 'expired',
      scope: connection.scope,
      ...(missingScopes.length > 0 ? { missingScopes } : {})
    });
  }

  return summaries;
}

/**
 * Read `tenant_settings.accountingSync.defaultRealm` for the tenant, or null
 * when unset/unreadable. Kept in one place so the status, catalog, export and
 * sync selectors all read the same persisted value.
 */
async function readPersistedXeroDefaultRealm(tenantId: string): Promise<string | null> {
  try {
    const { knex } = await createTenantKnex(tenantId);
    const row = await tenantDb(knex, tenantId).table('tenant_settings')
      .select('settings')
      .first();
    const candidate = row?.settings?.accountingSync?.defaultRealm;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  } catch (error) {
    logger.warn('[XeroClientService] failed to read persisted Xero default', {
      tenantId,
      errorName: error instanceof Error ? error.name : 'unknown'
    });
    return null;
  }
  return null;
}

/**
 * Resolve the persisted selection to a connection id for the live Xero
 * default. Ambiguity (an organisation owned by more than one connection)
 * yields null so callers fail closed instead of routing to a different
 * connection; an absent default falls back to the first stored connection.
 */
export async function resolveDefaultXeroConnectionId(tenantId: string): Promise<string | null> {
  const selection = await getXeroDefaultSelection(tenantId);
  return selection.status === 'resolved' ? selection.connectionId : null;
}

/**
 * Usable selection for settings, catalogs and exports. An absent or unmatched
 * default (including another provider's realm) uses the first stored Xero
 * connection, matching provider-scoped sync routing. Ambiguity stays an error
 * outcome and never selects another organisation.
 */
export type XeroDefaultSelectionStatus = XeroDefaultSelection | { status: 'no_connections' };

export async function getXeroDefaultSelection(tenantId: string): Promise<XeroDefaultSelectionStatus> {
  const connections = await getTenantConnections(tenantId);
  const [firstConnectionId] = Object.keys(connections);
  if (!firstConnectionId) {
    return { status: 'no_connections' };
  }
  const persisted = await readPersistedXeroDefaultRealm(tenantId);
  const selection = resolveXeroDefaultSelection(connections, persisted);
  return selection.status === 'absent' || selection.status === 'unknown'
    ? { status: 'resolved', connectionId: firstConnectionId }
    : selection;
}

export async function getDefaultXeroTenantId(tenantId: string): Promise<string | null> {
  const connections = await getTenantConnections(tenantId);
  const defaultConnection = Object.values(connections)[0];
  return defaultConnection?.xeroTenantId ?? null;
}

async function getTenantConnections(tenantId: string, options?: { strict?: boolean }): Promise<XeroConnectionsStore> {
  const secretProvider = await getSecretProviderInstance();
  const secret = await secretProvider.getTenantSecret(tenantId, XERO_CREDENTIALS_SECRET, options);
  if (secret === undefined || (!options?.strict && !secret)) {
    return {};
  }

  try {
    const parsed = typeof secret === 'string' ? JSON.parse(secret) : secret;
    if (parsed && typeof parsed === 'object' && (!options?.strict || !Array.isArray(parsed))) {
      return parsed as XeroConnectionsStore;
    }
    if (options?.strict) throw new Error('Invalid Xero connection store');
  } catch (error) {
    if (options?.strict) throw new Error('Invalid Xero connection store');
    // Parse errors can quote the stored secret payload; log only the error type.
    logger.error('[XeroClientService] failed to parse stored credentials', {
      tenantId,
      errorName: error instanceof Error ? error.name : 'unknown'
    });
  }
  return {};
}

async function storeTenantConnections(tenantId: string, connections: XeroConnectionsStore): Promise<void> {
  const secretProvider = await getSecretProviderInstance();
  await secretProvider.setTenantSecret(tenantId, XERO_CREDENTIALS_SECRET, JSON.stringify(connections));
}

export async function getStoredXeroConnections(tenantId: string, options?: { strict?: boolean }): Promise<XeroConnectionsStore> {
  return getTenantConnections(tenantId, options);
}

export async function upsertStoredXeroConnections(
  tenantId: string,
  updates: XeroConnectionsStore,
  options: { prioritize?: string[]; authorizationFlowStartedAt?: string } = {}
): Promise<XeroConnectionsStore> {
  const { knex } = await createTenantKnex(tenantId);

  // The gate check and secret write hold the shared credential-write lock (see
  // providerDisconnect/lock.ts), which disconnect initiation also holds while
  // persisting its record and invalidating outstanding flows. Active records
  // block every write; a finalized record is retired only for an OAuth flow
  // provably started after finalization. Record-read failures fail closed.
  const storedConnections = await withProviderCredentialLock<XeroConnectionsStore>(knex, tenantId, PROVIDER_XERO, async (trx) => {
    const disposition = await getProviderCredentialWriteDisposition(
      trx,
      tenantId,
      PROVIDER_XERO,
      options.authorizationFlowStartedAt,
    ).catch(() => 'disconnect_in_progress' as const);
    if (disposition === 'disconnect_in_progress') {
      throw new AppError(
        'XERO_DISCONNECT_IN_PROGRESS',
        'Xero is being disconnected. Finish or finalize the disconnect before connecting again.'
      );
    }
    if (disposition === 'stale_authorization') {
      throw new AppError(
        'XERO_STALE_AUTHORIZATION',
        'This Xero authorization started before the last disconnect completed. Start the connection again.'
      );
    }

    // Reconnect after a completed (or force-finalized) disconnect: retire the
    // stale terminal disconnect record BEFORE the new connection becomes visible
    // to the rest of the system, so the next disconnect starts a fresh cycle
    // instead of short-circuiting on the old finalized row. A pending disconnect
    // record is deliberately left alone — reconnect during an in-flight cycle is
    // blocked upstream. The disconnect service independently treats a terminal
    // record with live credentials as stale (defense in depth).
    await retireTerminalDisconnectRecord(tenantId, PROVIDER_XERO, trx);

    // Read-merge-write inside the lock so concurrent upserts serialize instead
    // of losing entries to a stale read.
    const existing = await getTenantConnections(tenantId);
    const merged: XeroConnectionsStore = { ...existing, ...updates };

    if (options.prioritize?.length) {
      const prioritizedEntries: XeroConnectionsStore = {};
      for (const id of options.prioritize) {
        if (merged[id]) {
          prioritizedEntries[id] = merged[id];
        }
      }
      for (const [id, connection] of Object.entries(merged)) {
        if (!(id in prioritizedEntries)) {
          prioritizedEntries[id] = connection;
        }
      }
      await storeTenantConnections(tenantId, prioritizedEntries);
      return prioritizedEntries;
    }

    await storeTenantConnections(tenantId, merged);
    return merged;
  });

  await notifyAccountingConnectionChanged(tenantId);
  return storedConnections;
}

export async function resolveXeroOAuthCredentials(
  tenantId: string,
  secretProvider?: ISecretProvider
): Promise<ResolvedXeroOAuthCredentials> {
  const provider = secretProvider ?? await getSecretProviderInstance();
  const [tenantClientId, tenantClientSecret] = await Promise.all([
    getTenantOwnedXeroClientId(tenantId, provider),
    getTenantOwnedXeroClientSecret(tenantId, provider)
  ]);

  if (tenantClientId && tenantClientSecret) {
    return {
      clientId: tenantClientId,
      clientSecret: tenantClientSecret,
      source: 'tenant'
    };
  }

  if (tenantClientId || tenantClientSecret) {
    throw new AppError(
      'XERO_CONFIG_MISSING',
      'Xero client ID and client secret must both be configured for this tenant before connecting.'
    );
  }

  const [appClientId, appClientSecret] = await Promise.all([
    getXeroClientId(provider),
    getXeroClientSecret(provider)
  ]);

  if (!appClientId || !appClientSecret) {
    throw new AppError(
      'XERO_CONFIG_MISSING',
      'Xero client credentials are not configured for this tenant or the application fallback.'
    );
  }

  return {
    clientId: appClientId,
    clientSecret: appClientSecret,
    source: 'app'
  };
}

async function getAppSecrets(tenantId: string, secretProvider?: ISecretProvider): Promise<XeroAppSecrets> {
  const resolved = await resolveXeroOAuthCredentials(tenantId, secretProvider);
  return {
    clientId: resolved.clientId,
    clientSecret: resolved.clientSecret
  };
}

/** Max provisional numbers (two OR'd Reference clauses each) and max `where` length (chars) per request. */
export const XERO_REFERENCE_LOOKUP_MAX_CLAUSES = 25;
export const XERO_REFERENCE_LOOKUP_MAX_WHERE_LENGTH = 1500;

export function escapeXeroWhereString(value: string): string {
  // Same escaping as findContactByName.
  return value.replace(/"/g, '\\"');
}

/** `where` filters (chunked) that select the references `referenceCarriesNumber` accepts. */
export function buildProvisionalNumberWhereClauses(numbers: string[]): string[] {
  const prefix = 'Type=="ACCREC" AND (';
  const suffix = ')';
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = prefix.length + suffix.length;
  for (const number of numbers) {
    const escaped = escapeXeroWhereString(number);
    const clause = `Reference=="${escaped}" OR Reference.StartsWith("${escaped}${XERO_REFERENCE_PO_SEPARATOR}")`;
    const added = clause.length + (current.length > 0 ? ' OR '.length : 0);
    if (
      current.length > 0 &&
      (current.length >= XERO_REFERENCE_LOOKUP_MAX_CLAUSES || length + added > XERO_REFERENCE_LOOKUP_MAX_WHERE_LENGTH)
    ) {
      chunks.push(current);
      current = [];
      length = prefix.length + suffix.length;
    }
    length += clause.length + (current.length > 0 ? ' OR '.length : 0);
    current.push(clause);
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.map((clauses) => `${prefix}${clauses.join(' OR ')}${suffix}`);
}

function mapInvoicePayload(payload: XeroInvoicePayload): Record<string, unknown> {
  // InvoiceNumber is sent on create only. An update by InvoiceID must not carry it,
  // otherwise invoices already exported with a PO-suffixed number would be renamed.
  const invoiceNumber = payload.externalInvoiceId ? undefined : payload.invoiceNumber?.trim() || undefined;
  const currency = payload.currency ?? 'USD';
  const lineItems = payload.lines.map((line) => mapInvoiceLine(line, currency));

  const invoice: Record<string, unknown> = {
    Type: 'ACCREC',
    InvoiceID: payload.externalInvoiceId ?? undefined,
    InvoiceNumber: invoiceNumber,
    Reference: payload.reference ?? undefined,
    Date: formatDate(payload.invoiceDate),
    DueDate: formatDate(payload.dueDate),
    CurrencyCode: payload.currency ?? undefined,
    LineAmountTypes: payload.lineAmountType ?? 'Exclusive',
    Contact: {
      ContactID: payload.contactId
    },
    LineItems: lineItems
  };

  return pruneUndefined(invoice);
}

function mapInvoiceLine(line: XeroInvoiceLinePayload, currency: string): Record<string, unknown> {
  const quantity = typeof line.quantity === 'number' ? line.quantity : 1;
  const unitAmount =
    typeof line.unitAmountCents === 'number'
      ? Number(fromMinorUnits(line.unitAmountCents, 'en-US', currency).toFixed(4))
      : undefined;
  const lineAmount = fromMinorUnits(Math.round(line.amountCents), 'en-US', currency);
  const tracking = normalizeTracking(line.tracking);

  const payload: Record<string, unknown> = {
    // Only send LineItemID for lines we know Xero already has (from a prior export).
    // Sending our Alga UUID as LineItemID tricks Xero into treating the line as
    // one it already knows and, on retry, triggers a validation error because
    // the ID doesn't match any line in the existing draft.
    LineItemID: line.externalLineItemId ?? undefined,
    Description: buildLineDescription(line),
    Quantity: quantity,
    UnitAmount: unitAmount ?? (quantity !== 0 ? Number((lineAmount ?? 0) / quantity) : undefined),
    LineAmount: lineAmount,
    ItemCode: line.itemCode ?? undefined,
    AccountCode: line.accountCode ?? undefined,
    TaxType: line.taxType ?? undefined,
    TaxAmount:
      typeof line.taxAmountCents === 'number'
        ? fromMinorUnits(Math.round(line.taxAmountCents), 'en-US', currency)
        : undefined,
    Tracking: tracking && tracking.length > 0 ? tracking : undefined
  };

  return pruneUndefined(payload);
}

function normalizeTracking(
  tracking: XeroTrackingCategoryOption[] | Record<string, string> | null | undefined
): Array<{ Name: string; Option: string }> | undefined {
  if (!tracking) {
    return undefined;
  }

  if (Array.isArray(tracking)) {
    return tracking
      .filter((entry) => entry && entry.name && entry.option)
      .map((entry) => ({
        Name: entry.name,
        Option: entry.option
      }));
  }

  if (typeof tracking === 'object') {
    return Object.entries(tracking)
      .filter(([name, option]) => Boolean(name) && Boolean(option))
      .map(([name, option]) => ({
        Name: name,
        Option: String(option)
      }));
  }

  return undefined;
}

function formatDate(value?: string | null): string | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return date.toISOString().split('T')[0];
}

function pruneUndefined<T extends Record<string, unknown>>(input: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== null) {
      result[key] = value;
    }
  }
  return result as T;
}

function buildLineDescription(line: XeroInvoiceLinePayload): string | undefined {
  const base = line.description ?? undefined;
  const servicePeriodStart = formatDate(line.servicePeriodStart) ?? line.servicePeriodStart ?? null;
  const servicePeriodEnd = formatDate(line.servicePeriodEnd) ?? line.servicePeriodEnd ?? null;

  if (!servicePeriodStart && !servicePeriodEnd) {
    return base;
  }

  const parts = [base].filter(Boolean) as string[];
  parts.push(buildServicePeriodDescription(servicePeriodStart, servicePeriodEnd));
  return parts.join(' — ');
}

function buildServicePeriodDescription(
  servicePeriodStart: string | null,
  servicePeriodEnd: string | null
): string {
  if (servicePeriodStart && servicePeriodEnd) {
    if (servicePeriodStart === servicePeriodEnd) {
      return `Service date: ${servicePeriodStart}`;
    }

    return `Service period: ${servicePeriodStart} to ${servicePeriodEnd}`;
  }

  if (servicePeriodStart) {
    return `Service period starts: ${servicePeriodStart}`;
  }

  return `Service period ends: ${servicePeriodEnd}`;
}
