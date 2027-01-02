import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { EmulatorHost } from '@alga-psa/emulator-host';
import xeroEmulator from '@alga-psa/emulator-xero';
import { XeroAdapter } from '@alga-psa/billing/services';
import { runAccountingSyncCycle } from '@alga-psa/billing/services';
import {
  enqueueEligibleTaxPendingDraftExports,
  enqueueInvoiceAutoExport,
} from '../../../../../packages/billing/src/services/accountingSync/syncProducers';
import { updateAccountingSyncSettings } from '../../../../../packages/billing/src/services/accountingSync/accountingSyncSettings';
import { persistInvoiceCharges } from '../../../../../packages/billing/src/services/invoiceService';

// The per-invoice remediation action checks billing:update; grant it for the test user.
vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasPermission: vi.fn(async () => true),
}));

// This suite owns a disposable database on the workspace Postgres so it never
// touches the application `server` DB. Env must be set before dbConfig loads.
const databaseName = `xero_tax_gate_${process.pid}`;
if (!process.env.CI) {
  // The workspace `.env.localtest` points at a stale host/port. Override it to
  // the workspace Postgres, but let a developer pick another port explicitly.
  const secretsDir = path.resolve(process.cwd(), '..', 'secrets');
  const port = process.env.XERO_TAX_TEST_DB_PORT || '5432';
  process.env.TEST_DB_NAME = databaseName;
  process.env.DB_HOST = '127.0.0.1';
  process.env.DB_PORT = port;
  process.env.TEST_DB_PORT = port;
  process.env.DB_USER_ADMIN = 'postgres';
  process.env.DB_USER_SERVER = 'app_user';
  process.env.DB_PASSWORD_ADMIN = fs.readFileSync(path.join(secretsDir, 'postgres_password'), 'utf8').trim();
  process.env.DB_PASSWORD_SERVER = fs.readFileSync(path.join(secretsDir, 'db_password_server'), 'utf8').trim();
}
process.env.EDITION = 'ee';
process.env.NEXT_PUBLIC_EDITION = 'enterprise';

const TENANT_SECRET = (tenantId: string) => `TENANT_${tenantId}_xero_credentials`;
const REALM = 'xero-conn-tax-gate';
const REGION = 'US-CA';
const UNMAPPED_REGION = 'US-NY';
const XERO_CLIENT_ID = 'xero-tax-gate-app';
const XERO_CLIENT_SECRET = 'xero-tax-gate-secret';
const SCOPE = 'offline_access accounting.invoices accounting.contacts accounting.settings.read';

const { TestContext } = await import('../../../../test-utils/testContext');
const { createMockUser, mockGetCurrentUser, setupCommonMocks } = await import('../../../../test-utils/testMocks');
const { createTestService, createFixedPlanAssignment, ensureDefaultBillingSettings, ensureClientPlanBundlesTable } = await import('../../../../test-utils/billingTestHelpers');
const { ensureDefaultBillingProfile, seedBillingCycle } = await import('../../../../test-utils/billingProfileTestHelpers');
const { BillingEngine } = await import('@alga-psa/billing/services');

const helpers = TestContext.createHelpers();
const HOOK_TIMEOUT = 240_000;

let host: EmulatorHost;
let base: string;
let control: string;
let xeroTenantId: string;
let contactId: string;
let xeroAccessToken: string;
let xeroRefreshToken: string;
let ctx: InstanceType<typeof TestContext>;

