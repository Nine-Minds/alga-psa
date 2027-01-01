import { createHash } from 'node:crypto';
import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import { IDEMPOTENCY_TTL_MS, type XeroAccountingHost, type XeroAccountingStore, type XeroRecord } from './adjustments';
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

/**
 * Deterministic tax-type catalog. Xero's real tax types are org-configured;
 * the emulator models the common GST/VAT codes so delegated-tax exports can be
 * asserted end to end. `AUTOMATIC_TAX_TYPE` is the code Alga maps a
 * "tax authority calculates it" region onto when no internal rate exists.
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
  /** Automatic (tax-engine) type: Xero calculates the amount, Alga supplies none. */
  AVALARA: { name: 'Avalara Automated Tax', rate: 0.07 },
  NONE: { name: 'No Tax', rate: 0 },
};

/** The catalog entry used when Alga delegates tax without an explicit rate. */
export const AUTOMATIC_TAX_TYPE = 'AVALARA';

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
  private codes = new Map<string, { clientId: string; redirectUri: string; scope: string; codeChallenge?: string }>();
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
  private idempotent = new Map<string, { fingerprint: string; at: number; status: number; body: unknown }>();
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
    this.idempotent.clear();
    this.lostResponses = [];
    // Seed an organisation; fixtures must explicitly grant application consent.
    this.seedOrganisation({ tenantName: 'Alga Emulated Org' });
  }

  private newId(prefix: string): string {
    this.idCounter += 1;
    const entropy = Math.floor(this.env.rng() * 0xffffffff).toString(16).padStart(8, '0');
    return `${prefix}-${this.idCounter.toString(36)}-${entropy}`;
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
    this.codes.set(code, { clientId: query.client_id, redirectUri, scope, codeChallenge });
    return { redirectUri, code, state: query.state ?? '' };
  }

  grantToken(params: Record<string, string>): XeroTokenResponse {
    if (params.grant_type === 'authorization_code') {
      const record = this.codes.get(String(params.code));
      if (!record || record.clientId !== params.client_id || record.redirectUri !== params.redirect_uri) {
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
      id: this.newId('conn'),
      tenantId: params.tenantId ?? this.newId('tenant'),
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

  setConnections(clientId: string, xeroTenantIds: string[]): { clientId: string; xeroTenantIds: string[] } {
    if (!this.applications.has(clientId)) throw new XeroWireError(400, { error: 'invalid_client' });
    for (const tenantId of xeroTenantIds) this.org(tenantId);
    this.clientConnections.set(clientId, new Set(xeroTenantIds));
    return { clientId, xeroTenantIds: [...this.clientConnections.get(clientId)!] };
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
    ];
  }

  taxRates(): Array<Record<string, unknown>> {
    return Object.entries(XERO_TAX_TYPE_CATALOG).map(([taxType, model]) => ({
      TaxRateID: `taxrate-${taxType.toLowerCase()}`,
      Name: model.name,
      TaxType: taxType,
      Status: 'ACTIVE',
      EffectiveRate: this.taxRateOverrides.get(taxType) ?? roundMoney(model.rate * 100),
      TaxComponents:
        taxType === 'OUTPUT'
          ? [
              { Name: 'State Tax', Rate: 6.25 },
              { Name: 'Local Tax', Rate: 2 },
            ]
          : [],
    }));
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

  upsertInvoice(xeroTenantId: string, payload: Record<string, unknown>): Record<string, unknown> {
    const data = this.org(xeroTenantId);
    const existingId = typeof payload.InvoiceID === 'string' ? payload.InvoiceID : undefined;
    if (existingId && !data.invoices.has(existingId)) {
      throw new XeroWireError(404, { Type: null, Title: 'Not Found', Status: 404, Detail: `Invoice ${existingId} not found` });
    }
    this.validateInvoiceLineCatalogRefs(payload);
    this.validateInvoiceLineTotals(payload);
    const sentNumber =
      typeof payload.InvoiceNumber === 'string' && payload.InvoiceNumber !== '' ? payload.InvoiceNumber : undefined;
    // Live Xero upserts: a POST with no InvoiceID whose InvoiceNumber matches an existing
    // invoice updates that invoice rather than creating a second one (or failing).
    let matchedId = existingId;
    if (!matchedId && sentNumber !== undefined) {
      for (const other of data.invoices.values()) {
        if (other.InvoiceNumber === sentNumber) {
          matchedId = String(other.InvoiceID);
          break;
        }
      }
    }
    const invoiceId = matchedId ?? this.newId('inv');
    const existing = matchedId ? data.invoices.get(matchedId) : undefined;
    // InvoiceNumber is returned exactly as sent; the sequence is only consumed when it is absent
    // and the invoice has no number yet (an update by InvoiceID that omits it keeps the stored one).
    let invoiceNumber: unknown = sentNumber ?? existing?.InvoiceNumber;
    if (invoiceNumber === undefined) {
      this.invoiceNumberCounter += 1;
      invoiceNumber = `${this.invoiceNumberPrefix}${String(this.invoiceNumberCounter).padStart(this.invoiceNumberPadding, '0')}`;
    }
    const lineAmountType = normalizeLineAmountType(payload.LineAmountTypes) ?? 'Exclusive';
    const tax = this.calculateTax(
      lineAmountType,
      Array.isArray(payload.LineItems) ? (payload.LineItems as Array<Record<string, unknown>>) : [],
    );
    const invoice: Record<string, unknown> = {
      ...existing,
      ...payload,
      InvoiceID: invoiceId,
      InvoiceNumber: invoiceNumber,
      Status: payload.Status ?? existing?.Status ?? 'DRAFT',
      LineAmountTypes: lineAmountType,
      LineItems: tax.lines.map((line) => ({
        ...line,
        LineItemID: typeof line.LineItemID === 'string' ? line.LineItemID : this.newId('line'),
      })),
      SubTotal: tax.subTotal,
      TotalTax: tax.totalTax,
      Total: tax.total,
      UpdatedDateUTC: this.nextUpdatedAt(),
    };
    data.invoices.set(invoiceId, invoice);
    return invoice;
  }

  /**
   * Model Xero's tax arithmetic on upsert. `NoTax` forces every line to NONE and
   * zero tax; a configured (non-NONE) TaxType is treated as Xero-authoritative
   * and an omitted TaxAmount is calculated from the catalog rate, matching
   * delegated-tax exports where Alga omits tax amounts. An explicit TaxAmount
   * is kept as an override, as Xero does.
   */
  private calculateTax(
    lineAmountType: XeroLineAmountType,
    rawLines: Array<Record<string, unknown>>,
  ): { lines: Array<Record<string, unknown>>; subTotal: number; totalTax: number; total: number } {
    let subTotal = 0;
    let totalTax = 0;
    const lines = rawLines.map((line) => {
      const quantity = toFiniteNumber(line.Quantity) ?? 1;
      const unitAmount = toFiniteNumber(line.UnitAmount) ?? 0;
      const suppliedLineAmount = toFiniteNumber(line.LineAmount);
      const lineAmount = suppliedLineAmount ?? roundMoney(quantity * unitAmount);

      const suppliedTaxType = typeof line.TaxType === 'string' && line.TaxType !== '' ? line.TaxType : undefined;
      if (suppliedTaxType && !(suppliedTaxType in XERO_TAX_TYPE_CATALOG)) {
        const message = `TaxType '${suppliedTaxType}' is not a valid tax type for this organisation`;
        throw new XeroWireError(400, {
          Type: 'ValidationException',
          Title: 'A validation exception occurred',
          Status: 400,
          Detail: message,
          Elements: [{ ValidationErrors: [{ Message: message }] }],
        });
      }

      let taxType: string;
      let taxAmount: number;
      let netAmount: number;
      if (lineAmountType === 'NoTax') {
        taxType = 'NONE';
        taxAmount = 0;
        netAmount = roundMoney(lineAmount);
      } else if (suppliedTaxType && suppliedTaxType !== 'NONE') {
        taxType = suppliedTaxType;
        const rate = XERO_TAX_TYPE_CATALOG[taxType].rate;
        const suppliedTaxAmount = toFiniteNumber(line.TaxAmount);
        if (suppliedTaxAmount !== null) {
          // Xero honours an explicit line TaxAmount as an override of its own
          // calculation; only an omitted amount is calculated from the rate.
          taxAmount = roundMoney(suppliedTaxAmount);
          netAmount = lineAmountType === 'Inclusive'
            ? roundMoney(lineAmount - taxAmount)
            : roundMoney(lineAmount);
        } else if (lineAmountType === 'Inclusive') {
          taxAmount = roundMoney((lineAmount * rate) / (1 + rate));
          netAmount = roundMoney(lineAmount - taxAmount);
        } else {
          netAmount = roundMoney(lineAmount);
          taxAmount = roundMoney(netAmount * rate);
        }
      } else {
        taxType = 'NONE';
        taxAmount = toFiniteNumber(line.TaxAmount) ?? 0;
        netAmount = roundMoney(lineAmount);
      }

      subTotal = roundMoney(subTotal + netAmount);
      totalTax = roundMoney(totalTax + taxAmount);
      return {
        ...line,
        Quantity: quantity,
        UnitAmount: unitAmount,
        LineAmount: lineAmount,
        NetAmount: netAmount,
        TaxType: taxType,
        TaxAmount: taxAmount,
      };
    });

    return { lines, subTotal, totalTax, total: roundMoney(subTotal + totalTax) };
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
   * `If-Modified-Since` + page invoice polling, the surface the real Xero
   * client pages through. Xero caps a page at 100 records; `hasMore` mirrors
   * the client's "a full page means there may be another" contract.
   */
  listChangedInvoices(
    xeroTenantId: string,
    modifiedAfter: string | null,
    page: number,
  ): { invoices: Array<Record<string, unknown>>; hasMore: boolean } {
    const data = this.org(xeroTenantId);
    const sinceMs = modifiedAfter ? Date.parse(modifiedAfter) : Number.NEGATIVE_INFINITY;
    const threshold = Number.isNaN(sinceMs) ? Number.NEGATIVE_INFINITY : sinceMs;
    const matching = [...data.invoices.values()]
      .filter((invoice) => {
        const updated = Date.parse(String(invoice.UpdatedDateUTC));
        return Number.isNaN(updated) ? false : updated > threshold;
      })
      .sort((a, b) => {
        const diff = Date.parse(String(a.UpdatedDateUTC)) - Date.parse(String(b.UpdatedDateUTC));
        return diff !== 0 ? diff : String(a.InvoiceID).localeCompare(String(b.InvoiceID));
      });

    const pageSize = 100;
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const start = (safePage - 1) * pageSize;
    const invoices = matching.slice(start, start + pageSize);
    return { invoices, hasMore: start + invoices.length < matching.length };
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
      const expected = Math.round(quantity * unitAmount * 100) / 100;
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
    return where ? all.filter(parseWhere(where)) : all;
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
      newId: prefix => this.newId(prefix),
      nextUpdatedAt: () => this.nextUpdatedAt(),
      accounts: () => this.accounts(),
      keepsDeletedAllocations: () => this.keepDeletedAllocations,
      calculateNote: payload => {
        this.validateInvoiceLineCatalogRefs(payload);
        this.validateInvoiceLineTotals(payload);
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

  /**
   * Replay the first response for a repeated Idempotency-Key. Errors replay
   * too, and reusing a key for a different request is refused.
   */
  withIdempotency(key: string | undefined, fingerprint: string, run: () => unknown): { status: number; body: unknown } {
    if (key && key.length > 128) throw new XeroWireError(400, { error: 'Idempotency-Key is too long' });
    const saved = key ? this.idempotent.get(key) : undefined;
    if (saved && this.nowMs() - saved.at < IDEMPOTENCY_TTL_MS) {
      if (saved.fingerprint !== fingerprint) {
        throw new XeroWireError(400, { Detail: 'Idempotency key was already used for a different request' });
      }
      return saved;
    }
    let status = 200;
    let body: unknown;
    try {
      body = run();
    } catch (error) {
      if (!(error instanceof XeroWireError)) throw error;
      status = error.status;
      body = error.body;
    }
    if (key) this.idempotent.set(key, { fingerprint, at: this.nowMs(), status, body: structuredClone(body) });
    return { status, body };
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
    const name = typeof payload.Name === 'string' ? payload.Name : '';
    if (!name) {
      throw new XeroWireError(400, { Type: 'ValidationException', Title: 'A validation exception occurred', Status: 400, Detail: 'Contact Name is required' });
    }
    const existing = [...data.contacts.values()].find((contact) => contact.Name === name);
    const contactId = typeof payload.ContactID === 'string' ? payload.ContactID : (existing?.ContactID as string | undefined) ?? this.newId('contact');
    const contact: Record<string, unknown> = {
      ...existing,
      ...payload,
      ContactID: contactId,
      ContactStatus: payload.ContactStatus ?? existing?.ContactStatus ?? 'ACTIVE',
      UpdatedDateUTC: this.env.clock.now().toISOString(),
    };
    data.contacts.set(contactId, contact);
    return contact;
  }

  /** `where` uses the modelled filter subset (see whereClause.ts), e.g. Name=="...". */
  queryContacts(xeroTenantId: string, where?: string): Array<Record<string, unknown>> {
    const all = [...this.org(xeroTenantId).contacts.values()];
    return where ? all.filter(parseWhere(where)) : all;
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
