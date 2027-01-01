import { createHash } from 'node:crypto';
import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import { presentInvoice, validationError, type XeroAccountingHost, type XeroAccountingStore, type XeroRecord } from './adjustments';
import { XeroIdempotencyCache } from './idempotency';
import { createErrors, updateErrors } from './invoiceRules';
import { DEFAULT_RATE_LIMITS, XeroRateLimiter, type XeroRateLimits } from './rateLimit';
import { parseWhere } from './whereClause';

/** Xero-shaped error the wire shell serializes. */
export class XeroWireError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: Record<string, unknown>,
  ) {
    super(typeof body.Detail === 'string' ? body.Detail : typeof body.error === 'string' ? body.error : `HTTP ${status}`);
    this.name = 'XeroWireError';
  }
}

export interface XeroAuthorizeRequest {
  clientId: string;
  scope: string;
  state: string;
  redirectUri: string;
  code: string;
  query: Record<string, string>;
}

export interface XeroOrganisation {
  id: string;
  tenantId: string;
  tenantName: string;
  tenantType: 'ORGANISATION';
}

/** JSON projection persisted by --state-file. */
interface XeroSnapshot {
  applications: XeroApplication[];
  clientConnections: Array<[string, string[]]>;
  accessTokenTtlSeconds: number;
  accessTokens: Array<[string, { expiresAt: number; scope: string; clientId: string }]>;
  refreshTokens: Array<[string, { clientId: string; scope: string; expiresAt: number }]>;
  organisations: XeroOrganisation[];
  /** Absent from state files written before connection records were modelled. */
  connectionRecords?: Array<[string, ConnectionRecord]>;
  accountTaxTypes?: Array<[string, string]>;
  orgData: Array<[string, {
    invoices: Array<[string, Record<string, unknown>]>;
    contacts: Array<[string, Record<string, unknown>]>;
    /** Absent from state files written before credit notes and payments were modelled. */
    creditNotes?: Array<[string, XeroRecord]>;
    payments?: Array<[string, XeroRecord]>;
  }]>;
  invoiceNumberCounter: number;
  invoiceNumberPrefix?: string;
  invoiceNumberPadding?: number;
  idCounter: number;
}

interface OrgData extends XeroAccountingStore {
  invoices: Map<string, Record<string, unknown>>;
  contacts: Map<string, Record<string, unknown>>;
}

interface ConnectionRecord {
  authEventId: string;
  createdAt: number;
  updatedAt: number;
}

export interface XeroInvoiceWrite {
  /** PUT creates only; POST creates or updates. */
  createOnly?: boolean;
  /** POST /Invoices/{InvoiceID or InvoiceNumber}. */
  target?: string;
  unitdp?: number;
}

const CODE_TTL_MS = 5 * 60 * 1000;
const BASE_CURRENCY = 'USD';

/**
 * Deterministic tax-type catalog. Xero's real tax types are org-configured;
 * the emulator models the common GST/VAT codes so delegated-tax exports can be
 * asserted end to end.
 */
export interface XeroTaxTypeModel {
  name: string;
  /** Decimal fraction, e.g. 0.0825 for 8.25%. */
  rate: number;
}

export const XERO_TAX_TYPE_CATALOG: Record<string, XeroTaxTypeModel> = {
  OUTPUT: { name: 'Tax on Sales', rate: 0.0825 },
  OUTPUT2: { name: 'Reduced Rate on Sales', rate: 0.05 },
  ZERORATEDOUTPUT: { name: 'Zero Rated', rate: 0 },
  EXEMPTOUTPUT: { name: 'Exempt', rate: 0 },
  /**
   * Listed by GET /TaxRates but not usable on a write: "The Avalara tax rate look
   * up feature does not work for transactions imported through the API"
   * (https://developer.xero.com/documentation/api/accounting/taxrates). What Xero
   * answers is unknown, so the emulator refuses with its own message.
   */
  AVALARA: { name: 'Avalara Automated Tax', rate: 0 },
  NONE: { name: 'No Tax', rate: 0 },
};

export type XeroLineAmountType = 'Exclusive' | 'Inclusive' | 'NoTax';

export interface XeroReceivedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  ifModifiedSince: string | null;
  body: unknown;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function toFiniteNumber(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundTo(value: number, places: number): number {
  return Math.round((value + Number.EPSILON) * 10 ** places) / 10 ** places;
}

function normalizeLineAmountType(value: unknown): XeroLineAmountType | null {
  return value === 'Exclusive' || value === 'Inclusive' || value === 'NoTax' ? value : null;
}

export interface XeroTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: 'Bearer';
  scope: string;
}

/**
 * Pure state machine behind the Xero vendor surface: the identity authorize +
 * token endpoints, the connections list, and the accounting API entities the
 * shipped integration touches (Invoices, Contacts, and read-only settings).
 * Time flows through env.clock, randomness through env.rng.
 */
export type XeroApplication = { clientId: string; redirectUris: string[] } &
  ({ type: 'confidential'; clientSecret: string } | { type: 'pkce' });

export class XeroEmulatorCore implements EmulatorCore {
  private applications = new Map<string, XeroApplication>();
  private clientConnections = new Map<string, Set<string>>();
  accessTokenTtlSeconds = 1800;
  authorizeRequests: XeroAuthorizeRequest[] = [];
  private codes = new Map<string, { clientId: string; redirectUri: string; scope: string; codeChallenge?: string; expiresAt: number }>();
  /** Keyed by app and tenant; outlives a disconnect so a reconnect keeps its created date. */
  private connectionRecords = new Map<string, ConnectionRecord>();
  private accessTokens = new Map<string, { expiresAt: number; scope: string; clientId: string }>();
  private refreshTokens = new Map<string, { clientId: string; scope: string; expiresAt: number }>();
  private organisations: XeroOrganisation[] = [];
  private orgData = new Map<string, OrgData>();
  private invoiceNumberCounter = 0;
  /** Format of the organisation's own invoice sequence (Xero's default is INV-0001). */
  private invoiceNumberPrefix = 'INV-';
  private invoiceNumberPadding = 4;
  private idCounter = 0;
  private lastMutationMs = 0;
  receivedRequests: XeroReceivedRequest[] = [];
  /** EffectiveRate overrides (percent) for tax types, as configured per organisation. */
  private taxRateOverrides = new Map<string, number>();
  private keepDeletedAllocations = false;
  private addedBankAccounts: Array<Record<string, unknown>> = [];
  readonly idempotency = new XeroIdempotencyCache(() => this.nowMs());
  readonly rateLimiter = new XeroRateLimiter(() => this.nowMs());
  /** What an unchanged If-Modified-Since poll answers. */
  notModifiedStatus: 304 | 200 = 304;
  /** Default TaxType by account code, as set on an organisation's chart of accounts. */
  private accountTaxTypes = new Map<string, string>();
  private lostResponses: Array<{ method: string; pathPrefix: string }> = [];

  constructor(readonly env: HostEnv) {
    this.reset();
  }