async function controlPost(pathname: string, body?: unknown): Promise<any> {
  const response = await fetch(`${control}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return response.json();
}

async function controlState(name: string): Promise<any> {
  return (await (await fetch(`${control}/control/xero/state/${name}`)).json()).result;
}

/** Accounting API responses carry timestamps as `/Date(ms+0000)/`; control results stay ISO. */
const wireDate = (iso: string) => `/Date(${Date.parse(iso)}+0000)/`;

async function mintToken(): Promise<{ accessToken: string; refreshToken: string }> {
  const authorize = new URL(`${base}/identity/connect/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: XERO_CLIENT_ID,
    redirect_uri: 'http://localhost/callback',
    scope: SCOPE,
  }).toString();
  const redirect = await fetch(authorize, { redirect: 'manual' });
  const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!;
  const response = await fetch(`${base}/connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost/callback',
      client_id: XERO_CLIENT_ID,
      client_secret: XERO_CLIENT_SECRET,
    }),
  });
  const tokens = await response.json();
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

function publishXeroConnection(tenantId: string, accessToken: string, refreshToken: string): void {
  process.env[TENANT_SECRET(tenantId)] = JSON.stringify({
    [REALM]: {
      connectionId: REALM,
      xeroTenantId,
      tenantName: 'Tax Gate Org',
      accessToken,
      refreshToken,
      accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      refreshTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      scope: SCOPE,
    },
  });
}

async function seedMappings(serviceId: string, region: string | null): Promise<void> {
  const now = new Date().toISOString();
  const rows: Array<Record<string, unknown>> = [
    {
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'xero',
      alga_entity_type: 'service',
      alga_entity_id: serviceId,
      external_entity_id: 'CONSULT',
      external_realm_id: REALM,
      metadata: { xeroTargetKind: 'item' },
      sync_status: 'synced',
      created_at: now,
      updated_at: now,
    },
    {
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'xero',
      alga_entity_type: 'client',
      alga_entity_id: ctx.clientId,
      external_entity_id: contactId,
      external_realm_id: REALM,
      sync_status: 'synced',
      created_at: now,
      updated_at: now,
    },
  ];
  if (region) {
    rows.push({
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'xero',
      alga_entity_type: 'tax_code',
      alga_entity_id: region,
      external_entity_id: 'OUTPUT',
      external_realm_id: REALM,
      sync_status: 'synced',
      created_at: now,
      updated_at: now,
    });
  }
  await ctx.db('tenant_external_entity_mappings').insert(rows).onConflict().ignore();
}

async function mapTaxRegion(region: string, taxType: string): Promise<void> {
  const now = new Date().toISOString();
  await ctx.db('tenant_external_entity_mappings').insert({
    id: uuidv4(),
    tenant: ctx.tenantId,
    integration_type: 'xero',
    alga_entity_type: 'tax_code',
    alga_entity_id: region,
    external_entity_id: taxType,
    external_realm_id: REALM,
    sync_status: 'synced',
    created_at: now,
    updated_at: now,
  }).onConflict().ignore();
}

/**
 * Generate a delegated draft through the product's own charge persistence
 * (not by writing tax fields), for a null-rate service.
 */
async function generateDelegatedInvoice(options: {
  clientTaxExempt: boolean;
  clientRegion: string;
  mapRegion: boolean;
  charge?: Record<string, unknown>;
}): Promise<{ invoiceId: string; invoiceNumber: string; serviceId: string; serviceName: string }> {
  const now = new Date().toISOString();
  await ctx.db('clients').where({ client_id: ctx.clientId }).update({
    region_code: options.clientRegion,
    is_tax_exempt: options.clientTaxExempt,
    updated_at: now,
  });
  const serviceName = `Generated delegated ${uuidv4().slice(0, 6)}`;
  const serviceId = await createTestService(ctx, {
    service_name: serviceName,
    billing_method: 'fixed',
    default_rate: 5000,
    unit_of_measure: 'unit',
  });
  await ctx.db('service_catalog').where({ service_id: serviceId }).update({ tax_rate_id: null });

  const invoiceId = uuidv4();
  const invoiceNumber = `INV-${uuidv4().slice(0, 8)}`;
  await ctx.db('invoices').insert({
    invoice_id: invoiceId,
    tenant: ctx.tenantId,
    client_id: ctx.clientId,
    invoice_number: invoiceNumber,
    invoice_date: now,
    due_date: now,
    subtotal: 0,
    tax: 0,
    total_amount: 0,
    currency_code: 'USD',
    status: 'draft',
    tax_source: 'pending_external',
    is_manual: false,
    created_at: now,
    updated_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });
  const clientRow = await ctx.db('clients').where({ client_id: ctx.clientId }).first();
  const session = {
    user: {
      id: ctx.user.user_id,
      email: ctx.user.email,
      name: ctx.user.username,
      username: ctx.user.username,
      image: null,
      tenant: ctx.tenantId,
      user_type: 'internal',
    },
    expires: new Date(Date.now() + 86_400_000).toISOString(),
  };
  await persistInvoiceCharges(
    ctx.db,
    invoiceId,
    [{
      type: 'fixed',
      serviceId,
      serviceName: 'Generated delegated line',
      quantity: 1,
      rate: 5000,
      total: 5000,
      tax_amount: 0,
      tax_rate: 0,
      is_taxable: false,
      ...(options.charge ?? {}),
    } as any],
    clientRow,
    session as any,
    ctx.tenantId,
    { requireRecurringServicePeriodLinkage: false },
  );
  await ctx.db('invoices').where({ invoice_id: invoiceId }).update({ subtotal: 5000, total_amount: 5000 });
  await seedMappings(serviceId, options.mapRegion ? options.clientRegion : null);
  return { invoiceId, invoiceNumber, serviceId, serviceName };
}

/**
 * Drive a recurring fixed contract line through the REAL billing engine
 * (`BillingEngine.calculateBilling`) and persist its charges onto a delegated
 * draft with the product's invoice charge persistence. Nothing here sets
 * `non_taxable_explicit`: it must come from the engine's own classification.
 * The service has no internal tax rate; `profileTaxExempt` is the billing
 * profile's explicit exemption (NULL = inherit).
 */
async function generateEngineDelegatedInvoice(options: {
  profileTaxExempt: boolean | null;
  /** Defaults to a delegated draft; `internal` produces an internal-tax invoice. */
  taxSource?: 'pending_external' | 'internal';
  /** Overrides on the client object handed to persistence (e.g. a differing tax_region). */
  clientPatch?: Record<string, unknown>;
}): Promise<{ invoiceId: string; invoiceNumber: string; serviceId: string; engineCharges: any[] }> {
  const now = new Date().toISOString();
  await ctx.db('clients').where({ client_id: ctx.clientId }).update({
    region_code: REGION, is_tax_exempt: false, updated_at: now,
  });
  const fixture = { db: ctx.db, tenantId: ctx.tenantId, clientId: ctx.clientId } as any;
  await ensureDefaultBillingSettings(fixture);
  await ensureClientPlanBundlesTable(fixture);
  const profileId = await ensureDefaultBillingProfile({ db: ctx.db, tenantId: ctx.tenantId }, ctx.clientId);
  await ctx.db('client_billing_profiles')
    .where({ tenant: ctx.tenantId, billing_profile_id: profileId })
    .update({ is_tax_exempt: options.profileTaxExempt });

  const serviceId = await createTestService(ctx, {
    service_name: `Engine delegated ${uuidv4().slice(0, 6)}`,
    billing_method: 'fixed',
    default_rate: 5000,
    unit_of_measure: 'unit',
  });
  await ctx.db('service_catalog').where({ service_id: serviceId }).update({ tax_rate_id: null });
  await createFixedPlanAssignment(ctx, serviceId, {
    planName: 'Engine delegated plan', baseRateCents: 5000, startDate: '2024-12-01', billingTiming: 'arrears',
  });
  const existingCycle = await ctx.db('client_billing_cycles')
    .where({ tenant: ctx.tenantId, client_id: ctx.clientId, period_start_date: '2025-01-01T00:00:00Z' })
    .first('billing_cycle_id');
  const cycleId = existingCycle?.billing_cycle_id ?? uuidv4();
  if (!existingCycle) await seedBillingCycle(ctx.db, ctx.tenantId, {
    billing_cycle_id: cycleId, tenant: ctx.tenantId, client_id: ctx.clientId, billing_cycle: 'monthly',
    effective_date: '2025-01-01T00:00:00Z', period_start_date: '2025-01-01T00:00:00Z',
    period_end_date: '2025-02-01T00:00:00Z', created_at: ctx.db.fn.now(), updated_at: ctx.db.fn.now(),
  });
  const result = await new BillingEngine().calculateBilling(ctx.clientId, '2025-01-01', '2025-02-01', cycleId);
  const engineCharges = result.charges.filter((charge: any) => charge.serviceId === serviceId);
  expect(engineCharges.length).toBeGreaterThan(0);

  const invoiceId = uuidv4();
  const invoiceNumber = `INV-${uuidv4().slice(0, 8)}`;
  await ctx.db('invoices').insert({
    invoice_id: invoiceId, tenant: ctx.tenantId, client_id: ctx.clientId, invoice_number: invoiceNumber,
    invoice_date: now, due_date: now, subtotal: 5000, tax: 0, total_amount: 5000, currency_code: 'USD',
    status: 'draft', tax_source: options.taxSource ?? 'pending_external', is_manual: false, created_at: now,
    updated_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });
  const clientRow = await ctx.db('clients').where({ client_id: ctx.clientId }).first();
  const session = {
    user: { id: ctx.user.user_id, email: ctx.user.email, name: ctx.user.username, username: ctx.user.username,
      image: null, tenant: ctx.tenantId, user_type: 'internal' },
    expires: new Date(Date.now() + 86_400_000).toISOString(),
  };
  await persistInvoiceCharges(ctx.db, invoiceId, engineCharges as any, { ...clientRow, ...(options.clientPatch ?? {}) }, session as any, ctx.tenantId,
    { requireRecurringServicePeriodLinkage: false });
  // One Xero item code backs one Alga service at a time in this fixture.
  await ctx.db('tenant_external_entity_mappings')
    .where({ tenant: ctx.tenantId, integration_type: 'xero', alga_entity_type: 'service', external_entity_id: 'CONSULT' })
    .del();
  await seedMappings(serviceId, REGION);
  return { invoiceId, invoiceNumber, serviceId, engineCharges };
}

async function lastInvoicePost(invoiceNumber: string): Promise<any> {
  const requests = await controlState('received-requests');
  return requests
    .filter((request: any) => request.method === 'POST' && request.path.includes('/Invoices'))
    .reverse()
    .find((request: any) => request.body?.Invoices?.[0]?.InvoiceNumber === invoiceNumber);
}

interface SeedInvoiceOptions {
  taxTreatment: 'taxable' | 'non_taxable' | null;
  region?: string | null;
  clientRegion?: string | null;
  isTaxable?: boolean;
  taxAmount?: number;
  mapRegion?: boolean;
  updatedAt?: string;
}

async function seedDelegatedInvoice(options: SeedInvoiceOptions): Promise<{
  invoiceId: string;
  invoiceNumber: string;
  serviceId: string;
  chargeId: string;
}> {
  const now = new Date().toISOString();
  const clientRegion = options.clientRegion === undefined ? REGION : options.clientRegion;
  await ctx.db('clients').where({ client_id: ctx.clientId }).update({
    region_code: clientRegion,
    is_tax_exempt: false,
    updated_at: now,
  });

  const serviceId = await createTestService(ctx, {
    service_name: `Delegated service ${uuidv4().slice(0, 6)}`,
    billing_method: 'fixed',
    default_rate: 5000,
    unit_of_measure: 'unit',
  });
  // createTestService must leave an unconfigured internal rate for this journey.
  await ctx.db('service_catalog').where({ service_id: serviceId }).update({ tax_rate_id: null });

  const taxRegion = options.region === undefined ? null : options.region;
  await seedMappings(serviceId, options.mapRegion === false ? null : REGION);

  const invoiceId = uuidv4();
  const invoiceNumber = `INV-${uuidv4().slice(0, 8)}`;
  const chargeId = uuidv4();
  await ctx.db('invoices').insert({
    invoice_id: invoiceId,
    tenant: ctx.tenantId,
    client_id: ctx.clientId,
    invoice_number: invoiceNumber,
    invoice_date: now,
    due_date: now,
    subtotal: 5000,
    tax: 0,
    total_amount: 5000,
    currency_code: 'USD',
    status: 'draft',
    tax_source: 'pending_external',
    is_manual: false,
    created_at: now,
    updated_at: options.updatedAt ?? new Date(Date.now() - 10 * 60 * 1000).toISOString(),
  });
  await ctx.db('invoice_charges').insert({
    item_id: chargeId,
    tenant: ctx.tenantId,
    invoice_id: invoiceId,
    service_id: serviceId,
    description: 'Delegated taxable line',
    quantity: 1,
    unit_price: 5000,
    net_amount: 5000,
    tax_amount: options.taxAmount ?? 0,
    total_price: 5000 + (options.taxAmount ?? 0),
    tax_region: taxRegion,
    is_manual: false,
    is_discount: false,
    is_taxable: options.isTaxable ?? false,
    // Tolerate the pre-fix schema so the SYMPTOM journeys can run against base code.
    ...((await ctx.db.schema.hasColumn('invoice_charges', 'tax_treatment'))
      ? { tax_treatment: options.taxTreatment }
      : {}),
    created_at: now,
    updated_at: now,
  });

  return { invoiceId, invoiceNumber, serviceId, chargeId };
}

async function runCycle(): Promise<void> {
  await runAccountingSyncCycle({
    knex: ctx.db,
    tenantId: ctx.tenantId,
    adapterType: 'xero',
    targetRealm: REALM,
    adapter: new XeroAdapter(),
    refreshTokenExpiresAt: null,
  });
}

async function emulatorInvoiceByNumber(invoiceNumber: string): Promise<any | undefined> {
  const invoices = await controlState('invoices');
  return invoices.find(
    (invoice: any) => invoice.xeroTenantId === xeroTenantId && invoice.InvoiceNumber === invoiceNumber,
  );
}

beforeAll(async () => {
  host = new EmulatorHost({ emulators: [xeroEmulator], controlPort: 0, ports: { xero: 0 } });
  const started = await host.start();
  base = `http://127.0.0.1:${started.ports.xero}`;
  control = `http://127.0.0.1:${started.controlPort}`;

  process.env.XERO_CLIENT_ID = XERO_CLIENT_ID;
  process.env.XERO_CLIENT_SECRET = XERO_CLIENT_SECRET;
  process.env.XERO_OAUTH_TOKEN_URL = `${base}/connect/token`;
  process.env.XERO_API_BASE_URL = `${base}/api.xro/2.0`;
  process.env.XERO_CONNECTIONS_URL = `${base}/connections`;
  process.env.XERO_REVOCATION_URL = `${base}/connect/revocation`;

  expect((await controlPost('/control/xero/seed/application', {
    type: 'confidential',
    clientId: XERO_CLIENT_ID,
    clientSecret: XERO_CLIENT_SECRET,
    redirectUris: ['http://localhost/callback'],
  })).ok).toBe(true);
  const org = (await controlPost('/control/xero/seed/organisation', { tenantName: 'Tax Gate Org' })).result;
  xeroTenantId = org.tenantId;
  expect((await controlPost('/control/xero/actions/set-connections', {
    clientId: XERO_CLIENT_ID,
    xeroTenantIds: [xeroTenantId],
  })).ok).toBe(true);
  // One Xero tenant serves every test here, so together they pass 60 calls a minute.
  // The limits have their own emulator tests.
  expect((await controlPost('/control/xero/actions/set-rate-limits', {
    minute: 100_000, day: 1_000_000, appMinute: 1_000_000,
  })).ok).toBe(true);
  ctx = await helpers.beforeAll({
    cleanupTables: [
      'accounting_export_errors',
      'accounting_export_lines',
      'accounting_export_batches',
      'accounting_sync_operations',
      'accounting_sync_cycles',
      'external_tax_imports',
      'tenant_external_entity_mappings',
      'invoice_payments',
      'invoice_charges',
      'invoices',
      'service_catalog',
    ],
  });

  const tokens = await mintToken();
  xeroAccessToken = tokens.accessToken;
  xeroRefreshToken = tokens.refreshToken;
  publishXeroConnection(ctx.tenantId, xeroAccessToken, xeroRefreshToken);

  const createdContact = await fetch(`${base}/api.xro/2.0/Contacts`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${xeroAccessToken}`,
      'xero-tenant-id': xeroTenantId,
    },
    body: JSON.stringify({ Contacts: [{ Name: 'Tax Gate Client' }] }),
  });
  expect(createdContact.status).toBe(200);
  contactId = (await createdContact.json()).Contacts[0].ContactID;
}, HOOK_TIMEOUT);

afterAll(async () => {
  await host?.stop();
  await helpers.afterAll();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  ctx = await helpers.beforeEach();
  const financeUser = createMockUser('internal', {
    user_id: ctx.user.user_id,
    tenant: ctx.tenantId,
    roles: [{ role_id: 'finance-admin-role', tenant: ctx.tenantId, role_name: 'Finance Admin', permissions: [] }],
  });
  setupCommonMocks({
    tenantId: ctx.tenantId,
    userId: financeUser.user_id,
    user: financeUser,
    permissionCheck: () => true,
  });
  mockGetCurrentUser(financeUser);

  const publishModule = await import('server/src/lib/eventBus/publishers');
  vi.spyOn(publishModule, 'publishEvent').mockResolvedValue();

  const dbModule = await import('server/src/lib/db');
  vi.spyOn(dbModule, 'createTenantKnex').mockResolvedValue({ knex: ctx.db, tenant: ctx.tenantId });
  const algaDbModule = await import('@alga-psa/db');
  vi.spyOn(algaDbModule, 'createTenantKnex').mockResolvedValue({ knex: ctx.db, tenant: ctx.tenantId });

  publishXeroConnection(ctx.tenantId, xeroAccessToken, xeroRefreshToken);
  await updateAccountingSyncSettings(ctx.db, ctx.tenantId, { autoSyncEnabled: true, autoSyncStartDate: null });
}, HOOK_TIMEOUT);

afterEach(async () => {
  vi.restoreAllMocks();
  await helpers.afterEach();
}, HOOK_TIMEOUT);

async function exportAndMap(): Promise<{ seeded: Awaited<ReturnType<typeof seedDelegatedInvoice>>; externalId: string }> {
  const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
  await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
  await runCycle();
  const mapping = await ctx.db('tenant_external_entity_mappings')
    .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
    .first();
  expect(mapping).toBeTruthy();
  return { seeded, externalId: mapping.external_entity_id };
}

async function expectDriftWithAmountsIntact(invoiceId: string, before: any): Promise<void> {
  const after = await ctx.db('invoices').where({ invoice_id: invoiceId }).first();
  expect(Number(after.total_amount)).toBe(Number(before.total_amount));
  expect(Number(after.tax)).toBe(Number(before.tax));
  expect(Number(after.subtotal)).toBe(Number(before.subtotal));
  const mapping = await ctx.db('tenant_external_entity_mappings')
    .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: invoiceId })
    .first();
  expect(mapping.sync_status).toBe('drift');
  const refreshes = await ctx.db('external_tax_imports')
    .where({ tenant: ctx.tenantId, invoice_id: invoiceId })
    .whereRaw("(metadata->>'reason') = 'scheduled_tax_only_refresh'");
  expect(refreshes).toHaveLength(0);
}

describe('Xero delegated-tax invoice lifecycle (emulator over the wire)', () => {
  it('T002/T003: a scheduled cycle exports a ready delegated draft with mapped TaxType and imports nonzero tax', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });

    const enqueued = await enqueueEligibleTaxPendingDraftExports(
      ctx.db, ctx.tenantId, 'xero', REALM, { quietPeriodMs: 0 },
    );
    // Second reconciliation overlap must not create a second pending op.
    await enqueueEligibleTaxPendingDraftExports(
      ctx.db, ctx.tenantId, 'xero', REALM, { quietPeriodMs: 0 },
    );
    expect(enqueued).toBe(1);
    const pendingOps = await ctx.db('accounting_sync_operations')
      .where({ tenant: ctx.tenantId, alga_entity_id: seeded.invoiceId, operation: 'export_invoice' });
    expect(pendingOps).toHaveLength(1);

    await runCycle();

    const invoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(invoice.tax_source).toBe('external');
    expect(Number(invoice.tax)).toBeGreaterThan(0);

    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    expect(mapping).toBeTruthy();
    expect(mapping.external_realm_id).toBe(REALM);

    const emulatorInvoice = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    expect(emulatorInvoice).toBeTruthy();
    expect(emulatorInvoice.TotalTax).toBeGreaterThan(0);

    const requests = await controlState('received-requests');
    const post = requests
      .filter((request: any) => request.method === 'POST' && request.path.includes('/Invoices'))
      .reverse()
      .find((request: any) => request.body?.Invoices?.[0]?.InvoiceNumber === seeded.invoiceNumber);
    expect(post).toBeTruthy();
    expect(post.body.Invoices[0].LineAmountTypes).toBe('Exclusive');
    expect(post.body.Invoices[0].LineItems[0].TaxType).toBe('OUTPUT');
    expect(post.body.Invoices[0].LineItems[0].TaxAmount).toBeUndefined();
  }, HOOK_TIMEOUT);

  it('T002: auto-sync off does not enqueue a delegated draft', async () => {
    await updateAccountingSyncSettings(ctx.db, ctx.tenantId, { autoSyncEnabled: false });
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null });
    const enqueued = await enqueueEligibleTaxPendingDraftExports(
      ctx.db, ctx.tenantId, 'xero', REALM, { quietPeriodMs: 0 },
    );
    expect(enqueued).toBe(0);
    const ops = await ctx.db('accounting_sync_operations').where({ tenant: ctx.tenantId, alga_entity_id: seeded.invoiceId });
    expect(ops).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('T004: explicit non-taxable stays zero and unresolved intended-taxable fails without export/import', async () => {
    const nonTaxable = await seedDelegatedInvoice({ taxTreatment: 'non_taxable', region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, nonTaxable.invoiceId);
    await runCycle();
    const exportedNonTaxable = await emulatorInvoiceByNumber(nonTaxable.invoiceNumber);
    expect(exportedNonTaxable).toBeTruthy();
    expect(exportedNonTaxable.TotalTax).toBe(0);
    const nonTaxableMapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: nonTaxable.invoiceId })
      .first();
    expect(nonTaxableMapping).toBeTruthy();
    const nonTaxableInvoice = await ctx.db('invoices').where({ invoice_id: nonTaxable.invoiceId }).first();
    expect(Number(nonTaxableInvoice.tax)).toBe(0);
    expect(nonTaxableInvoice.tax_source).toBe('external');

    const unresolved = await seedDelegatedInvoice({
      taxTreatment: 'taxable',
      region: null,
      clientRegion: UNMAPPED_REGION,
      isTaxable: false,
      mapRegion: false,
    });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, unresolved.invoiceId);
    await runCycle();

    expect(await emulatorInvoiceByNumber(unresolved.invoiceNumber)).toBeUndefined();
    const unresolvedMapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: unresolved.invoiceId })
      .first();
    expect(unresolvedMapping).toBeFalsy();
    const successfulImports = await ctx.db('external_tax_imports')
      .where({ tenant: ctx.tenantId, invoice_id: unresolved.invoiceId, import_status: 'success' });
    expect(successfulImports).toHaveLength(0);
    const op = await ctx.db('accounting_sync_operations')
      .where({ tenant: ctx.tenantId, alga_entity_id: unresolved.invoiceId })
      .first();
    expect(op).toBeTruthy();
    expect(op.status).not.toBe('done');
  }, HOOK_TIMEOUT);

  it('T004b: a generated line exempt only because its service has no internal rate is persisted taxable and fails without a mapping', async () => {
    const now = new Date().toISOString();
    await ctx.db('clients').where({ client_id: ctx.clientId }).update({
      region_code: UNMAPPED_REGION,
      is_tax_exempt: false,
      updated_at: now,
    });
    const serviceId = await createTestService(ctx, {
      service_name: `Generated delegated ${uuidv4().slice(0, 6)}`,
      billing_method: 'fixed',
      default_rate: 5000,
      unit_of_measure: 'unit',
    });
    await ctx.db('service_catalog').where({ service_id: serviceId }).update({ tax_rate_id: null });

    const invoiceId = uuidv4();
    const invoiceNumber = `INV-${uuidv4().slice(0, 8)}`;
    await ctx.db('invoices').insert({
      invoice_id: invoiceId,
      tenant: ctx.tenantId,
      client_id: ctx.clientId,
      invoice_number: invoiceNumber,
      invoice_date: now,
      due_date: now,
      subtotal: 0,
      tax: 0,
      total_amount: 0,
      currency_code: 'USD',
      status: 'draft',
      tax_source: 'pending_external',
      is_manual: false,
      created_at: now,
      updated_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });

    const clientRow = await ctx.db('clients').where({ client_id: ctx.clientId }).first();
    const session = {
      user: {
        id: ctx.user.user_id,
        email: ctx.user.email,
        name: ctx.user.username,
        username: ctx.user.username,
        image: null,
        tenant: ctx.tenantId,
        user_type: 'internal',
      },
      expires: new Date(Date.now() + 86_400_000).toISOString(),
    };
    await persistInvoiceCharges(
      ctx.db,
      invoiceId,
      [{
        type: 'fixed',
        serviceId,
        serviceName: 'Generated delegated line',
        quantity: 1,
        rate: 5000,
        total: 5000,
        tax_amount: 0,
        tax_rate: 0,
        is_taxable: false,
      } as any],
      clientRow,
      session as any,
      ctx.tenantId,
      { requireRecurringServicePeriodLinkage: false },
    );

    const persistedCharge = await ctx.db('invoice_charges')
      .where({ invoice_id: invoiceId })
      .first();
    // The client is not tax exempt and nothing marks the line non-taxable: the
    // engine's is_taxable=false only reflects the missing internal rate, which
    // is "unconfigured" (provider decides), not an exemption. A real exemption
    // is covered by the T004c test below.
    expect(persistedCharge.tax_treatment).toBe('taxable');
    expect(persistedCharge.is_taxable).toBe(true);
    expect(persistedCharge.tax_region).toBe(UNMAPPED_REGION);
    await ctx.db('invoices').where({ invoice_id: invoiceId }).update({ subtotal: 5000, total_amount: 5000 });

    await seedMappings(serviceId, null);
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, invoiceId);
    await runCycle();

    expect(await emulatorInvoiceByNumber(invoiceNumber)).toBeUndefined();
    const successfulImports = await ctx.db('external_tax_imports')
      .where({ tenant: ctx.tenantId, invoice_id: invoiceId, import_status: 'success' });
    expect(successfulImports).toHaveLength(0);
  }, HOOK_TIMEOUT);


  it('T004c: a deliberately exempt generated delegated charge is stored non_taxable, exports with TaxType NONE and carries zero tax', async () => {
    // Real exemption: the client is tax exempt, even though its region is mapped.
    const exemptClient = await generateDelegatedInvoice({ clientTaxExempt: true, clientRegion: REGION, mapRegion: true });
    const exemptCharge = await ctx.db('invoice_charges').where({ invoice_id: exemptClient.invoiceId }).first();
    expect(exemptCharge.tax_treatment).toBe('non_taxable');
    expect(exemptCharge.is_taxable).toBe(false);
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, exemptClient.invoiceId);
    await runCycle();
    const exemptPost = await lastInvoicePost(exemptClient.invoiceNumber);
    expect(exemptPost.body.Invoices[0].LineItems[0].TaxType).toBe('NONE');
    expect((await emulatorInvoiceByNumber(exemptClient.invoiceNumber)).TotalTax).toBe(0);
    const exemptInvoice = await ctx.db('invoices').where({ invoice_id: exemptClient.invoiceId }).first();
    expect(Number(exemptInvoice.tax)).toBe(0);

  }, HOOK_TIMEOUT);

  it('T004e: a generated delegated charge explicitly configured non-taxable stays non_taxable and exports as NONE', async () => {
    const explicit = await generateDelegatedInvoice({
      clientTaxExempt: false, clientRegion: REGION, mapRegion: true, charge: { non_taxable_explicit: true },
    });
    const explicitCharge = await ctx.db('invoice_charges').where({ invoice_id: explicit.invoiceId }).first();
    expect(explicitCharge.tax_treatment).toBe('non_taxable');
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, explicit.invoiceId);
    await runCycle();
    expect((await lastInvoicePost(explicit.invoiceNumber)).body.Invoices[0].LineItems[0].TaxType).toBe('NONE');
    expect((await emulatorInvoiceByNumber(explicit.invoiceNumber)).TotalTax).toBe(0);
  }, HOOK_TIMEOUT);

  it('T004f: a recurring fixed charge from the real billing engine keeps its tax intent: profile-exempt is non_taxable/NONE, merely rate-less is taxable', async () => {
    // Deliberately exempt by configuration: the billing profile is explicitly tax exempt.
    const exempt = await generateEngineDelegatedInvoice({ profileTaxExempt: true });
    expect(exempt.engineCharges.every((charge: any) => charge.non_taxable_explicit === true)).toBe(true);
    const exemptRow = await ctx.db('invoice_charges').where({ invoice_id: exempt.invoiceId }).first();
    expect(exemptRow.tax_treatment).toBe('non_taxable');
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, exempt.invoiceId);
    await runCycle();
    expect((await lastInvoicePost(exempt.invoiceNumber)).body.Invoices[0].LineItems[0].TaxType).toBe('NONE');
    expect((await emulatorInvoiceByNumber(exempt.invoiceNumber)).TotalTax).toBe(0);

    // Same path, same rate-less service, profile not exempt: unconfigured, so taxable.
    const plain = await generateEngineDelegatedInvoice({ profileTaxExempt: null });
    expect(plain.engineCharges.some((charge: any) => charge.non_taxable_explicit)).toBe(false);
    const plainRow = await ctx.db('invoice_charges').where({ invoice_id: plain.invoiceId }).first();
    expect(plainRow.tax_treatment).toBe('taxable');
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, plain.invoiceId);
    await runCycle();
    const plainPost = await lastInvoicePost(plain.invoiceNumber);
    expect(plainPost.body.Invoices[0].LineItems[0].TaxType).toBe('OUTPUT');
    expect((await emulatorInvoiceByNumber(plain.invoiceNumber)).TotalTax).toBeGreaterThan(0);
  }, HOOK_TIMEOUT);

  it('T004d: a legacy line (NULL treatment, is_taxable=false) is not taxed by ordinary export even when its region is mapped', async () => {
    const legacy = await seedDelegatedInvoice({ taxTreatment: null, region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, legacy.invoiceId);
    await runCycle();
    const post = await lastInvoicePost(legacy.invoiceNumber);
    expect(post.body.Invoices[0].LineItems[0].TaxType).toBe('NONE');
    expect((await emulatorInvoiceByNumber(legacy.invoiceNumber)).TotalTax).toBe(0);
    const invoice = await ctx.db('invoices').where({ invoice_id: legacy.invoiceId }).first();
    expect(Number(invoice.tax)).toBe(0);
    const charge = await ctx.db('invoice_charges').where({ item_id: legacy.chargeId }).first();
    expect(charge.tax_treatment).toBeNull();
  }, HOOK_TIMEOUT);

  it('T005c: after a tax-only refresh the baseline is in major units, so a later total-neutral Xero bump is neither drift nor a new import', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();
    const loadMapping = () => ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    const externalId = (await loadMapping()).external_entity_id;

    expect((await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: externalId, xeroTenantId, lineTaxTypes: ['OUTPUT2'],
    })).ok).toBe(true);
    await runCycle();
    const xeroInvoice = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    const refreshed = await loadMapping();
    expect(refreshed.sync_status).toBe('synced');
    expect(Number(refreshed.metadata.exported_total)).toBe(xeroInvoice.Total);
    expect(xeroInvoice.Total).toBe(52.5);

    const importsBefore = await ctx.db('external_tax_imports').where({ tenant: ctx.tenantId, invoice_id: seeded.invoiceId });

    // Total-neutral out-of-band change: same tax type, only the token advances.
    const bumped = await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: externalId, xeroTenantId, lineTaxTypes: ['OUTPUT2'],
    });
    expect(bumped.ok).toBe(true);
    expect(bumped.result.Total).toBe(52.5);
    await runCycle();
    await runCycle();

    const after = await loadMapping();
    expect(after.sync_status).toBe('synced');
    expect(after.metadata.sync_token).toBe(wireDate(bumped.result.UpdatedDateUTC));
    expect(Number(after.metadata.exported_total)).toBe(52.5);
    const importsAfter = await ctx.db('external_tax_imports').where({ tenant: ctx.tenantId, invoice_id: seeded.invoiceId });
    expect(importsAfter).toHaveLength(importsBefore.length);
    const invoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(Number(invoice.total_amount)).toBe(5250);
  }, HOOK_TIMEOUT);

  // Was mapped to AVALARA, which Xero documents as not working for API imports
  // (https://developer.xero.com/documentation/api/accounting/taxrates).
  it('T009: a region mapped DEFAULT→OUTPUT exports a draft that is not NoTax and imports nonzero tax', async () => {
    const seeded = await seedDelegatedInvoice({
      taxTreatment: 'taxable', region: null, clientRegion: 'DEFAULT', isTaxable: false, mapRegion: false,
    });
    await mapTaxRegion('DEFAULT', 'OUTPUT');
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();

    const post = await lastInvoicePost(seeded.invoiceNumber);
    expect(post.body.Invoices[0].LineAmountTypes).not.toBe('NoTax');
    expect(post.body.Invoices[0].LineItems[0].TaxType).toBe('OUTPUT');
    expect(post.body.Invoices[0].LineItems[0].TaxAmount).toBeUndefined();
    const xeroInvoice = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    expect(xeroInvoice.LineItems[0].TaxType).toBe('OUTPUT');
    expect(xeroInvoice.TotalTax).toBe(4.13); // 8.25% of $50.00
    const invoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(invoice.tax_source).toBe('external');
    expect(Number(invoice.tax)).toBe(413);
  }, HOOK_TIMEOUT);

  it('T010: one failed scheduled export is stored and surfaced as failed, naming invoice, line, service name and region', async () => {
    const unresolved = await seedDelegatedInvoice({
      taxTreatment: 'taxable', region: null, clientRegion: UNMAPPED_REGION, isTaxable: false, mapRegion: false,
    });
    // No manual enqueue and no Sync click: the scheduled cycle alone queues and attempts it.
    await runCycle();

    const op = await ctx.db('accounting_sync_operations')
      .where({ tenant: ctx.tenantId, alga_entity_id: unresolved.invoiceId, operation: 'export_invoice' })
      .first();
    expect(op.attempts).toBe(1);
    expect(op.last_error).toContain(unresolved.invoiceNumber);
    expect(op.last_error).toContain('Delegated taxable line');
    expect(op.last_error).toContain(UNMAPPED_REGION);
    const serviceRow = await ctx.db('service_catalog').where({ service_id: unresolved.serviceId }).first();
    expect(op.last_error).toContain(serviceRow.service_name);
    expect(op.last_error).not.toContain(unresolved.serviceId);

    const { getInvoiceSyncStatuses } = await import('../../../../../packages/billing/src/actions/accountingSyncActions');
    const statuses = await getInvoiceSyncStatuses([unresolved.invoiceId]);
    const status = (statuses as any)[unresolved.invoiceId];
    expect(status.state).toBe('error');
    expect(status.error).toBe(op.last_error);
    expect(status.errorCode).toBe('missing_tax_mapping');
    expect(status.unmappedTaxRegions).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: UNMAPPED_REGION })])
    );

    // Pre-export validation persisted accounting_export_errors surviving rollback before any Xero write.
    expect(await emulatorInvoiceByNumber(unresolved.invoiceNumber)).toBeUndefined();
    const persistedErrors = await ctx.db('accounting_export_errors as err')
      .join('accounting_export_lines as line', function joinLine() {
        this.on('err.line_id', '=', 'line.line_id').andOn('err.tenant', '=', 'line.tenant');
      })
      .where({
        'err.tenant': ctx.tenantId,
        'line.document_id': unresolved.invoiceId,
        'err.code': 'missing_tax_mapping'
      })
      .select('err.*');
    expect(persistedErrors.length).toBeGreaterThanOrEqual(1);
    expect(persistedErrors[0].metadata).toEqual(
      expect.objectContaining({
        adapter_type: 'xero',
        invoice_id: unresolved.invoiceId,
        invoice_number: unresolved.invoiceNumber,
        tax_region: UNMAPPED_REGION
      })
    );
  }, HOOK_TIMEOUT);

  it('T010b: mapping a previously unmapped active region clears validation blockers for both draft delegated and finalized Xero exports', async () => {
    const now = new Date().toISOString();
    await ctx.db('tax_regions')
      .insert([
        { tenant: ctx.tenantId, region_code: 'DEFAULT', region_name: 'Default', is_active: true },
        { tenant: ctx.tenantId, region_code: UNMAPPED_REGION, region_name: 'Oregon', is_active: true }
      ])
      .onConflict(['tenant', 'region_code'])
      .merge({ region_name: ctx.db.raw('EXCLUDED.region_name'), is_active: true });

    // Seed DEFAULT mapped, while UNMAPPED_REGION stays unmapped.
    await ctx.db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'xero',
      alga_entity_type: 'tax_code',
      alga_entity_id: 'DEFAULT',
      external_entity_id: 'OUTPUT',
      external_realm_id: REALM,
      sync_status: 'synced',
      created_at: now,
      updated_at: now,
    });

    // 1) Draft delegated invoice referencing UNMAPPED_REGION
    const draftInv = await seedDelegatedInvoice({
      taxTreatment: 'taxable',
      region: null,
      clientRegion: UNMAPPED_REGION,
      isTaxable: false,
      mapRegion: false,
    });

    // 2) Finalized internal-tax invoice referencing UNMAPPED_REGION on the charge
    const finalizedId = uuidv4();
    const finalizedNumber = `INV-FIN-${uuidv4().slice(0, 6)}`;
    await ctx.db('invoices').insert({
      invoice_id: finalizedId,
      tenant: ctx.tenantId,
      client_id: ctx.clientId,
      invoice_number: finalizedNumber,
      invoice_date: now,
      due_date: now,
      subtotal: 5000,
      tax: 0,
      total_amount: 5000,
      currency_code: 'USD',
      status: 'finalized',
      tax_source: 'internal',
      is_manual: false,
      created_at: now,
      updated_at: now,
    });
    await ctx.db('invoice_charges').insert({
      item_id: uuidv4(),
      tenant: ctx.tenantId,
      invoice_id: finalizedId,
      service_id: draftInv.serviceId,
      description: 'Finalized taxable line',
      quantity: 1,
      unit_price: 5000,
      net_amount: 5000,
      tax_amount: 0,
      total_price: 5000,
      tax_region: UNMAPPED_REGION,
      is_manual: false,
      is_discount: false,
      is_taxable: true,
      created_at: now,
      updated_at: now,
    });

    const { SyncOperationsRepository } = await import('../../../../../packages/billing/src/services/accountingSync/syncOperationsRepository');
    await new SyncOperationsRepository(ctx.db).enqueue({
      tenant: ctx.tenantId,
      adapterType: 'xero',
      targetRealm: REALM,
      operation: 'export_invoice',
      algaEntityType: 'invoice',
      algaEntityId: finalizedId,
      payload: {},
    });

    await runCycle();

    // Neither invoice should have been written to Xero.
    expect(await emulatorInvoiceByNumber(draftInv.invoiceNumber)).toBeUndefined();
    expect(await emulatorInvoiceByNumber(finalizedNumber)).toBeUndefined();

    const { getInvoiceSyncStatuses } = await import('../../../../../packages/billing/src/actions/accountingSyncActions');
    const beforeStatuses = (await getInvoiceSyncStatuses([draftInv.invoiceId, finalizedId])) as any;
    expect(beforeStatuses[draftInv.invoiceId]).toEqual(expect.objectContaining({
      state: 'error',
      errorCode: 'missing_tax_mapping',
      error: expect.stringContaining(`Oregon (${UNMAPPED_REGION})`),
      unmappedTaxRegions: [{ code: UNMAPPED_REGION, name: 'Oregon' }],
    }));
    expect(beforeStatuses[finalizedId]).toEqual(expect.objectContaining({
      state: 'error',
      errorCode: 'missing_tax_mapping',
      error: expect.stringContaining(`Oregon (${UNMAPPED_REGION})`),
      unmappedTaxRegions: [{ code: UNMAPPED_REGION, name: 'Oregon' }],
    }));

    // Map the missing region and run the next cycle -> both draft and finalized exports succeed.
    await ctx.db('tenant_external_entity_mappings').insert({
      id: uuidv4(),
      tenant: ctx.tenantId,
      integration_type: 'xero',
      alga_entity_type: 'tax_code',
      alga_entity_id: UNMAPPED_REGION,
      external_entity_id: 'OUTPUT2',
      external_realm_id: REALM,
      sync_status: 'synced',
      created_at: now,
      updated_at: now,
    });

    await runCycle();

    expect(await emulatorInvoiceByNumber(draftInv.invoiceNumber)).toBeTruthy();
    expect(await emulatorInvoiceByNumber(finalizedNumber)).toBeTruthy();

    const afterStatuses = (await getInvoiceSyncStatuses([draftInv.invoiceId, finalizedId])) as any;
    expect(afterStatuses[draftInv.invoiceId].state).toBe('synced');
    expect(afterStatuses[finalizedId].state).toBe('synced');
  }, HOOK_TIMEOUT);

  it('T005: a later tax-only Xero edit imports exactly once across overlapping polls', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();

    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    const edited = await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: mapping.external_entity_id,
      xeroTenantId,
      lineTaxTypes: ['OUTPUT2'],
    });
    expect(edited.ok).toBe(true);

    await runCycle();
    await runCycle();

    const invoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    // 5% of $50.00 = $2.50
    expect(Number(invoice.tax)).toBe(250);
    expect(Number(invoice.total_amount)).toBe(5250);

    const refreshes = await ctx.db('external_tax_imports')
      .where({ tenant: ctx.tenantId, invoice_id: seeded.invoiceId })
      .whereRaw("(metadata->>'reason') = 'scheduled_tax_only_refresh'");
    expect(refreshes).toHaveLength(1);

    const refreshedMapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    expect(refreshedMapping.sync_status).toBe('synced');
    expect(refreshedMapping.metadata.sync_token).toBe(wireDate(edited.result.UpdatedDateUTC));
  }, HOOK_TIMEOUT);

  it('T006: a material Xero edit stays drift and leaves Alga amounts intact', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();

    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    const invoiceBefore = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();

    const edited = await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: mapping.external_entity_id,
      xeroTenantId,
      lineAmounts: [6000],
    });
    expect(edited.ok).toBe(true);

    await runCycle();

    const invoiceAfter = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(Number(invoiceAfter.total_amount)).toBe(Number(invoiceBefore.total_amount));
    const mappingAfter = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    expect(mappingAfter.sync_status).toBe('drift');
  }, HOOK_TIMEOUT);

  it('T002: cutoff date, blocked status, missing connection and an in-progress edit do not enqueue', async () => {
    // Cutoff in the future: the draft's own document date is before go-live.
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    await updateAccountingSyncSettings(ctx.db, ctx.tenantId, { autoSyncEnabled: true, autoSyncStartDate: tomorrow });
    const preCutoff = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null });
    expect(await enqueueEligibleTaxPendingDraftExports(ctx.db, ctx.tenantId, 'xero', REALM, { quietPeriodMs: 0 })).toBe(0);
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, preCutoff.invoiceId, { trigger: 'tax_pending' });
    expect(await ctx.db('accounting_sync_operations').where({ tenant: ctx.tenantId, alga_entity_id: preCutoff.invoiceId })).toHaveLength(0);
    await updateAccountingSyncSettings(ctx.db, ctx.tenantId, { autoSyncEnabled: true, autoSyncStartDate: null });

    // Blocked statuses (cancelled / paid) never auto-export from a delegated-tax
    // event or the schedule. (The finalize trigger is main's rule; see T051.)
    for (const status of ['cancelled', 'paid']) {
      const blocked = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null });
      await ctx.db('invoices').where({ invoice_id: blocked.invoiceId }).update({ status });
      await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, blocked.invoiceId, { trigger: 'tax_pending' });
      expect(
        await ctx.db('accounting_sync_operations').where({ tenant: ctx.tenantId, alga_entity_id: blocked.invoiceId }),
        `status ${status}`,
      ).toHaveLength(0);
    }

    // A draft touched moments ago is still being edited: scheduled reconciliation waits.
    // (The earlier pre-cutoff draft became eligible when the cutoff was cleared.)
    const editing = await seedDelegatedInvoice({
      taxTreatment: 'taxable', region: null, updatedAt: new Date().toISOString(),
    });
    expect(await enqueueEligibleTaxPendingDraftExports(ctx.db, ctx.tenantId, 'xero', REALM)).toBe(1);
    expect(await ctx.db('accounting_sync_operations').where({ tenant: ctx.tenantId, alga_entity_id: editing.invoiceId })).toHaveLength(0);
    expect(await ctx.db('accounting_sync_operations').where({ tenant: ctx.tenantId, alga_entity_id: preCutoff.invoiceId })).toHaveLength(1);

    // No connected provider/realm: the event-time enqueue does nothing.
    const previousSecret = process.env[TENANT_SECRET(ctx.tenantId)];
    delete process.env[TENANT_SECRET(ctx.tenantId)];
    try {
      const disconnected = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null });
      await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, disconnected.invoiceId, { trigger: 'tax_pending' });
      expect(await ctx.db('accounting_sync_operations').where({ tenant: ctx.tenantId, alga_entity_id: disconnected.invoiceId })).toHaveLength(0);
    } finally {
      if (previousSecret !== undefined) process.env[TENANT_SECRET(ctx.tenantId)] = previousSecret;
    }
  }, HOOK_TIMEOUT);

  it('T006: a Xero document-number edit stays drift and leaves Alga amounts intact', async () => {
    const { seeded, externalId } = await exportAndMap();
    const before = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect((await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: externalId, xeroTenantId, invoiceNumber: `${seeded.invoiceNumber}-X`,
    })).ok).toBe(true);
    await runCycle();
    await expectDriftWithAmountsIntact(seeded.invoiceId, before);
    const after = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(after.invoice_number).toBe(seeded.invoiceNumber);
  }, HOOK_TIMEOUT);

  it('T006: a Xero line added stays drift and leaves Alga amounts intact', async () => {
    const added = await exportAndMap();
    const addedBefore = await ctx.db('invoices').where({ invoice_id: added.seeded.invoiceId }).first();
    expect((await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: added.externalId, xeroTenantId, addLines: [{ amount: 1000, description: 'Extra in Xero', taxType: 'OUTPUT' }],
    })).ok).toBe(true);
    await runCycle();
    await expectDriftWithAmountsIntact(added.seeded.invoiceId, addedBefore);
    expect(await ctx.db('invoice_charges').where({ invoice_id: added.seeded.invoiceId })).toHaveLength(1);
  }, HOOK_TIMEOUT);

  it('T006: a Xero line removed/replaced stays drift and leaves Alga amounts intact', async () => {
    const removed = await exportAndMap();
    const removedBefore = await ctx.db('invoices').where({ invoice_id: removed.seeded.invoiceId }).first();
    expect((await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: removed.externalId, xeroTenantId, removeLineIndexes: [0], addLines: [{ amount: 5000, description: 'Replacement' }],
    })).ok).toBe(true);
    await runCycle();
    await expectDriftWithAmountsIntact(removed.seeded.invoiceId, removedBefore);
    const surviving = await ctx.db('invoice_charges').where({ invoice_id: removed.seeded.invoiceId });
    expect(surviving).toHaveLength(1);
    expect(surviving[0].item_id).toBe(removed.seeded.chargeId);
  }, HOOK_TIMEOUT);

  for (const guard of ['credit', 'payment'] as const) {
    it(`T005b: tax-only refresh is refused (drift) once ${guard === 'credit' ? 'credit is applied' : 'a payment is recorded'}`, async () => {
      const { seeded, externalId } = await exportAndMap();
      if (guard === 'credit') {
        await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).update({ credit_applied: 100 });
      } else {
        await ctx.db('invoice_payments').insert({
          payment_id: uuidv4(), tenant: ctx.tenantId, invoice_id: seeded.invoiceId,
          amount: 100, payment_method: 'check', status: 'completed',
        });
      }
      const before = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
      expect((await controlPost('/control/xero/actions/edit-invoice-tax', {
        invoiceId: externalId, xeroTenantId, lineTaxTypes: ['OUTPUT2'],
      })).ok).toBe(true);
      await runCycle();
      await expectDriftWithAmountsIntact(seeded.invoiceId, before);
      const mapping = await ctx.db('tenant_external_entity_mappings')
        .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId }).first();
      expect(mapping.metadata.tax_refresh_refused_reason).toBe(guard === 'credit' ? 'credit_applied' : 'payments_recorded');
    }, HOOK_TIMEOUT);
  }

  // ---------------------------------------------------------------------------
  // SYMPTOM journeys: each asserts the *correct* behaviour on the emulator's
  // HTTP surface and so fails against the pre-fix code (base 05be66cea5) and
  // passes now. They use only schema/APIs present on both sides, so the same
  // file can be run against a scratch checkout of the base for evidence.
  // ---------------------------------------------------------------------------
  it('SYMPTOM-1: a scheduled cycle exports a ready tax-pending draft without Sync Now', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    await runCycle(); // no manual enqueue: the scheduled cycle alone must pick it up
    const ops = await ctx.db('accounting_sync_operations')
      .where({ tenant: ctx.tenantId, alga_entity_id: seeded.invoiceId });
    expect(ops.length, 'a scheduled cycle should have queued an export op').toBe(1);
    expect(await emulatorInvoiceByNumber(seeded.invoiceNumber), 'Xero should hold the exported draft').toBeTruthy();
  }, HOOK_TIMEOUT);

  it('SYMPTOM-2: a manually exported delegated draft is not sent as NoTax and imports nonzero tax', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    const { SyncOperationsRepository } = await import(
      '../../../../../packages/billing/src/services/accountingSync/syncOperationsRepository'
    );
    await new SyncOperationsRepository(ctx.db).enqueue({
      tenant: ctx.tenantId, adapterType: 'xero', targetRealm: REALM,
      operation: 'export_invoice', algaEntityType: 'invoice', algaEntityId: seeded.invoiceId,
    });
    await runCycle();
    const requests = await controlState('received-requests');
    const post = requests
      .filter((request: any) => request.method === 'POST' && request.path.includes('/Invoices'))
      .reverse()
      .find((request: any) => request.body?.Invoices?.[0]?.InvoiceNumber === seeded.invoiceNumber);
    expect(post, 'the export request should have reached Xero').toBeTruthy();
    expect(post.body.Invoices[0].LineAmountTypes, 'LineAmountTypes').not.toBe('NoTax');
    expect(post.body.Invoices[0].LineItems[0].TaxType, 'TaxType').not.toBe('NONE');
    expect(post.body.Invoices[0].LineItems[0].TaxType, 'TaxType').toBeTruthy();
    const invoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(Number(invoice.tax), 'imported tax').toBeGreaterThan(0);
  }, HOOK_TIMEOUT);

  it('SYMPTOM-3: a tax-only Xero edit refreshes Alga tax instead of becoming drift', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    const { SyncOperationsRepository } = await import(
      '../../../../../packages/billing/src/services/accountingSync/syncOperationsRepository'
    );
    await new SyncOperationsRepository(ctx.db).enqueue({
      tenant: ctx.tenantId, adapterType: 'xero', targetRealm: REALM,
      operation: 'export_invoice', algaEntityType: 'invoice', algaEntityId: seeded.invoiceId,
    });
    await runCycle();
    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    expect(mapping).toBeTruthy();
    // A Xero user sets a 5% tax type on the line (Exclusive so Xero calculates it).
    expect((await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: mapping.external_entity_id, xeroTenantId, lineAmountType: 'Exclusive', lineTaxTypes: ['OUTPUT2'],
    })).ok).toBe(true);
    await runCycle();
    await runCycle();
    const invoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    const after = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    expect(after.sync_status, 'a tax-only edit must not be drift').not.toBe('drift');
    expect(Number(invoice.tax), 'Alga tax follows Xero').toBe(250);
  }, HOOK_TIMEOUT);

  it('F020: legacy NULL-treatment zero-tax draft is repaired with product actions only: same Xero draft, nonzero tax, exactly one write', async () => {
    // Production legacy state: tax_treatment NULL, is_taxable=false, exported
    // as NoTax, imported at zero, tax source moved to external.
    const seeded = await seedDelegatedInvoice({ taxTreatment: null, region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();
    const zeroInvoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(zeroInvoice.tax_source).toBe('external');
    expect(Number(zeroInvoice.tax)).toBe(0);
    const before = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    expect(before.TotalTax).toBe(0);
    const requestsBefore = (await controlState('received-requests')).length;

    // Repair, for this one draft, through product actions only: mark the legacy
    // lines taxable, then switch the invoice back to accounting-system tax.
    const { markLegacyInvoiceLinesTaxable, updateInvoiceTaxSource } = await import(
      '../../../../../packages/billing/src/actions/taxSourceActions'
    );
    const marked = await markLegacyInvoiceLinesTaxable(seeded.invoiceId, [seeded.chargeId]);
    expect(marked, JSON.stringify(marked)).toMatchObject({ success: true, linesUpdated: 1 });
    const switched = await updateInvoiceTaxSource(seeded.invoiceId, 'pending_external');
    expect(switched, JSON.stringify(switched)).toMatchObject({ success: true });
    await runCycle();

    const after = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    expect(after.InvoiceID).toBe(before.InvoiceID);
    expect(after.TotalTax).toBeGreaterThan(0);
    const invoices = (await controlState('invoices')).filter(
      (invoice: any) => invoice.xeroTenantId === xeroTenantId && invoice.InvoiceNumber === seeded.invoiceNumber,
    );
    expect(invoices).toHaveLength(1);
    const repaired = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(repaired.tax_source).toBe('external');
    expect(Number(repaired.tax)).toBeGreaterThan(0);

    // Exactly one write reached Xero, for this invoice only: no bulk path.
    const writes = (await controlState('received-requests'))
      .slice(requestsBefore)
      .filter((request: any) => request.method !== 'GET' && request.path.includes('/Invoices'));
    expect(writes).toHaveLength(1);
    expect(writes[0].path + JSON.stringify(writes[0].body)).toContain(before.InvoiceID);
  }, HOOK_TIMEOUT);

  it('F020b: the legacy-line repair action refuses a non-draft invoice', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: null, region: null, isTaxable: false });
    await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).update({ status: 'sent' });
    const { markLegacyInvoiceLinesTaxable } = await import('../../../../../packages/billing/src/actions/taxSourceActions');
    const result = await markLegacyInvoiceLinesTaxable(seeded.invoiceId, [seeded.chargeId]);
    expect(result).toMatchObject({ success: false });
    const charge = await ctx.db('invoice_charges').where({ item_id: seeded.chargeId }).first();
    expect(charge.tax_treatment).toBeNull();
    expect(charge.is_taxable).toBe(false);
  }, HOOK_TIMEOUT);

  it('F020c: repair targets only the confirmed legacy line; the exempt line stays exempt and the Xero invoice is the same document', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: null, region: null, isTaxable: false });
    // Second legacy line on the same draft and service: the operator knows this one is genuinely exempt (same stored shape).
    const exemptChargeId = uuidv4();
    const now = new Date().toISOString();
    await ctx.db('invoice_charges').insert({
      item_id: exemptChargeId, tenant: ctx.tenantId, invoice_id: seeded.invoiceId, service_id: seeded.serviceId,
      description: 'Genuinely exempt legacy line', quantity: 1, unit_price: 5000, net_amount: 5000, tax_amount: 0,
      total_price: 5000, tax_region: null, is_manual: false, is_discount: false, is_taxable: false,
      tax_treatment: null, created_at: now, updated_at: now,
    });
    await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).update({ subtotal: 10000, total_amount: 10000 });

    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();
    const first = await lastInvoicePost(seeded.invoiceNumber);
    expect(first.body.Invoices[0].LineItems.map((line: any) => line.TaxType)).toEqual(['NONE', 'NONE']);
    const before = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    expect(before.TotalTax).toBe(0);

    const { markLegacyInvoiceLinesTaxable, updateInvoiceTaxSource } = await import(
      '../../../../../packages/billing/src/actions/taxSourceActions'
    );
    // Guard rails: empty list and an unrelated ID are rejected and change nothing.
    expect(await markLegacyInvoiceLinesTaxable(seeded.invoiceId, [])).toMatchObject({ success: false });
    const bogus = await markLegacyInvoiceLinesTaxable(seeded.invoiceId, [seeded.chargeId, uuidv4()]);
    expect(bogus).toMatchObject({ success: false });
    expect((await ctx.db('invoice_charges').where({ item_id: seeded.chargeId }).first()).tax_treatment).toBeNull();

    expect(await markLegacyInvoiceLinesTaxable(seeded.invoiceId, [seeded.chargeId]))
      .toMatchObject({ success: true, linesUpdated: 1 });
    expect(await updateInvoiceTaxSource(seeded.invoiceId, 'pending_external')).toMatchObject({ success: true });
    await runCycle();

    // The update is addressed by InvoiceID, so find it by that rather than by number.
    const second = (await controlState('received-requests'))
      .filter((request: any) => request.method !== 'GET' && request.path.includes('/Invoices'))
      .reverse()
      .find((request: any) => (request.path + JSON.stringify(request.body)).includes(before.InvoiceID));
    const byDescription = (line: any) => line.Description;
    const lines = second.body.Invoices[0].LineItems;
    const repairedLine = lines.find((line: any) => byDescription(line) === 'Delegated taxable line');
    const exemptLine = lines.find((line: any) => byDescription(line) === 'Genuinely exempt legacy line');
    expect(repairedLine.TaxType).not.toBe('NONE');
    expect(exemptLine.TaxType).toBe('NONE');
    const after = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    expect(after.InvoiceID).toBe(before.InvoiceID);
    const xeroLines = after.LineItems;
    const xeroRepaired = xeroLines.find((line: any) => line.Description === 'Delegated taxable line');
    const xeroExempt = xeroLines.find((line: any) => line.Description === 'Genuinely exempt legacy line');
    expect(xeroRepaired.TaxAmount).toBeGreaterThan(0);
    expect(xeroExempt.TaxType).toBe('NONE');
    expect(xeroExempt.TaxAmount ?? 0).toBe(0);
    const exemptRow = await ctx.db('invoice_charges').where({ item_id: exemptChargeId }).first();
    expect(exemptRow.tax_treatment).toBeNull();
    expect(exemptRow.is_taxable).toBe(false);
  }, HOOK_TIMEOUT);

  it('T008b: drift re-export after a tax-only refresh keeps the Xero-confirmed tax, so Alga and Xero agree', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();

    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    const externalId = mapping.external_entity_id;

    // A Xero user switches the line to the 5% type; the next cycle imports it.
    expect((await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: externalId,
      xeroTenantId,
      lineTaxTypes: ['OUTPUT2'],
    })).ok).toBe(true);
    await runCycle();
    expect(Number((await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first()).tax)).toBe(250);

    // A material Xero edit then becomes drift, resolved by re-exporting Alga's version.
    expect((await controlPost('/control/xero/actions/edit-invoice', {
      invoiceId: externalId,
      xeroTenantId,
      lineAmounts: [60],
    })).ok).toBe(true);
    await runCycle();
    expect((await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first()).sync_status).toBe('drift');

    const { SyncOperationsRepository } = await import(
      '../../../../../packages/billing/src/services/accountingSync/syncOperationsRepository'
    );
    await new SyncOperationsRepository(ctx.db).enqueue({
      tenant: ctx.tenantId,
      adapterType: 'xero',
      targetRealm: REALM,
      operation: 'export_invoice',
      algaEntityType: 'invoice',
      algaEntityId: seeded.invoiceId,
      payload: { reason: 'drift_reexport' },
    });
    await runCycle();
    await runCycle();

    const xeroInvoice = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    const algaInvoice = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(xeroInvoice.InvoiceID).toBe(externalId);
    expect(xeroInvoice.LineItems[0].TaxType).toBe('OUTPUT2');
    expect(xeroInvoice.SubTotal).toBe(50);
    // Xero's recalculated tax and total match what Alga holds.
    expect(Math.round(xeroInvoice.TotalTax * 100)).toBe(Number(algaInvoice.tax));
    expect(Math.round(xeroInvoice.Total * 100)).toBe(Number(algaInvoice.total_amount));
    expect(Number(algaInvoice.total_amount)).toBe(5250);
    const mappingAfter = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    expect(mappingAfter.sync_status).toBe('synced');
  }, HOOK_TIMEOUT);

  it('T008: re-export updates the same Xero draft with line identity, no duplicate', async () => {
    const seeded = await seedDelegatedInvoice({ taxTreatment: 'taxable', region: null, isTaxable: false });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();

    const mapping = await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: seeded.invoiceId })
      .first();
    const externalId = mapping.external_entity_id;
    const before = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    const beforeCount = (await controlState('invoices')).filter(
      (invoice: any) => invoice.xeroTenantId === xeroTenantId && invoice.InvoiceNumber === seeded.invoiceNumber,
    ).length;

    const { SyncOperationsRepository } = await import(
      '../../../../../packages/billing/src/services/accountingSync/syncOperationsRepository'
    );
    await new SyncOperationsRepository(ctx.db).enqueue({
      tenant: ctx.tenantId,
      adapterType: 'xero',
      targetRealm: REALM,
      operation: 'export_invoice',
      algaEntityType: 'invoice',
      algaEntityId: seeded.invoiceId,
    });
    await runCycle();

    const after = await emulatorInvoiceByNumber(seeded.invoiceNumber);
    const afterCount = (await controlState('invoices')).filter(
      (invoice: any) => invoice.xeroTenantId === xeroTenantId && invoice.InvoiceNumber === seeded.invoiceNumber,
    ).length;
    expect(afterCount).toBe(beforeCount);
    expect(after.InvoiceID).toBe(before.InvoiceID);
    expect(after.InvoiceID).toBe(externalId);
    expect(after.LineItems[0].LineItemID).toBe(before.LineItems[0].LineItemID);
  }, HOOK_TIMEOUT);
});


// ---------------------------------------------------------------------------
// Round 6 (T011a-f): the client-region_code-first fallback is a delegated-tax
// feature. Internal-tax invoices and non-delegated exports must behave exactly
// as they did before delegation existed. The client below has region_code
// US-CA but tax_region US-NY so any leak of the new fallback is visible.
// ---------------------------------------------------------------------------
const INTERNAL_CLIENT_PATCH = { region_code: 'US-CA', tax_region: 'US-NY' };

/** Region-aware fake: 10% in US-NY (the client's tax_region), 7% in US-CA (its region_code). */
function regionTaxService() {
  return {
    calculateTax: vi.fn(async (_clientId: string, net: number, _date: string, region?: string) => {
      const rate = region === 'US-NY' ? 0.1 : region === 'US-CA' ? 0.07 : 0;
      return { taxAmount: Math.round(net * rate), taxRate: rate * 100 };
    }),
  };
}

async function persistOnInternalInvoice(charges: any[]): Promise<{ invoiceId: string; client: any; serviceId: string }> {
  const now = new Date().toISOString();
  await ctx.db('clients').where({ client_id: ctx.clientId }).update({ region_code: 'US-CA', is_tax_exempt: false, updated_at: now });
  const serviceId = await createTestService(ctx, {
    service_name: `Internal region ${uuidv4().slice(0, 6)}`, billing_method: 'fixed', default_rate: 5000, unit_of_measure: 'unit',
  });
  const invoiceId = uuidv4();
  await ctx.db('invoices').insert({
    invoice_id: invoiceId, tenant: ctx.tenantId, client_id: ctx.clientId, invoice_number: `INV-${uuidv4().slice(0, 8)}`,
    invoice_date: now, due_date: now, subtotal: 0, tax: 0, total_amount: 0, currency_code: 'USD',
    status: 'draft', tax_source: 'internal', is_manual: false, created_at: now, updated_at: now,
  });
  const clientRow = await ctx.db('clients').where({ client_id: ctx.clientId }).first();
  const client = { ...clientRow, ...INTERNAL_CLIENT_PATCH };
  const session = {
    user: { id: ctx.user.user_id, email: ctx.user.email, name: ctx.user.username, username: ctx.user.username,
      image: null, tenant: ctx.tenantId, user_type: 'internal' },
    expires: new Date(Date.now() + 86_400_000).toISOString(),
  };
  await persistInvoiceCharges(ctx.db, invoiceId, charges.map((charge) => ({ serviceId, ...charge })) as any, client, session as any,
    ctx.tenantId, { requireRecurringServicePeriodLinkage: false });
  return { invoiceId, client, serviceId };
}

async function internalTax(invoiceId: string, client: any): Promise<number> {
  const { calculateAndDistributeTax } = await import('@alga-psa/billing/services/invoiceService');
  const taxService = regionTaxService();
  return ctx.db.transaction((trx: any) => calculateAndDistributeTax(trx, invoiceId, client, taxService as any, ctx.tenantId));
}

describe('Round 6: region fallback is scoped to delegated invoices', () => {
  it('T011a: a recurring/service charge on an internal-tax invoice stores the client tax_region (base), not region_code', async () => {
    const { invoiceId, client } = await persistOnInternalInvoice([{
      type: 'usage', serviceName: 'Usage', quantity: 1, rate: 5000, total: 5000, tax_amount: 0, tax_rate: 0, is_taxable: true,
    }]);
    const rows = await ctx.db('invoice_charges').where({ invoice_id: invoiceId });
    expect(rows).toHaveLength(1);
    expect(rows[0].tax_region).toBe('US-NY');
    expect(await internalTax(invoiceId, client)).toBe(500); // 10% NY, not 7% CA
  }, HOOK_TIMEOUT);

  it('T011b: a non-ticket fixed charge on an internal-tax invoice always takes the client region, even if the charge carries one', async () => {
    const { invoiceId, client } = await persistOnInternalInvoice([
      { type: 'fixed', serviceName: 'Fixed no region', quantity: 1, rate: 5000, total: 5000, tax_amount: 0, tax_rate: 0, is_taxable: true },
      { type: 'fixed', serviceName: 'Fixed own region', quantity: 1, rate: 5000, total: 5000, tax_amount: 0, tax_rate: 0, is_taxable: true, tax_region: 'US-TX' },
    ]);
    const rows = await ctx.db('invoice_charges').where({ invoice_id: invoiceId });
    expect(rows).toHaveLength(2);
    expect(rows.map((row: any) => row.tax_region)).toEqual(['US-NY', 'US-NY']);
    expect(await internalTax(invoiceId, client)).toBe(1000);
  }, HOOK_TIMEOUT);

  it('T011c: a recurring fixed-plan line from the engine on an internal-tax invoice stores the client tax_region (base)', async () => {
    const generated = await generateEngineDelegatedInvoice({
      profileTaxExempt: null, taxSource: 'internal', clientPatch: INTERNAL_CLIENT_PATCH,
    });
    const rows = await ctx.db('invoice_charges').where({ invoice_id: generated.invoiceId });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.tax_region).toBe('US-NY');
  }, HOOK_TIMEOUT);

  async function seedExportInvoice(taxSource: 'internal' | 'pending_external') {
    const seeded = await seedDelegatedInvoice({
      taxTreatment: taxSource === 'internal' ? null : 'taxable',
      region: null, clientRegion: REGION, isTaxable: true, taxAmount: taxSource === 'internal' ? 350 : 0,
    });
    await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).update({
      tax_source: taxSource, status: taxSource === 'internal' ? 'sent' : 'draft',
    });
    // Service metadata carries its own taxType; the client region maps to OUTPUT.
    await ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, integration_type: 'xero', alga_entity_type: 'service', alga_entity_id: seeded.serviceId })
      .update({ metadata: { xeroTargetKind: 'item', taxType: 'OUTPUT2' } });
    return seeded;
  }

  it('T011d: a non-delegated Xero export of a line with no tax_region ignores the client region mapping and sends the service metadata TaxType (base)', async () => {
    const seeded = await seedExportInvoice('internal');
    const { SyncOperationsRepository } = await import('../../../../../packages/billing/src/services/accountingSync/syncOperationsRepository');
    await new SyncOperationsRepository(ctx.db).enqueue({
      tenant: ctx.tenantId, adapterType: 'xero', targetRealm: REALM, operation: 'export_invoice',
      algaEntityType: 'invoice', algaEntityId: seeded.invoiceId, payload: {},
    });
    await runCycle();
    const post = await lastInvoicePost(seeded.invoiceNumber);
    expect(post).toBeTruthy();
    expect(post.body.Invoices[0].LineItems[0].TaxType).toBe('OUTPUT2');
  }, HOOK_TIMEOUT);

  it('T011e: the delegated counterpart still resolves the client-region mapping (OUTPUT) over service metadata', async () => {
    const seeded = await seedExportInvoice('pending_external');
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    await runCycle();
    const post = await lastInvoicePost(seeded.invoiceNumber);
    expect(post).toBeTruthy();
    expect(post.body.Invoices[0].LineItems[0].TaxType).toBe('OUTPUT');
  }, HOOK_TIMEOUT);

  // The project-schedule path has its own persistence function, so the
  // resolver-level T011f alone does not prove that the wiring is scoped.
  async function seedApprovedProjectScheduleEntry(): Promise<string> {
    const suffix = uuidv4().slice(0, 8);
    let statusRow = await ctx.db('statuses')
      .where({ tenant: ctx.tenantId, status_type: 'project', item_type: 'project' })
      .first();
    if (!statusRow) {
      const maxOrder = await ctx.db('statuses')
        .where({ tenant: ctx.tenantId, status_type: 'project' })
        .max({ max_order: 'order_number' })
        .first();
      const statusId = uuidv4();
      await ctx.db('statuses').insert({
        tenant: ctx.tenantId, status_id: statusId, name: `Region Planned ${suffix}`,
        status_type: 'project', item_type: 'project', order_number: Number(maxOrder?.max_order ?? 0) + 1,
      });
      statusRow = { status_id: statusId };
    }
    const projectId = uuidv4();
    await ctx.db('projects').insert({
      tenant: ctx.tenantId, project_id: projectId, client_id: ctx.clientId,
      project_name: `Region project ${suffix}`, project_number: `PB-${suffix}`,
      status: statusRow.status_id, wbs_code: `PB-${suffix}`,
    });
    const configId = uuidv4();
    await ctx.db('project_billing_configs').insert({
      tenant: ctx.tenantId, config_id: configId, project_id: projectId,
      billing_model: 'fixed_price', total_price: 5000, currency: 'USD', invoice_mode: 'standalone',
    });
    const entryId = uuidv4();
    await ctx.db('project_billing_schedule_entries').insert({
      tenant: ctx.tenantId, schedule_entry_id: entryId, config_id: configId,
      entry_type: 'milestone', description: 'Region milestone', amount: 5000,
      percentage: null, trigger_type: 'manual', status: 'approved', frozen_amount: 5000,
      display_order: 1,
    });
    return entryId;
  }

  async function persistProjectScheduleOnInvoice(taxSource: 'internal' | 'pending_external') {
    const entryId = await seedApprovedProjectScheduleEntry();
    const now = new Date().toISOString();
    const invoiceId = uuidv4();
    await ctx.db('invoices').insert({
      invoice_id: invoiceId, tenant: ctx.tenantId, client_id: ctx.clientId,
      invoice_number: `INV-${uuidv4().slice(0, 8)}`, invoice_date: now, due_date: now,
      subtotal: 0, tax: 0, total_amount: 0, currency_code: 'USD',
      status: 'draft', tax_source: taxSource, is_manual: false, created_at: now, updated_at: now,
    });
    const clientRow = await ctx.db('clients').where({ client_id: ctx.clientId }).first();
    const client = { ...clientRow, ...INTERNAL_CLIENT_PATCH, is_tax_exempt: false };
    const { persistProjectScheduleCharges } = await import('../../../../../packages/billing/src/services/projectScheduleChargePersistence');
    const { runWithTenant } = await import('@alga-psa/db');
    await runWithTenant(ctx.tenantId, async () => {
      await persistProjectScheduleCharges(ctx.db as any, invoiceId, [{
        type: 'project_milestone', serviceName: 'Region milestone', quantity: 1,
        rate: 5000, total: 5000, tax_amount: 0, tax_rate: 0, is_taxable: true,
        tax_region: null, schedule_entry_id: entryId,
      } as any], client as any, ctx.tenantId, ctx.user.user_id);
    });
    const rows = await ctx.db('invoice_charges').where({ invoice_id: invoiceId });
    return { invoiceId, client, rows };
  }

  it('T011g: a project-schedule line on an internal-tax invoice stores the client tax_region (base), not region_code', async () => {
    const { invoiceId, client, rows } = await persistProjectScheduleOnInvoice('internal');
    expect(rows).toHaveLength(1);
    expect(rows[0].tax_region).toBe('US-NY');
    expect(await internalTax(invoiceId, client)).toBe(500); // 10% NY, not 7% CA
  }, HOOK_TIMEOUT);

  it('T011h: the delegated project-schedule counterpart prefers the client region_code', async () => {
    const { rows } = await persistProjectScheduleOnInvoice('pending_external');
    expect(rows).toHaveLength(1);
    expect(rows[0].tax_region).toBe('US-CA');
  }, HOOK_TIMEOUT);

  it('T055: a QuickBooks-delegated project-schedule line keeps the base region and taxability (Xero-only fallback)', async () => {
    const qboSecret = `TENANT_${ctx.tenantId}_qbo_credentials`;
    delete process.env[TENANT_SECRET(ctx.tenantId)];
    process.env[qboSecret] = JSON.stringify({ 'qbo-realm-tax-gate': { realmId: 'qbo-realm-tax-gate', accessToken: 'a', refreshToken: 'r' } });
    try {
      const { rows } = await persistProjectScheduleOnInvoice('pending_external');
      expect(rows).toHaveLength(1);
      expect(rows[0].tax_region).toBe('US-NY');
      expect(rows[0].is_taxable).toBe(true);
      expect(rows[0].tax_treatment).toBe('taxable');
    } finally {
      delete process.env[qboSecret];
      publishXeroConnection(ctx.tenantId, xeroAccessToken, xeroRefreshToken);
    }
  }, HOOK_TIMEOUT);
});

// ── Round 8: delegated-tax behaviour is Xero-only ──────────────────────────
// QuickBooks (and CSV adapters, and no connection) keep main's behaviour for
// draft auto-export and for charge taxability/region on delegated invoices.
const QBO_REALM = 'qbo-realm-tax-gate';
const QBO_SECRET = (tenantId: string) => `TENANT_${tenantId}_qbo_credentials`;

type ProviderUnderTest = 'quickbooks_online' | 'none';

function connectProvider(provider: ProviderUnderTest): void {
  delete process.env[TENANT_SECRET(ctx.tenantId)];
  delete process.env[QBO_SECRET(ctx.tenantId)];
  if (provider === 'quickbooks_online') {
    process.env[QBO_SECRET(ctx.tenantId)] = JSON.stringify({
      [QBO_REALM]: {
        realmId: QBO_REALM,
        accessToken: 'qbo-access',
        refreshToken: 'qbo-refresh',
        accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        refreshTokenExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      },
    });
  }
}

function restoreXero(): void {
  delete process.env[QBO_SECRET(ctx.tenantId)];
  publishXeroConnection(ctx.tenantId, xeroAccessToken, xeroRefreshToken);
}

async function activeAdapter(): Promise<string | null> {
  const { resolveConnectedAccountingIntegration } = await import(
    '../../../../../packages/billing/src/services/accountingSync/connectedAccountingIntegration'
  );
  return (await resolveConnectedAccountingIntegration(ctx.db, ctx.tenantId))?.adapterType ?? null;
}

async function syncOpsFor(invoiceId: string): Promise<any[]> {
  return ctx.db('accounting_sync_operations')
    .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: invoiceId });
}

const testSession = () => ({
  user: { id: ctx.user.user_id, email: ctx.user.email, name: ctx.user.username, username: ctx.user.username,
    image: null, tenant: ctx.tenantId, user_type: 'internal' },
  expires: new Date(Date.now() + 86_400_000).toISOString(),
});

async function insertDelegatedDraft(): Promise<string> {
  const now = new Date().toISOString();
  const invoiceId = uuidv4();
  await ctx.db('invoices').insert({
    invoice_id: invoiceId, tenant: ctx.tenantId, client_id: ctx.clientId, invoice_number: `INV-${uuidv4().slice(0, 8)}`,
    invoice_date: now, due_date: now, subtotal: 0, tax: 0, total_amount: 0, currency_code: 'USD',
    status: 'draft', tax_source: 'pending_external', is_manual: false, created_at: now, updated_at: now,
  });
  return invoiceId;
}

/**
 * Persist a null-rate service line on a delegated draft through each charge
 * path (generated recurring, fixed, project schedule, manual) and return the
 * rows. The client carries a differing region_code / tax_region so the region
 * rule is observable.
 */
async function persistNullRateLinesOnDelegatedDraft() {
  const now = new Date().toISOString();
  await ctx.db('clients').where({ client_id: ctx.clientId }).update({ region_code: 'US-CA', is_tax_exempt: false, updated_at: now });
  const clientRow = await ctx.db('clients').where({ client_id: ctx.clientId }).first();
  const client = { ...clientRow, ...INTERNAL_CLIENT_PATCH, is_tax_exempt: false };
  const serviceId = await createTestService(ctx, {
    service_name: `Null rate ${uuidv4().slice(0, 6)}`, billing_method: 'fixed', default_rate: 5000, unit_of_measure: 'unit',
  });
  await ctx.db('service_catalog').where({ service_id: serviceId }).update({ tax_rate_id: null });

  // Generated recurring/usage line and a non-ticket fixed line (persistInvoiceCharges).
  const generatedInvoiceId = await insertDelegatedDraft();
  const generatedCharges = [
    { type: 'usage', serviceId, serviceName: 'Usage', quantity: 1, rate: 5000, total: 5000, tax_amount: 0, tax_rate: 0, is_taxable: false },
    { type: 'fixed', serviceId, serviceName: 'Fixed', quantity: 1, rate: 5000, total: 5000, tax_amount: 0, tax_rate: 0, is_taxable: false },
  ];
  await persistInvoiceCharges(ctx.db, generatedInvoiceId, generatedCharges as any, client, testSession() as any,
    ctx.tenantId, { requireRecurringServicePeriodLinkage: false });
  const generatedRows = await ctx.db('invoice_charges').where({ invoice_id: generatedInvoiceId }).orderBy('description');

  // Manual line for the same null-rate service (persistManualInvoiceCharges).
  const manualInvoiceId = await insertDelegatedDraft();
  const { persistManualInvoiceCharges } = await import('../../../../../packages/billing/src/services/invoiceService');
  await ctx.db.transaction(async (trx: any) => {
    await persistManualInvoiceCharges(trx, manualInvoiceId, [{
      service_id: serviceId, description: 'Manual null rate', quantity: 1, rate: 5000, is_discount: false,
    } as any], client, testSession() as any, ctx.tenantId);
  });
  const manualRows = await ctx.db('invoice_charges').where({ invoice_id: manualInvoiceId });

  return { client, generatedRows, manualRows };
}

describe('Round 8: delegated-tax behaviour is Xero-only', () => {
  afterEach(() => {
    restoreXero();
  });

  it('T050: a QuickBooks tenant with auto-sync on gets no scheduled export of a pending_external draft (event time and through the cycle)', async () => {
    connectProvider('quickbooks_online');
    expect(await activeAdapter()).toBe('quickbooks_online');
    const seeded = await seedDelegatedInvoice({ taxTreatment: null, region: null, isTaxable: false });

    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId, { trigger: 'tax_pending' });
    expect(await syncOpsFor(seeded.invoiceId)).toHaveLength(0);

    expect(await enqueueEligibleTaxPendingDraftExports(ctx.db, ctx.tenantId, 'quickbooks_online', QBO_REALM, { quietPeriodMs: 0 })).toBe(0);
    await runAccountingSyncCycle({
      knex: ctx.db,
      tenantId: ctx.tenantId,
      adapterType: 'quickbooks_online',
      targetRealm: QBO_REALM,
      adapter: { capabilities: () => ({ supportsChangePolling: false }) } as any,
      refreshTokenExpiresAt: null,
    });
    expect(await syncOpsFor(seeded.invoiceId)).toHaveLength(0);

    // The same draft under Xero is reconciled by the cycle (capability on).
    restoreXero();
    expect(await enqueueEligibleTaxPendingDraftExports(ctx.db, ctx.tenantId, 'xero', REALM, { quietPeriodMs: 0 })).toBe(1);
  }, HOOK_TIMEOUT);

  it('T051: a finalized invoice on a QuickBooks tenant still auto-exports on finalize exactly as on main, including a zero-total paid one', async () => {
    connectProvider('quickbooks_online');
    const seeded = await seedDelegatedInvoice({ taxTreatment: null, region: null, isTaxable: false });
    await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).update({ status: 'paid', tax_source: 'internal' });
    await enqueueInvoiceAutoExport(ctx.db, ctx.tenantId, seeded.invoiceId);
    const ops = await syncOpsFor(seeded.invoiceId);
    expect(ops).toHaveLength(1);
    expect(ops[0].adapter_type).toBe('quickbooks_online');
    expect(ops[0].operation).toBe('export_invoice');
  }, HOOK_TIMEOUT);

  for (const provider of ['quickbooks_online', 'none'] as const) {
    it(`T052 (${provider}): a delegated invoice with a null-rate service line keeps main's is_taxable, tax_treatment and tax_region on every charge path`, async () => {
      connectProvider(provider);
      expect(await activeAdapter()).toBe(provider === 'none' ? null : provider);
      const { client, generatedRows, manualRows } = await persistNullRateLinesOnDelegatedDraft();

      // main: is_taxable = charge.is_taxable ?? false; tax_region = charge.tax_region || client.tax_region
      // (fixed non-ticket: client.tax_region). tax_treatment follows is_taxable.
      expect(generatedRows).toHaveLength(2);
      for (const row of generatedRows) {
        expect(row.is_taxable).toBe(false);
        expect(row.tax_treatment).toBe('non_taxable');
        expect(row.tax_region).toBe(client.tax_region);
      }
      // main manual path: a service with no tax_rate_id is non-taxable with no region.
      expect(manualRows).toHaveLength(1);
      expect(manualRows[0].is_taxable).toBe(false);
      expect(manualRows[0].tax_treatment).toBe('non_taxable');
      expect(manualRows[0].tax_region).toBeNull();
    }, HOOK_TIMEOUT);
  }

  it('T053: the Xero counterpart of T052 persists the null-rate lines taxable with the client region_code', async () => {
    expect(await activeAdapter()).toBe('xero');
    const { client, generatedRows, manualRows } = await persistNullRateLinesOnDelegatedDraft();
    for (const row of [...generatedRows, ...manualRows]) {
      expect(row.is_taxable).toBe(true);
      expect(row.tax_treatment).toBe('taxable');
      expect(row.tax_region).toBe(client.region_code);
    }
  }, HOOK_TIMEOUT);

  it('T054: QuickBooks delegated engine fixed-plan lines are identical to the internal-tax rows (main\'s rule ignores tax_source)', async () => {
    connectProvider('quickbooks_online');
    const shape = (rows: any[]) => rows
      .map((row) => `${row.description}|${row.is_taxable}|${row.tax_treatment}|${row.tax_region}`)
      .sort();
    const internal = await generateEngineDelegatedInvoice({ profileTaxExempt: null, taxSource: 'internal', clientPatch: INTERNAL_CLIENT_PATCH });
    const internalRows = await ctx.db('invoice_charges').where({ invoice_id: internal.invoiceId });
    const delegated = await generateEngineDelegatedInvoice({ profileTaxExempt: null, clientPatch: INTERNAL_CLIENT_PATCH });
    const delegatedRows = await ctx.db('invoice_charges').where({ invoice_id: delegated.invoiceId });
    expect(delegatedRows.length).toBeGreaterThan(0);
    expect(shape(delegatedRows)).toEqual(shape(internalRows));
    for (const row of delegatedRows) expect(row.tax_region).toBe('US-NY');
  }, HOOK_TIMEOUT);
});

// ── Round 8: tax-only refresh policy by what the client has received ───────
// Draft and finalized-but-unsent invoices refresh automatically (finalized ones
// get a History record). An invoice the client already received (an invoice
// email was logged, or it is overdue/open) is filed as drift with
// `invoice_already_sent`, and "Accept Xero tax" applies the same refresh after
// a person confirms.
describe('Round 8: tax-only refresh policy', () => {
  async function exportedExternalInvoice(status: 'draft' | 'sent' | 'overdue') {
    const { seeded, externalId } = await exportAndMap();
    if (status !== 'draft') {
      await ctx.db('invoices').where({ invoice_id: seeded.invoiceId })
        .update({ status, finalized_at: new Date().toISOString() });
    }
    const before = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(before.tax_source).toBe('external');
    return { seeded, externalId, before };
  }

  async function logInvoiceEmail(invoiceId: string, status: 'sent' | 'failed'): Promise<void> {
    await ctx.db('email_sending_logs').insert({
      tenant: ctx.tenantId, provider_id: 'test-provider', provider_type: 'smtp', from_address: 'billing@example.test',
      to_addresses: JSON.stringify([{ email: 'client@example.test' }]), subject: 'Invoice', status,
      sent_at: new Date().toISOString(), entity_type: 'invoice', entity_id: invoiceId,
    });
  }

  async function editXeroTax(externalId: string): Promise<void> {
    expect((await controlPost('/control/xero/actions/edit-invoice-tax', {
      invoiceId: externalId, xeroTenantId, lineTaxTypes: ['OUTPUT2'],
    })).ok).toBe(true);
  }

  async function taxHistory(invoiceId: string) {
    const { listInvoiceAuditHistory } = await import('@alga-psa/db');
    return (await listInvoiceAuditHistory(ctx.db, ctx.tenantId, invoiceId))
      .filter((entry) => entry.operation === 'invoice_tax_refreshed_external');
  }

  async function mappingFor(invoiceId: string) {
    return ctx.db('tenant_external_entity_mappings')
      .where({ tenant: ctx.tenantId, alga_entity_type: 'invoice', alga_entity_id: invoiceId }).first();
  }

  async function sentInvoiceInDrift() {
    const exported = await exportedExternalInvoice('sent');
    await logInvoiceEmail(exported.seeded.invoiceId, 'sent');
    await editXeroTax(exported.externalId);
    await runCycle();
    await expectDriftWithAmountsIntact(exported.seeded.invoiceId, exported.before);
    return exported;
  }

  it('T070: a draft still refreshes automatically and gets no History record', async () => {
    const { seeded, externalId, before } = await exportedExternalInvoice('draft');
    await editXeroTax(externalId);
    await runCycle();
    const after = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(Number(after.tax)).toBe(250);
    expect(Number(after.tax)).not.toBe(Number(before.tax));
    expect((await mappingFor(seeded.invoiceId)).sync_status).toBe('synced');
    expect(await taxHistory(seeded.invoiceId)).toHaveLength(0);
  }, HOOK_TIMEOUT);

  for (const variant of ['never emailed', 'email failed'] as const) {
    it(`T071: a finalized invoice the client has not received (${variant}) refreshes automatically and records "Tax updated from Xero"`, async () => {
      const { seeded, externalId, before } = await exportedExternalInvoice('sent');
      if (variant === 'email failed') await logInvoiceEmail(seeded.invoiceId, 'failed');
      await editXeroTax(externalId);
      await runCycle();
      await runCycle(); // overlapping poll: still exactly one refresh and one record

      const after = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
      expect(Number(after.tax)).toBe(250);
      expect(Number(after.total_amount)).toBe(5250);
      expect(after.status).toBe('sent');
      expect((await mappingFor(seeded.invoiceId)).sync_status).toBe('synced');

      const history = await taxHistory(seeded.invoiceId);
      expect(history).toHaveLength(1);
      expect(history[0].tax_change).toEqual({
        adapterType: 'xero', fromTax: Number(before.tax), toTax: 250,
        currencyCode: before.currency_code, source: 'scheduled',
      });
      expect(history[0].user_id).toBeNull();
    }, HOOK_TIMEOUT);
  }

  it('T072: a sent invoice (invoice email logged) is not refreshed; it is drift with invoice_already_sent and Accept Xero tax is offered', async () => {
    const { seeded } = await sentInvoiceInDrift();
    const mapping = await mappingFor(seeded.invoiceId);
    expect(mapping.sync_status).toBe('drift');
    expect(mapping.metadata.tax_refresh_refused_reason).toBe('invoice_already_sent');
    expect(mapping.metadata.pending_tax_refresh.lines).toHaveLength(1);
    expect(await taxHistory(seeded.invoiceId)).toHaveLength(0);
    const exception = await ctx.db('workflow_tasks').where({ tenant: ctx.tenantId })
      .whereRaw("(context_data->>'alga_invoice_id') = ?", [seeded.invoiceId]).first();
    const context = typeof exception.context_data === 'string' ? JSON.parse(exception.context_data) : exception.context_data;
    expect(context.tax_refresh_refused_reason).toBe('invoice_already_sent');

    const { getInvoiceSyncStatuses } = await import('../../../../../packages/billing/src/actions/accountingSyncActions');
    const status = ((await getInvoiceSyncStatuses([seeded.invoiceId])) as any)[seeded.invoiceId];
    expect(status.state).toBe('drift');
    expect(status.pendingExternalTax).toBe(250);
  }, HOOK_TIMEOUT);

  it('T073: an overdue invoice is not refreshed; it is drift with invoice_already_sent', async () => {
    const { seeded, externalId, before } = await exportedExternalInvoice('overdue');
    await editXeroTax(externalId);
    await runCycle();
    await expectDriftWithAmountsIntact(seeded.invoiceId, before);
    expect((await mappingFor(seeded.invoiceId)).metadata.tax_refresh_refused_reason).toBe('invoice_already_sent');
  }, HOOK_TIMEOUT);

  it('T074: Accept Xero tax applies the refresh, closes the drift and records who accepted it', async () => {
    const { seeded, before } = await sentInvoiceInDrift();
    const { resolveAccountingDriftAcceptTax, getInvoiceSyncStatuses } = await import(
      '../../../../../packages/billing/src/actions/accountingSyncActions'
    );
    expect(await resolveAccountingDriftAcceptTax(seeded.invoiceId)).toEqual({ applied: true });

    const after = await ctx.db('invoices').where({ invoice_id: seeded.invoiceId }).first();
    expect(Number(after.tax)).toBe(250);
    expect(Number(after.total_amount)).toBe(5250);
    const mapping = await mappingFor(seeded.invoiceId);
    expect(mapping.sync_status).toBe('synced');
    expect(mapping.metadata.pending_tax_refresh).toBeUndefined();
    expect(mapping.metadata.tax_refresh_refused_reason).toBeUndefined();
    const imports = await ctx.db('external_tax_imports').where({ tenant: ctx.tenantId, invoice_id: seeded.invoiceId })
      .whereRaw("(metadata->>'reason') = 'accepted_tax_only_refresh'");
    expect(imports).toHaveLength(1);

    const history = await taxHistory(seeded.invoiceId);
    expect(history).toHaveLength(1);
    expect(history[0].tax_change).toMatchObject({ adapterType: 'xero', fromTax: Number(before.tax), toTax: 250, source: 'accepted' });
    expect(history[0].user_id).toBe(ctx.user.user_id);

    const status = ((await getInvoiceSyncStatuses([seeded.invoiceId])) as any)[seeded.invoiceId];
    expect(status.state).toBe('synced');
    expect(status.pendingExternalTax ?? null).toBeNull();

    // The next poll sees Xero's document as the baseline: no new drift or import.
    await runCycle();
    expect((await mappingFor(seeded.invoiceId)).sync_status).toBe('synced');
    expect(await taxHistory(seeded.invoiceId)).toHaveLength(1);

    // A second accept has nothing to apply.
    expect(await resolveAccountingDriftAcceptTax(seeded.invoiceId)).toEqual({ applied: false, reason: 'no_pending_tax_refresh' });
  }, HOOK_TIMEOUT);

  it('T075: Accept Xero tax is refused when a payment was recorded after the drift was filed', async () => {
    const { seeded, before } = await sentInvoiceInDrift();
    await ctx.db('invoice_payments').insert({
      payment_id: uuidv4(), tenant: ctx.tenantId, invoice_id: seeded.invoiceId,
      amount: 100, payment_method: 'check', status: 'completed',
    });
    const { resolveAccountingDriftAcceptTax } = await import(
      '../../../../../packages/billing/src/actions/accountingSyncActions'
    );
    expect(await resolveAccountingDriftAcceptTax(seeded.invoiceId)).toEqual({ applied: false, reason: 'payments_recorded' });
    await expectDriftWithAmountsIntact(seeded.invoiceId, before);
    expect(await taxHistory(seeded.invoiceId)).toHaveLength(0);
    expect(await ctx.db('external_tax_imports').where({ tenant: ctx.tenantId, invoice_id: seeded.invoiceId })
      .whereRaw("(metadata->>'reason') = 'accepted_tax_only_refresh'")).toHaveLength(0);
  }, HOOK_TIMEOUT);

  it('T076: Accept Xero tax is refused when credit was applied after the drift was filed', async () => {
    const credit = await sentInvoiceInDrift();
    await ctx.db('invoices').where({ invoice_id: credit.seeded.invoiceId }).update({ credit_applied: 100 });
    const { resolveAccountingDriftAcceptTax } = await import(
      '../../../../../packages/billing/src/actions/accountingSyncActions'
    );
    expect(await resolveAccountingDriftAcceptTax(credit.seeded.invoiceId)).toEqual({ applied: false, reason: 'credit_applied' });
    expect(await taxHistory(credit.seeded.invoiceId)).toHaveLength(0);
  }, HOOK_TIMEOUT);
});