  reset(): void {
    this.applications.clear();
    this.clientConnections.clear();
    this.authorizeRequests = [];
    this.codes.clear();
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this.organisations = [];
    this.orgData.clear();
    this.invoiceNumberCounter = 0;
    this.invoiceNumberPrefix = 'INV-';
    this.invoiceNumberPadding = 4;
    this.lastMutationMs = 0;
    this.receivedRequests = [];
    this.accessTokenTtlSeconds = 1800;
    this.taxRateOverrides.clear();
    this.keepDeletedAllocations = false;
    this.addedBankAccounts = [];
    this.idempotency.reset();
    this.rateLimiter.reset();
    this.notModifiedStatus = 304;
    this.accountTaxTypes.clear();
    this.connectionRecords.clear();
    this.lostResponses = [];
    // Seed an organisation; fixtures must explicitly grant application consent.
    this.seedOrganisation({ tenantName: 'Alga Emulated Org' });
  }

  private newId(prefix: string): string {
    this.idCounter += 1;
    const entropy = Math.floor(this.env.rng() * 0xffffffff).toString(16).padStart(8, '0');
    return `${prefix}-${this.idCounter.toString(36)}-${entropy}`;
  }

  /** Xero identifies records by GUID. The counter keeps seeded runs collision free. */
  private newGuid(): string {
    this.idCounter += 1;
    const hex = (length: number) => Math.floor(this.env.rng() * 16 ** length).toString(16).padStart(length, '0').slice(-length);
    return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${this.idCounter.toString(16).padStart(12, '0')}`;
  }

  setRateLimits(limits: Partial<XeroRateLimits>): XeroRateLimits {
    this.rateLimiter.limits = { ...this.rateLimiter.limits, ...limits };
    return this.rateLimiter.limits;
  }

  restoreRateLimits(): XeroRateLimits {
    this.rateLimiter.reset();
    return { ...DEFAULT_RATE_LIMITS };
  }

  setNotModifiedStatus(status: 304 | 200): { status: number } {
    this.notModifiedStatus = status;
    return { status };
  }

  private nowMs(): number {
    return this.env.clock.now().getTime();
  }

  /**
   * Advance the document mutation clock. Xero's `UpdatedDateUTC` must move on
   * every write or a later `If-Modified-Since` poll cannot observe the change;
   * a fixed test clock must not collapse two edits onto one timestamp.
   */
  private nextUpdatedAt(): string {
    const next = Math.max(this.nowMs(), this.lastMutationMs + 1);
    this.lastMutationMs = next;
    return new Date(next).toISOString();
  }

  recordRequest(request: XeroReceivedRequest): void {
    this.receivedRequests.push(request);
    // Bound memory for long-lived control sessions; the newest requests are the
    // ones a test asserts on.
    if (this.receivedRequests.length > 500) {
      this.receivedRequests.splice(0, this.receivedRequests.length - 500);
    }
  }

  // --- OAuth (identity.xero.com authorize + connect/token) ---

  registerApplication(application: XeroApplication): { clientId: string; type: string } {
    this.applications.set(application.clientId, structuredClone(application));
    return { clientId: application.clientId, type: application.type };
  }

  private authenticateClient(clientId: string, secret: string | undefined): void {
    const app = this.applications.get(clientId);
    if (!app || (app.type === 'confidential' && app.clientSecret !== secret)) {
      throw new XeroWireError(401, { error: 'invalid_client' });
    }
  }

  revokeRefreshToken(params: Record<string, string>): void {
    this.authenticateClient(params.client_id, params.client_secret);
    if (!params.token) throw new XeroWireError(400, { error: 'invalid_request' });
    const record = this.refreshTokens.get(params.token);
    // RFC 7009 returns success for invalid tokens without disclosing ownership.
    if (!record || record.clientId !== params.client_id) return;
    // This emulator models one resource owner per application. Revocation
    // removes that owner's connected organisations and all rotated credentials.
    for (const [token, value] of this.refreshTokens) {
      if (value.clientId === record.clientId) this.refreshTokens.delete(token);
    }
    for (const [token, value] of this.accessTokens) {
      if (value.clientId === record.clientId) this.accessTokens.delete(token);
    }
    this.clientConnections.delete(record.clientId);
  }

  authorize(query: Record<string, string>): { redirectUri: string; code: string; state: string } {
    const redirectUri = query.redirect_uri ?? '';
    if (!query.client_id || !redirectUri) {
      throw new XeroWireError(400, { error: 'invalid_request', Detail: 'client_id and redirect_uri are required' });
    }
    const app = this.applications.get(query.client_id);
    if (!app || !app.redirectUris.includes(redirectUri) || query.response_type !== 'code') {
      throw new XeroWireError(400, { error: 'invalid_request' });
    }
    const codeChallenge = query.code_challenge;
    if ((app.type === 'pkce' || codeChallenge !== undefined || query.code_challenge_method !== undefined)
      && (query.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge ?? ''))) {
      throw new XeroWireError(400, { error: 'invalid_request' });
    }
    const code = this.newId('code');
    const scope = query.scope ?? '';
    this.authorizeRequests.push({
      clientId: query.client_id,
      scope,
      state: query.state ?? '',
      redirectUri,
      code,
      query,
    });
    this.codes.set(code, { clientId: query.client_id, redirectUri, scope, codeChallenge, expiresAt: this.nowMs() + CODE_TTL_MS });
    return { redirectUri, code, state: query.state ?? '' };
  }

  grantToken(params: Record<string, string>): XeroTokenResponse {
    if (params.grant_type === 'authorization_code') {
      const record = this.codes.get(String(params.code));
      if (!record || record.expiresAt <= this.nowMs()
        || record.clientId !== params.client_id || record.redirectUri !== params.redirect_uri) {
        throw new XeroWireError(400, { error: 'invalid_grant' });
      }
      this.authenticateClient(record.clientId, params.client_secret);
      if (record.codeChallenge) {
        const verifier = params.code_verifier ?? '';
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
          || createHash('sha256').update(verifier).digest('base64url') !== record.codeChallenge) {
          throw new XeroWireError(400, { error: 'invalid_grant' });
        }
      }
      this.codes.delete(String(params.code));
      return this.issueTokens(record.scope, record.clientId);
    }
    if (params.grant_type === 'refresh_token') {
      const record = this.refreshTokens.get(String(params.refresh_token));
      if (!record || record.clientId !== params.client_id || record.expiresAt <= this.nowMs()) {
        throw new XeroWireError(400, { error: 'invalid_grant' });
      }
      this.authenticateClient(record.clientId, params.client_secret);
      // A lost token response can be retried for 30 minutes. Reusing the old
      // token must not continually extend that original recovery window.
      record.expiresAt = Math.min(record.expiresAt, this.nowMs() + 30 * 60 * 1000);
      return this.issueTokens(record.scope, record.clientId);
    }
    throw new XeroWireError(400, { error: 'unsupported_grant_type' });
  }

  private issueTokens(scope: string, clientId: string): XeroTokenResponse {
    const accessToken = this.newId('access');
    const refreshToken = scope.split(/\s+/).includes('offline_access') ? this.newId('refresh') : undefined;
    this.accessTokens.set(accessToken, { expiresAt: this.nowMs() + this.accessTokenTtlSeconds * 1000, scope, clientId });
    if (refreshToken) this.refreshTokens.set(refreshToken, { scope, clientId, expiresAt: this.nowMs() + 60 * 24 * 60 * 60 * 1000 });
    return {
      access_token: accessToken,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      expires_in: this.accessTokenTtlSeconds,
      token_type: 'Bearer',
      scope,
    };
  }

  authenticate(bearerToken: string): { scope: string; clientId: string } {
    const record = this.accessTokens.get(bearerToken);
    if (!record || record.expiresAt <= this.nowMs()) {
      throw new XeroWireError(401, { Type: null, Title: 'Unauthorized', Status: 401, Detail: 'AuthenticationUnsuccessful' });
    }
    return record;
  }

  expireAccessTokens(): number {
    for (const token of this.accessTokens.values()) {
      token.expiresAt = 0;
    }
    return this.accessTokens.size;
  }

  tokens(): { accessTokens: Array<{ token: string; expiresAt: string; scope: string }>; refreshTokens: Array<{ token: string; scope: string; clientId: string }> } {
    return {
      accessTokens: [...this.accessTokens.entries()].map(([token, record]) => ({
        token,
        expiresAt: new Date(record.expiresAt).toISOString(),
        scope: record.scope,
      })),
      refreshTokens: [...this.refreshTokens.entries()].map(([token, record]) => ({ token, scope: record.scope, clientId: record.clientId })),
    };
  }

  // --- Organisations (api.xero.com/connections) ---

  seedOrganisation(params: { tenantId?: string; tenantName: string }): XeroOrganisation {
    const organisation: XeroOrganisation = {
      id: this.newGuid(),
      tenantId: params.tenantId ?? this.newGuid(),
      tenantName: params.tenantName,
      tenantType: 'ORGANISATION',
    };
    this.organisations.push(organisation);
    this.orgData.set(organisation.tenantId, {
      invoices: new Map(), contacts: new Map(), creditNotes: new Map(), payments: new Map(),
    });
    return organisation;
  }

  connections(clientId?: string): XeroOrganisation[] {
    return this.organisations.filter(org => clientId === undefined || this.clientConnections.get(clientId)?.has(org.tenantId));
  }

  /**
   * GET /connections.
   * https://developer.xero.com/documentation/guides/oauth2/auth-flow
   */
  connectionSummaries(clientId: string, authEventId?: string): XeroRecord[] {
    // Xero writes these UTC timestamps without a zone designator.
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/Z$/, '');
    return this.connections(clientId)
      .map(org => {
        const record = this.connectionRecord(clientId, org.tenantId);
        return {
          ...org,
          authEventId: record.authEventId,
          createdDateUtc: stamp(record.createdAt),
          updatedDateUtc: stamp(record.updatedAt),
        };
      })
      .filter(connection => authEventId === undefined || connection.authEventId === authEventId);
  }

  /** Connections restored from an older state file get a record on first read. */
  private connectionRecord(clientId: string, tenantId: string): ConnectionRecord {
    const key = JSON.stringify([clientId, tenantId]);
    let record = this.connectionRecords.get(key);
    if (!record) {
      record = { authEventId: this.newGuid(), createdAt: this.nowMs(), updatedAt: this.nowMs() };
      this.connectionRecords.set(key, record);
    }
    return record;
  }

  setConnections(clientId: string, xeroTenantIds: string[]): { clientId: string; xeroTenantIds: string[]; authEventId: string } {
    if (!this.applications.has(clientId)) throw new XeroWireError(400, { error: 'invalid_client' });
    for (const tenantId of xeroTenantIds) this.org(tenantId);
    const previous = this.clientConnections.get(clientId);
    // One consent is one authentication event; it stamps what it newly connects.
    const authEventId = this.newGuid();
    for (const tenantId of xeroTenantIds) {
      if (previous?.has(tenantId)) continue;
      const key = JSON.stringify([clientId, tenantId]);
      const createdAt = this.connectionRecords.get(key)?.createdAt ?? this.nowMs();
      this.connectionRecords.set(key, { authEventId, createdAt, updatedAt: this.nowMs() });
    }
    this.clientConnections.set(clientId, new Set(xeroTenantIds));
    return { clientId, xeroTenantIds: [...this.clientConnections.get(clientId)!], authEventId };
  }

  /** DELETE /connections/{connectionId}. */
  disconnect(clientId: string, connectionId: string): void {
    const org = this.connections(clientId).find(connection => connection.id === connectionId);
    if (!org) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: 'Connection not found' });
    }
    this.clientConnections.get(clientId)!.delete(org.tenantId);
  }

  assertConnection(clientId: string, xeroTenantId: string): void {
    if (!this.clientConnections.get(clientId)?.has(xeroTenantId)) {
      throw new XeroWireError(403, { Type: null, Title: 'Forbidden', Status: 403, Detail: `Tenant ${xeroTenantId} is not connected` });
    }
    this.org(xeroTenantId);
  }

  /** Alga's supported live context is the first returned connection. */
  selectOrganisation(xeroTenantId: string): XeroOrganisation {
    this.org(xeroTenantId);
    const selected = this.organisations.find(org => org.tenantId === xeroTenantId)!;
    this.organisations = [selected, ...this.organisations.filter(org => org !== selected)];
    return selected;
  }

  org(xeroTenantId: string): OrgData {
    const data = this.orgData.get(xeroTenantId);
    if (!data) {
      throw new XeroWireError(403, {
        Type: null,
        Title: 'Forbidden',
        Status: 403,
        Detail: `Tenant ${xeroTenantId} is not connected`,
      });
    }
    return data;
  }

  get defaultTenantId(): string {
    return this.organisations[0]!.tenantId;
  }

  // --- Settings collections (read-only, sensible small defaults) ---

  accounts(): Array<Record<string, unknown>> {
    return [
      { AccountID: 'acct-sales', Code: '200', Name: 'Sales', Type: 'REVENUE', Status: 'ACTIVE' },
      { AccountID: 'acct-other-revenue', Code: '260', Name: 'Other Revenue', Type: 'REVENUE', Status: 'ACTIVE' },
      { AccountID: 'acct-old-sales', Code: '299', Name: 'Legacy Sales', Type: 'REVENUE', Status: 'ARCHIVED' },
      { AccountID: 'acct-bank', Code: '090', Name: 'Operating Bank', Type: 'BANK', Status: 'ACTIVE', CurrencyCode: 'USD' },
      ...this.addedBankAccounts,
    ].map(account => ({ ...account, TaxType: this.accountTaxTypes.get(String(account.Code)) ?? 'NONE' }));
  }

  setAccountTaxType(code: string, taxType: string): { code: string; taxType: string } {
    if (!(taxType in XERO_TAX_TYPE_CATALOG)) throw validationError(`TaxType '${taxType}' is not modelled`);
    this.accountTaxTypes.set(code, taxType);
    return { code, taxType };
  }

  taxRates(): Array<Record<string, unknown>> {
    return Object.entries(XERO_TAX_TYPE_CATALOG).map(([taxType, model]) => ({
      TaxRateID: `taxrate-${taxType.toLowerCase()}`,
      Name: model.name,
      TaxType: taxType,
      Status: 'ACTIVE',
      EffectiveRate: this.effectiveRate(taxType),
      TaxComponents:
        taxType === 'OUTPUT'
          ? [
              { Name: 'State Tax', Rate: 6.25 },
              { Name: 'Local Tax', Rate: 2 },
            ]
          : [],
    }));
  }

  private effectiveRate(taxType: string): number {
    return this.taxRateOverrides.get(taxType) ?? roundMoney(XERO_TAX_TYPE_CATALOG[taxType].rate * 100);
  }

  items(): Array<Record<string, unknown>> {
    return [
      { ItemID: 'item-consulting', Code: 'CONSULT', Name: 'Consulting Services', Status: 'ACTIVE', IsTrackedAsInventory: false },
      { ItemID: 'item-managed', Code: 'MSP', Name: 'Managed Services', Status: 'ACTIVE', IsTrackedAsInventory: false },
    ];
  }

  trackingCategories(): Array<Record<string, unknown>> {
    return [
      {
        TrackingCategoryID: 'tracking-region',
        Name: 'Region',
        Status: 'ACTIVE',
        Options: [
          { TrackingOptionID: 'tracking-region-east', Name: 'East', Status: 'ACTIVE' },
          { TrackingOptionID: 'tracking-region-west', Name: 'West', Status: 'ACTIVE' },
        ],
      },
    ];
  }

  // --- Invoices ---

  /**
   * Store an invoice as Xero itself would hold it. Controls and seeders use this
   * directly, so they can place an invoice in any state; API writes go through
   * `submitInvoices`, which applies the documented rules first.
   */
  upsertInvoice(xeroTenantId: string, payload: Record<string, unknown>): Record<string, unknown> {
    const data = this.org(xeroTenantId);
    const existingId = typeof payload.InvoiceID === 'string' ? payload.InvoiceID : undefined;
    if (existingId && !data.invoices.has(existingId)) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${existingId} not found` });
    }
    this.validateLines(payload);
    const existing = this.findExistingInvoice(data, payload);
    const draft = this.composeInvoice(existing, payload);
    const invoiceId = existing ? String(existing.InvoiceID) : this.newGuid();
    // InvoiceNumber is returned exactly as sent; the sequence is only consumed when it is absent
    // and the invoice has no number yet (an update by InvoiceID that omits it keeps the stored one).
    let invoiceNumber = draft.InvoiceNumber;
    if (invoiceNumber === undefined) {
      this.invoiceNumberCounter += 1;
      invoiceNumber = `${this.invoiceNumberPrefix}${String(this.invoiceNumberCounter).padStart(this.invoiceNumberPadding, '0')}`;
    }
    const invoice: Record<string, unknown> = {
      ...draft,
      InvoiceID: invoiceId,
      InvoiceNumber: invoiceNumber,
      LineItems: (draft.LineItems as XeroRecord[]).map((line) => ({
        ...line,
        LineItemID: typeof line.LineItemID === 'string' ? line.LineItemID : this.newGuid(),
      })),
      UpdatedDateUTC: this.nextUpdatedAt(),
    };
    data.invoices.set(invoiceId, invoice);
    return invoice;
  }

  private findExistingInvoice(data: OrgData, payload: XeroRecord): XeroRecord | undefined {
    if (typeof payload.InvoiceID === 'string') return data.invoices.get(payload.InvoiceID);
    // Live Xero upserts: a POST with no InvoiceID whose InvoiceNumber matches an existing
    // invoice updates that invoice rather than creating a second one (unverified).
    if (typeof payload.InvoiceNumber !== 'string' || payload.InvoiceNumber === '') return undefined;
    return [...data.invoices.values()].find(invoice => invoice.InvoiceNumber === payload.InvoiceNumber);
  }

  /** The stored invoice a write would produce, before IDs and numbering. */
  private composeInvoice(existing: XeroRecord | undefined, payload: XeroRecord, unitdp?: number): XeroRecord {
    const sentLines = Array.isArray(payload.LineItems) ? payload.LineItems as XeroRecord[] : undefined;
    const sentType = normalizeLineAmountType(payload.LineAmountTypes);
    // Omitted LineItems are kept, and with them the totals unless LineAmountTypes changes.
    const keepLines = existing !== undefined && sentLines === undefined;
    const lineAmountType = sentType
      ?? (keepLines ? normalizeLineAmountType(existing.LineAmountTypes) : null)
      ?? 'Exclusive';
    let amounts: XeroRecord = {};
    if (!keepLines || lineAmountType !== existing.LineAmountTypes) {
      const lines = keepLines
        ? (existing.LineItems as XeroRecord[]).map(({ TaxAmount: _recalculated, ...line }) => line)
        : this.roundUnitAmounts(sentLines ?? [], unitdp);
      const tax = this.calculateTax(lineAmountType, lines);
      amounts = { LineItems: tax.lines, SubTotal: tax.subTotal, TotalTax: tax.totalTax, Total: tax.total };
    }
    const sentNumber =
      typeof payload.InvoiceNumber === 'string' && payload.InvoiceNumber !== '' ? payload.InvoiceNumber : undefined;
    return {
      ...existing,
      ...payload,
      ...amounts,
      InvoiceNumber: sentNumber ?? existing?.InvoiceNumber,
      Status: payload.Status ?? existing?.Status ?? 'DRAFT',
      LineAmountTypes: lineAmountType,
      CurrencyCode: payload.CurrencyCode ?? existing?.CurrencyCode ?? BASE_CURRENCY,
      // "If the Date element is not specified it will default to the current date."
      Date: payload.Date ?? existing?.Date ?? this.env.clock.now().toISOString().slice(0, 10),
    };
  }

  /** https://developer.xero.com/documentation/guides/how-to-guides/rounding-in-xero#unit-prices */
  private roundUnitAmounts(lines: XeroRecord[], unitdp: number | undefined): XeroRecord[] {
    // Internal callers pass no unitdp and keep what they were given.
    if (unitdp === undefined) return lines;
    return lines.map(line => (toFiniteNumber(line.UnitAmount) === null
      ? line
      : { ...line, UnitAmount: roundTo(Number(line.UnitAmount), unitdp) }));
  }

  private validateLines(payload: XeroRecord): void {
    this.validateInvoiceLineCatalogRefs(payload);
    this.validateInvoiceLineTotals(payload);
  }

  /** One invoice of an API write. Throws before anything is stored or numbered. */
  private submitInvoice(xeroTenantId: string, payload: XeroRecord, write: XeroInvoiceWrite): XeroRecord {
    const data = this.org(xeroTenantId);
    let sent = payload;
    if (write.target) {
      const target = this.invoiceByIdOrNumber(xeroTenantId, write.target);
      sent = { ...payload, InvoiceID: target.InvoiceID };
    }
    const existing = this.findExistingInvoice(data, sent);
    const refuse = (errors: string[]) => {
      if (errors.length) {
        throw new XeroWireError(400, {
          Type: 'ValidationException',
          Title: 'A validation exception occurred',
          Status: 400,
          Detail: errors[0],
          Elements: [{ ValidationErrors: errors.map(Message => ({ Message })) }],
        });
      }
    };
    if (write.createOnly && existing) {
      refuse([sent.InvoiceID
        ? 'PUT only creates invoices; use POST to update one'
        : `Invoice number ${sent.InvoiceNumber} is already in use`]);
    }
    if (!existing && sent.InvoiceID) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${sent.InvoiceID} not found` });
    }
    const unitdp = write.unitdp ?? 2;
    const normalized = Array.isArray(sent.LineItems)
      ? { ...sent, LineItems: this.roundUnitAmounts(sent.LineItems, unitdp) }
      : sent;
    if (!existing) refuse(createErrors(normalized));
    this.validateLines(normalized);
    if (existing) {
      const view = presentInvoice(data, existing);
      refuse(updateErrors(normalized, view, this.composeInvoice(existing, this.mergeDescriptiveLines(view, normalized), unitdp)));
      if (Number(view.AmountPaid) > 0 || Number(view.AmountCredited) > 0 || view.Status === 'PAID') {
        return this.upsertInvoice(xeroTenantId, this.mergeDescriptiveLines(view, normalized));
      }
    }
    return this.upsertInvoice(xeroTenantId, normalized);
  }

  /** On a paid invoice a line may be sent with only what is allowed to change. */
  private mergeDescriptiveLines(view: XeroRecord, payload: XeroRecord): XeroRecord {
    const paid = Number(view.AmountPaid) > 0 || Number(view.AmountCredited) > 0 || view.Status === 'PAID';
    if (!paid || !Array.isArray(payload.LineItems)) return payload;
    const stored = new Map((view.LineItems as XeroRecord[]).map(line => [line.LineItemID, line]));
    return { ...payload, LineItems: payload.LineItems.map((line: XeroRecord) => ({ ...stored.get(line.LineItemID), ...line })) };
  }

  /**
   * A batch of invoices. Without `summarizeErrors=false` one invalid invoice
   * refuses the request and nothing changes; with it, each invoice is answered
   * with its own status.
   * https://developer.xero.com/documentation/api/accounting/requests-and-responses#creating-many-resources
   */
  submitInvoices(
    xeroTenantId: string,
    payloads: XeroRecord[],
    write: XeroInvoiceWrite & { summarizeErrors?: boolean } = {},
  ): Array<{ invoice: XeroRecord; errors?: Array<{ Message: string }> }> {
    if (new Set(payloads.map(payload => payload.Type).filter(Boolean)).size > 1) {
      throw validationError('All invoices included in a request must be of the same type');
    }
    const data = this.org(xeroTenantId);
    const before = { invoices: new Map(data.invoices), counter: this.invoiceNumberCounter };
    // Whatever ends the request, a 400, a 404 or an unexpected error, nothing of the batch is kept.
    try {
      const elements: XeroRecord[] = [];
      const results = payloads.map((payload) => {
        try {
          return { invoice: this.submitInvoice(xeroTenantId, payload, write) };
        } catch (error) {
          if (!(error instanceof XeroWireError) || error.status !== 400) throw error;
          const errors = (error.body.Elements as XeroRecord[] | undefined)?.[0]?.ValidationErrors
            ?? [{ Message: String(error.body.Detail) }];
          elements.push({
            ...(payload.InvoiceID ? { InvoiceID: payload.InvoiceID } : {}),
            ...(payload.InvoiceNumber ? { InvoiceNumber: payload.InvoiceNumber } : {}),
            ValidationErrors: errors,
          });
          return { invoice: payload, errors };
        }
      });
      if (elements.length && write.summarizeErrors !== false) {
        throw new XeroWireError(400, {
          Type: 'ValidationException',
          Title: 'A validation exception occurred',
          Status: 400,
          Detail: elements[0].ValidationErrors[0].Message,
          Elements: elements,
        });
      }
      return results;
    } catch (error) {
      data.invoices = before.invoices;
      this.invoiceNumberCounter = before.counter;
      throw error;
    }
  }

  invoiceByIdOrNumber(xeroTenantId: string, identifier: string): XeroRecord {
    const data = this.org(xeroTenantId);
    return data.invoices.get(identifier)
      ?? [...data.invoices.values()].find(invoice => invoice.InvoiceNumber === identifier)
      ?? this.getInvoice(xeroTenantId, identifier);
  }

  /** An invoice with computed amounts and its contact summary, which filters apply to. */
  invoiceView(xeroTenantId: string, invoice: XeroRecord): XeroRecord {
    const data = this.org(xeroTenantId);
    const contactId = (invoice.Contact as XeroRecord | undefined)?.ContactID;
    const name = data.contacts.get(String(contactId))?.Name;
    return {
      ...presentInvoice(data, invoice),
      Contact: { ...(invoice.Contact as XeroRecord | undefined), ...(name === undefined ? {} : { Name: name }) },
    };
  }

  /**
   * Model Xero's tax arithmetic on a write, per line and rounded per line.
   * https://developer.xero.com/documentation/guides/how-to-guides/tax-in-xero
   *
   * An omitted TaxType is the default of the account the line is coded to; an
   * omitted TaxAmount is calculated; an explicit one overrides. `NoTax` forces
   * NONE and zero.
   */
  private calculateTax(
    lineAmountType: XeroLineAmountType,
    rawLines: Array<Record<string, unknown>>,
  ): { lines: Array<Record<string, unknown>>; subTotal: number; totalTax: number; total: number } {
    let subTotal = 0;
    let totalTax = 0;
    const accounts = new Map(this.accounts().map(account => [String(account.Code), String(account.TaxType)]));
    const lines = rawLines.map((line) => {
      const quantity = toFiniteNumber(line.Quantity) ?? 1;
      const unitAmount = toFiniteNumber(line.UnitAmount) ?? 0;
      const lineAmount = toFiniteNumber(line.LineAmount) ?? this.lineTotal(quantity, unitAmount, line);

      const suppliedTaxType = typeof line.TaxType === 'string' && line.TaxType !== '' ? line.TaxType : undefined;
      const resolved = suppliedTaxType ?? accounts.get(String(line.AccountCode)) ?? 'NONE';
      if (!(resolved in XERO_TAX_TYPE_CATALOG)) {
        throw validationError(`TaxType '${resolved}' is not a valid tax type for this organisation`);
      }
      if (resolved === 'AVALARA') {
        throw validationError('Xero emulator does not model AVALARA: Xero documents it as not working through the API, '
          + 'and its response is unknown (emulator message)');
      }

      const taxType = lineAmountType === 'NoTax' ? 'NONE' : resolved;
      const suppliedTaxAmount = toFiniteNumber(line.TaxAmount);
      let taxAmount = 0;
      let netAmount = roundMoney(lineAmount);
      if (lineAmountType !== 'NoTax' && taxType === 'NONE') {
        taxAmount = suppliedTaxAmount ?? 0;
      } else if (lineAmountType !== 'NoTax') {
        const rate = this.effectiveRate(taxType) / 100;
        if (lineAmountType === 'Inclusive') {
          netAmount = suppliedTaxAmount === null
            ? roundMoney(lineAmount / (1 + rate))
            : roundMoney(lineAmount - suppliedTaxAmount);
          taxAmount = roundMoney(suppliedTaxAmount ?? lineAmount - netAmount);
        } else {
          taxAmount = roundMoney(suppliedTaxAmount ?? netAmount * rate);
        }
      }

      subTotal = roundMoney(subTotal + netAmount);
      totalTax = roundMoney(totalTax + taxAmount);
      return {
        ...line,
        Quantity: quantity,
        UnitAmount: unitAmount,
        LineAmount: lineAmount,
        TaxType: taxType,
        TaxAmount: taxAmount,
      };
    });

    return { lines, subTotal, totalTax, total: roundMoney(subTotal + totalTax) };
  }

  /** `LineAmount = Quantity * UnitAmount * ((100 - DiscountRate) / 100)`, or less DiscountAmount. */
  private lineTotal(quantity: number, unitAmount: number, line: XeroRecord): number {
    const rate = toFiniteNumber(line.DiscountRate ?? 0) ?? 0;
    const discount = toFiniteNumber(line.DiscountAmount ?? 0) ?? 0;
    return roundMoney((quantity * unitAmount * (100 - rate)) / 100 - discount);
  }

  /**
   * Out-of-band tax edit, as if a Xero user changed a line's tax type or amount.
   * Only tax fields change; net amounts and the document identity are untouched.
   */
  editInvoiceTax(
    xeroTenantId: string,
    invoiceId: string,
    params: {
      lineTaxTypes?: string[];
      lineTaxAmounts?: number[];
      lineAmountType?: XeroLineAmountType;
    },
  ): Record<string, unknown> {
    const data = this.org(xeroTenantId);
    const existing = data.invoices.get(invoiceId);
    if (!existing) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${invoiceId} not found` });
    }

    const lineAmountType = params.lineAmountType ?? normalizeLineAmountType(existing.LineAmountTypes) ?? 'Exclusive';
    const currentLines = Array.isArray(existing.LineItems)
      ? (existing.LineItems as Array<Record<string, unknown>>).map((line) => ({ ...line }))
      : [];

    currentLines.forEach((line, index) => {
      const type = params.lineTaxTypes?.[index];
      if (typeof type === 'string') line.TaxType = type;
      // A rate-derived amount is recalculated for the (possibly new) type.
      if (line.TaxType !== 'NONE') delete line.TaxAmount;
      if (params.lineTaxAmounts && typeof params.lineTaxAmounts[index] === 'number') {
        // Explicit authority override: drop any rate-derived type so the amount
        // survives the recalculated upsert path below.
        line.TaxType = 'NONE';
        line.TaxAmount = params.lineTaxAmounts[index];
      }
    });

    const tax = this.calculateTax(lineAmountType, currentLines);
    const updated: Record<string, unknown> = {
      ...existing,
      LineAmountTypes: lineAmountType,
      LineItems: tax.lines,
      SubTotal: tax.subTotal,
      TotalTax: tax.totalTax,
      Total: tax.total,
      UpdatedDateUTC: this.nextUpdatedAt(),
    };
    data.invoices.set(invoiceId, updated);
    return updated;
  }

  /**
   * Out-of-band material edit (net amount, document number, status) used to
   * prove that non-tax changes stay in drift. Recalculates tax for the new net
   * amounts.
   */
  editInvoice(
    xeroTenantId: string,
    invoiceId: string,
    params: {
      lineAmounts?: number[];
      invoiceNumber?: string;
      status?: string;
      lineAmountType?: XeroLineAmountType;
      /** Append new lines (net amount, optional description/tax type). */
      addLines?: Array<{ amount: number; description?: string; taxType?: string }>;
      /** Remove lines by zero-based index into the current line list. */
      removeLineIndexes?: number[];
    },
  ): Record<string, unknown> {
    const data = this.org(xeroTenantId);
    const existing = data.invoices.get(invoiceId);
    if (!existing) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${invoiceId} not found` });
    }

    const lineAmountType = params.lineAmountType ?? normalizeLineAmountType(existing.LineAmountTypes) ?? 'Exclusive';
    const currentLines = Array.isArray(existing.LineItems)
      ? (existing.LineItems as Array<Record<string, unknown>>).map((line) => ({ ...line }))
      : [];
    params.lineAmounts?.forEach((amount, index) => {
      const line = currentLines[index];
      if (!line) return;
      line.Quantity = 1;
      line.UnitAmount = amount;
      line.LineAmount = amount;
    });

    // Rate-derived amounts follow the edited net amounts.
    for (const line of currentLines) {
      if (line.TaxType !== 'NONE') delete line.TaxAmount;
    }

    const removed = new Set(params.removeLineIndexes ?? []);
    const keptLines = currentLines.filter((_, index) => !removed.has(index));
    for (const added of params.addLines ?? []) {
      keptLines.push({
        LineItemID: this.newId('line'),
        Description: added.description ?? 'Added in Xero',
        Quantity: 1,
        UnitAmount: added.amount,
        LineAmount: added.amount,
        TaxType: added.taxType ?? 'NONE',
      });
    }

    const tax = this.calculateTax(lineAmountType, keptLines);
    const updated: Record<string, unknown> = {
      ...existing,
      LineAmountTypes: lineAmountType,
      LineItems: tax.lines,
      SubTotal: tax.subTotal,
      TotalTax: tax.totalTax,
      Total: tax.total,
      InvoiceNumber: params.invoiceNumber ?? existing.InvoiceNumber,
      Status: params.status ?? existing.Status,
      UpdatedDateUTC: this.nextUpdatedAt(),
    };
    data.invoices.set(invoiceId, updated);
    return updated;
  }

  /**
   * Mirror live Xero's line-level catalog validation: an ItemCode must name an
   * item in Products & Services, and an AccountCode must name a usable (not
   * archived) account. This is precisely the failure mode of support case
   * alga0002321 — an account code sent as ItemCode — so the emulator rejects
   * it the way api.xero.com does instead of accepting anything.
   */
  private validateInvoiceLineCatalogRefs(payload: Record<string, unknown>): void {
    const lines = Array.isArray(payload.LineItems) ? (payload.LineItems as Array<Record<string, unknown>>) : [];
    const itemCodes = new Set(this.items().map((item) => String(item.Code)));
    const activeAccountCodes = new Set(
      this.accounts()
        .filter((account) => account.Status === 'ACTIVE')
        .map((account) => String(account.Code)),
    );
    const validationErrors: Array<{ Message: string }> = [];
    for (const line of lines) {
      if (typeof line.ItemCode === 'string' && line.ItemCode !== '' && !itemCodes.has(line.ItemCode)) {
        validationErrors.push({ Message: `Item code '${line.ItemCode}' is not valid` });
      }
      if (typeof line.AccountCode === 'string' && line.AccountCode !== '' && !activeAccountCodes.has(line.AccountCode)) {
        validationErrors.push({ Message: `Account code '${line.AccountCode}' is not valid` });
      }
    }
    if (validationErrors.length > 0) {
      throw new XeroWireError(400, {
        Type: 'ValidationException',
        Title: 'A validation exception occurred',
        Status: 400,
        Detail: validationErrors[0].Message,
        Elements: [{ ValidationErrors: validationErrors }],
      });
    }
  }

  /**
   * Mirror live Xero's line-total validation: a supplied LineAmount must equal
   * Quantity × UnitAmount rounded to cents. Alga stores hours rounded while the
   * amount comes from whole minutes, which is exactly the mismatch this catches.
   */
  private validateInvoiceLineTotals(payload: Record<string, unknown>): void {
    const lines = Array.isArray(payload.LineItems) ? (payload.LineItems as Array<Record<string, unknown>>) : [];
    for (const line of lines) {
      if (line.LineAmount == null || line.UnitAmount == null) continue;
      const quantity = line.Quantity == null ? 1 : Number(line.Quantity);
      const unitAmount = Number(line.UnitAmount);
      const lineAmount = Number(line.LineAmount);
      if (![quantity, unitAmount, lineAmount].every(Number.isFinite)) continue;
      const expected = this.lineTotal(quantity, unitAmount, line);
      if (Math.round(lineAmount * 100) !== Math.round(expected * 100)) {
        const message = `The line total ${lineAmount.toFixed(2)} does not match the expected line total ${expected.toFixed(2)}`;
        throw new XeroWireError(400, {
          Type: 'ValidationException',
          Title: 'A validation exception occurred',
          Status: 400,
          Detail: message,
          Elements: [{ ValidationErrors: [{ Message: message }] }],
        });
      }
    }
  }

  getInvoice(xeroTenantId: string, invoiceId: string): Record<string, unknown> {
    const invoice = this.org(xeroTenantId).invoices.get(invoiceId);
    if (!invoice) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${invoiceId} not found` });
    }
    return invoice;
  }

  /** GET /Invoices: every invoice of the organisation, optionally filtered by `where` (e.g. Reference=="..."). */
  queryInvoices(xeroTenantId: string, where?: string): Array<Record<string, unknown>> {
    const all = [...this.org(xeroTenantId).invoices.values()];
    return where ? all.map(invoice => this.invoiceView(xeroTenantId, invoice)).filter(parseWhere(where)) : all;
  }

  /**
   * Set where the organisation's own invoice sequence continues, as a Xero user
   * would under Invoice settings. `next` is the number the next unnumbered
   * create receives.
   */
  setInvoiceNumberSequence(params: { next: number; prefix?: string; padding?: number }): { nextInvoiceNumber: string } {
    if (!Number.isInteger(params.next) || params.next < 1) {
      throw new XeroWireError(400, { Type: 'ValidationException', Title: 'Invalid sequence', Status: 400, Detail: 'next must be a positive integer' });
    }
    this.invoiceNumberCounter = params.next - 1;
    if (params.prefix !== undefined) this.invoiceNumberPrefix = params.prefix;
    if (params.padding !== undefined) this.invoiceNumberPadding = params.padding;
    return { nextInvoiceNumber: `${this.invoiceNumberPrefix}${String(params.next).padStart(this.invoiceNumberPadding, '0')}` };
  }

  /**
   * Control-surface reset of one organisation's invoices (all organisations when
   * omitted), keeping applications, consent and tokens so a connected Alga stays
   * connected. Not a vendor operation: Xero never deletes numbered invoices.
   */
  clearInvoices(xeroTenantId?: string): { cleared: number } {
    let cleared = 0;
    for (const [tenantId, data] of this.orgData) {
      if (xeroTenantId && tenantId !== xeroTenantId) continue;
      cleared += data.invoices.size;
      data.invoices.clear();
    }
    return { cleared };
  }

  /** A person editing an invoice's number inside Xero. */
  renameInvoice(xeroTenantId: string, invoiceId: string, invoiceNumber: string): Record<string, unknown> {
    const invoice = this.getInvoice(xeroTenantId, invoiceId);
    const renamed = { ...invoice, InvoiceNumber: invoiceNumber, UpdatedDateUTC: this.env.clock.now().toISOString() };
    this.org(xeroTenantId).invoices.set(invoiceId, renamed);
    return renamed;
  }

  /** Find the organisation that holds an invoice (control-surface convenience). */
  organisationOfInvoice(invoiceId: string): string {
    for (const [tenantId, data] of this.orgData) {
      if (data.invoices.has(invoiceId)) return tenantId;
    }
    throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${invoiceId} not found` });
  }

  invoices(): Array<Record<string, unknown>> {
    return [...this.orgData.entries()].flatMap(([tenantId, data]) =>
      [...data.invoices.values()].map((invoice) => ({ xeroTenantId: tenantId, ...invoice })),
    );
  }

  // --- Adjustments (credit notes, payments, allocations) ---

  /** Bookkeeping the adjustments module needs from the core. */
  accountingHost(): XeroAccountingHost {
    return {
      newId: () => this.newGuid(),
      nextUpdatedAt: () => this.nextUpdatedAt(),
      accounts: () => this.accounts(),
      keepsDeletedAllocations: () => this.keepDeletedAllocations,
      calculateNote: payload => {
        if ((payload.LineItems as XeroRecord[] | undefined)?.some(line => line.DiscountRate != null || line.DiscountAmount != null)) {
          throw validationError('Credit notes do not support discounts');
        }
        this.validateLines(payload);
        const lineAmountType = normalizeLineAmountType(payload.LineAmountTypes) ?? 'Exclusive';
        const tax = this.calculateTax(lineAmountType, Array.isArray(payload.LineItems) ? payload.LineItems as XeroRecord[] : []);
        return {
          LineAmountTypes: lineAmountType, LineItems: tax.lines,
          SubTotal: tax.subTotal, TotalTax: tax.totalTax, Total: tax.total,
        };
      },
    };
  }

  setKeepDeletedAllocations(keep: boolean): { keep: boolean } {
    this.keepDeletedAllocations = keep;
    return { keep };
  }

  addBankAccount(accountId: string, code: string, currency: string): { accountId: string } {
    this.addedBankAccounts.push({
      AccountID: accountId, Code: code, Name: `${currency} Bank`, Type: 'BANK', Status: 'ACTIVE', CurrencyCode: currency,
    });
    return { accountId };
  }

  setTaxRate(taxType: string, effectiveRate: number): { taxType: string; effectiveRate: number } {
    this.taxRateOverrides.set(taxType, effectiveRate);
    return { taxType, effectiveRate };
  }

  /** Apply the next matching write, then drop the connection before responding. */
  armLostResponse(method: string, pathPrefix: string): { method: string; pathPrefix: string } {
    this.lostResponses.push({ method, pathPrefix });
    return { method, pathPrefix };
  }

  takeLostResponse(method: string, path: string): boolean {
    const index = this.lostResponses.findIndex(fault => fault.method === method && path.startsWith(fault.pathPrefix));
    if (index < 0) return false;
    this.lostResponses.splice(index, 1);
    return true;
  }

  creditNotes(): XeroRecord[] {
    return [...this.orgData.entries()].flatMap(([tenantId, data]) =>
      [...data.creditNotes.values()].map(note => ({ xeroTenantId: tenantId, ...note })));
  }

  payments(): XeroRecord[] {
    return [...this.orgData.entries()].flatMap(([tenantId, data]) =>
      [...data.payments.values()].map(payment => ({ xeroTenantId: tenantId, ...payment })));
  }

  // --- Contacts ---

  upsertContact(xeroTenantId: string, payload: Record<string, unknown>): Record<string, unknown> {
    const data = this.org(xeroTenantId);
    const sentId = typeof payload.ContactID === 'string' ? payload.ContactID : undefined;
    const name = typeof payload.Name === 'string' ? payload.Name : undefined;
    const existing = sentId
      ? data.contacts.get(sentId)
      : [...data.contacts.values()].find((contact) => contact.Name === name);
    if (!name && !existing) throw validationError('Contact Name is required');
    const contactId = sentId ?? (existing?.ContactID as string | undefined) ?? this.newGuid();
    // "If you exclude an element then the existing value will be preserved."
    const contact: Record<string, unknown> = {
      ...existing,
      ...payload,
      ContactID: contactId,
      ContactStatus: payload.ContactStatus ?? existing?.ContactStatus ?? 'ACTIVE',
      UpdatedDateUTC: this.nextUpdatedAt(),
    };
    data.contacts.set(contactId, contact);
    return contact;
  }

  /**
   * One contact of an API write.
   * https://developer.xero.com/documentation/api/accounting/contacts
   */
  submitContact(xeroTenantId: string, payload: XeroRecord, write: { createOnly?: boolean; target?: string } = {}): XeroRecord {
    const data = this.org(xeroTenantId);
    const sent = write.target
      ? { ...payload, ContactID: this.contactByIdOrNumber(xeroTenantId, write.target).ContactID }
      : payload;
    const name = sent.Name;
    if (name !== undefined) {
      if (typeof name !== 'string' || name === '') throw validationError('Contact Name is required');
      if (name.length > 255) throw validationError('Contact Name must not be longer than 255 characters');
    }
    const matches = (contact: XeroRecord) => (name !== undefined && contact.Name === name)
      || (sent.ContactNumber !== undefined && contact.ContactNumber === sent.ContactNumber);
    if (write.createOnly && [...data.contacts.values()].some(matches)) {
      throw validationError('A contact with this Name or ContactNumber already exists');
    }
    return this.upsertContact(xeroTenantId, sent);
  }

  /** A batch of contacts, refused whole unless `summarizeErrors=false`. */
  submitContacts(
    xeroTenantId: string,
    payloads: XeroRecord[],
    write: { createOnly?: boolean; target?: string; summarizeErrors?: boolean } = {},
  ): Array<{ contact: XeroRecord; errors?: Array<{ Message: string }> }> {
    const data = this.org(xeroTenantId);
    const before = new Map(data.contacts);
    try {
      const elements: XeroRecord[] = [];
      const results = payloads.map((payload) => {
        try {
          return { contact: this.submitContact(xeroTenantId, payload, write) };
        } catch (error) {
          if (!(error instanceof XeroWireError) || error.status !== 400) throw error;
          const errors = [{ Message: String(error.body.Detail) }];
          elements.push({ ...(payload.Name ? { Name: payload.Name } : {}), ValidationErrors: errors });
          return { contact: payload, errors };
        }
      });
      if (elements.length && write.summarizeErrors !== false) {
        throw new XeroWireError(400, {
          Type: 'ValidationException',
          Title: 'A validation exception occurred',
          Status: 400,
          Detail: elements[0].ValidationErrors[0].Message,
          Elements: elements,
        });
      }
      return results;
    } catch (error) {
      data.contacts = before;
      throw error;
    }
  }

  contactByIdOrNumber(xeroTenantId: string, identifier: string): XeroRecord {
    const data = this.org(xeroTenantId);
    const contact = data.contacts.get(identifier)
      ?? [...data.contacts.values()].find(entry => entry.ContactNumber === identifier);
    if (!contact) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Contact ${identifier} not found` });
    }
    return contact;
  }

  /** Name, EmailAddress and AccountNumber filters ignore case and accents. */
  queryContacts(xeroTenantId: string, where?: string): Array<Record<string, unknown>> {
    const all = [...this.org(xeroTenantId).contacts.values()];
    return where
      ? all.filter(parseWhere(where, { insensitiveFields: ['name', 'emailaddress', 'accountnumber'] }))
      : all;
  }

  contacts(): Array<Record<string, unknown>> {
    return [...this.orgData.entries()].flatMap(([tenantId, data]) =>
      [...data.contacts.values()].map((contact) => ({ xeroTenantId: tenantId, ...contact })),
    );
  }

  // --- --state-file persistence ---

  /** Everything a running Alga connection depends on: apps, consent, tokens, organisations and their data. */
  snapshot(): XeroSnapshot {
    return {
      applications: [...this.applications.values()],
      clientConnections: [...this.clientConnections.entries()].map(([clientId, ids]): [string, string[]] => [clientId, [...ids]]),
      accessTokenTtlSeconds: this.accessTokenTtlSeconds,
      accessTokens: [...this.accessTokens.entries()],
      refreshTokens: [...this.refreshTokens.entries()],
      organisations: this.organisations,
      connectionRecords: [...this.connectionRecords.entries()],
      accountTaxTypes: [...this.accountTaxTypes.entries()],
      orgData: [...this.orgData.entries()].map(([tenantId, data]): XeroSnapshot['orgData'][number] => [
        tenantId,
        {
          invoices: [...data.invoices.entries()], contacts: [...data.contacts.entries()],
          creditNotes: [...data.creditNotes.entries()], payments: [...data.payments.entries()],
        },
      ]),
      invoiceNumberCounter: this.invoiceNumberCounter,
      invoiceNumberPrefix: this.invoiceNumberPrefix,
      invoiceNumberPadding: this.invoiceNumberPadding,
      idCounter: this.idCounter,
    };
  }

  restore(state: unknown): void {
    const s = state as XeroSnapshot;
    if (!s || typeof s !== 'object') return;
    this.applications = new Map(s.applications.map((app) => [app.clientId, app]));
    this.clientConnections = new Map(s.clientConnections.map(([clientId, ids]) => [clientId, new Set(ids)]));
    this.accessTokenTtlSeconds = s.accessTokenTtlSeconds;
    this.accessTokens = new Map(s.accessTokens);
    this.refreshTokens = new Map(s.refreshTokens);
    this.organisations = s.organisations;
    this.connectionRecords = new Map(s.connectionRecords ?? []);
    this.accountTaxTypes = new Map(s.accountTaxTypes ?? []);
    this.orgData = new Map(
      s.orgData.map(([tenantId, data]) => [tenantId, {
        invoices: new Map(data.invoices), contacts: new Map(data.contacts),
        creditNotes: new Map(data.creditNotes ?? []), payments: new Map(data.payments ?? []),
      }]),
    );
    this.invoiceNumberCounter = s.invoiceNumberCounter;
    this.invoiceNumberPrefix = s.invoiceNumberPrefix ?? 'INV-';
    this.invoiceNumberPadding = s.invoiceNumberPadding ?? 4;
    this.idCounter = s.idCounter;
  }
}
