/**
 * alga-2026-0002820 (1/6): decideQuote + the quote_decisions audit trail.
 * Real Postgres. Covers portal accept/reject, an access-link actor whose contact has
 * no users row, MSP mark-accepted, and exactly-once behaviour for repeated and
 * concurrent accepts (onQuoteAccepted is spied on, everything else is real).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';

import { tenantDb } from '@alga-psa/db';
import { TEMPLATE_AST_VERSION, type TemplateAst } from '@alga-psa/types';
import { createTestDbConnection } from '../../../test-utils/dbConfig';

vi.mock('server/src/lib/utils/getSecret', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
    (envVar && process.env[envVar]) || fallback || ''),
  getSecretProviderInstance: vi.fn(async () => ({ getAppSecret: async () => '' })),
  secretProvider: {
    getSecret: vi.fn(async (_key: string, envVar?: string, fallback?: string) =>
      (envVar && process.env[envVar]) || fallback || ''),
  },
}));

const actionBundleRules = vi.hoisted(() => new Map<string, (action: string, recordId?: string | null, resource?: string) => unknown[]>());
vi.mock('@alga-psa/authorization/bundles/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/authorization/bundles/service')>();
  return {
    ...actual,
    resolveBundleNarrowingRulesForEvaluation: async (...args: Parameters<typeof actual.resolveBundleNarrowingRulesForEvaluation>) => {
      const rule = actionBundleRules.get(args[1].subject.tenant);
      return rule ? rule(args[1].resource.action, args[1].record?.id, args[1].resource.type) : actual.resolveBundleNarrowingRulesForEvaluation(...args);
    },
  };
});

const onQuoteAcceptedSpy = vi.fn();
vi.mock('@alga-psa/opportunities/lib/quoteLifecycleHooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/opportunities/lib/quoteLifecycleHooks')>();
  return {
    ...actual,
    onQuoteAccepted: (...args: Parameters<typeof actual.onQuoteAccepted>) => {
      onQuoteAcceptedSpy(...args);
      return actual.onQuoteAccepted(...args);
    },
  };
});

const paymentBridge = vi.hoisted(() => ({
  getAutopayProfileOverview: vi.fn(async () => ({ enabled: true })),
  disableBillingProfileAutopay: vi.fn(async () => true),
  enrollBillingProfileAutopay: vi.fn(async () => true),
  startSavedPaymentMethodSetup: vi.fn(async () => ({ url: 'https://example.test/setup' })),
  inspectSavedPaymentMethodSetup: vi.fn(),
  completeSavedPaymentMethodSetup: vi.fn(async () => ({ paymentMethodId: 'method' })),
  removeSavedPaymentMethod: vi.fn(async () => false),
  getInvoiceAutopayContextsForTenant: vi.fn(async () => ({})),
}));
vi.mock('@alga-psa/billing/services/autopayBridge', () => paymentBridge);

const sendQuoteEmail = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/email')>()),
  TenantEmailService: { getInstance: () => ({ sendEmail: sendQuoteEmail }) },
}));
const publishQuoteEvent = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/event-bus/publishers')>()),
  publishWorkflowEvent: publishQuoteEvent,
}));

let testDb: Knex;
let mockCurrentUser: any = null;

function withTestAuth(action: any) {
  return async (...args: any[]) => {
    const user = mockCurrentUser;
    if (!user) throw new Error('User not authenticated');
    const { runWithTenant } = await import('@alga-psa/db');
    return runWithTenant(user.tenant, () => action(user, { tenant: user.tenant }, ...args));
  };
}

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: withTestAuth,
}));

vi.mock('@alga-psa/auth/withAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth/withAuth')>()),
  withAuth: withTestAuth,
}));

vi.mock('@alga-psa/auth/rbac', async () => {
  const actual = await import('@alga-psa/authorization/rbac');
  return {
    hasPermission: (user: any, resource: string, action: string) =>
      actual.hasPermission(user, resource, action, testDb),
  };
});

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async (tenant?: string) => ({ knex: testDb, tenant: tenant ?? mockCurrentUser?.tenant })),
    getConnection: vi.fn(async () => testDb),
  };
});

let db: Knex;
const tenantsToCleanup = new Set<string>();

const tt = (tenantId: string, table: string) => tenantDb(db, tenantId).table(table);
const tenantRows = () =>
  tenantDb(db, '__test_tenant_fixture__').unscoped('tenants', 'test fixture creates and removes tenant rows');

async function cleanupTenant(tenantId: string) {
  actionBundleRules.delete(tenantId);
  if (await db.schema.hasTable('billing_profile_autopay')) await tt(tenantId, 'billing_profile_autopay').del();
  const opportunities = await tt(tenantId, 'opportunities').pluck('opportunity_id');
  if (opportunities.length) {
    await tt(tenantId, 'opportunity_evidence').del();
    await tt(tenantId, 'quotes').update({ opportunity_id: null });
    await tt(tenantId, 'opportunities').del();
  }
  for (const table of [
    'document_associations', 'documents', 'external_files',
    'usage_tracking', 'bucket_usage', 'contract_line_buckets', 'contract_line_services', 'client_contracts',
    'contract_lines', 'contracts', 'invoices',
    'client_portal_user_billing_profiles', 'payment_methods', 'client_billing_profiles',
    'quote_decisions', 'quote_activities', 'quote_access_links', 'quote_items', 'quotes', 'quote_document_templates',
    'service_catalog', 'service_types',
    'next_number', 'user_roles',
    'tickets', 'statuses', 'priorities', 'boards',
    'role_permissions', 'roles', 'permissions', 'users', 'contacts', 'client_locations', 'clients', 'tax_rates',
    'tax_regions', 'tenant_settings',
  ]) {
    await tt(tenantId, table).del();
  }
  await tenantRows().where({ tenant: tenantId }).del();
}

async function createTenantFixture() {
  const tenantId = uuidv4();
  tenantsToCleanup.add(tenantId);
  await tenantRows().insert({
    tenant: tenantId,
    client_name: `Quote decisions ${tenantId.slice(0, 8)}`,
    email: `t-${tenantId.slice(0, 8)}@example.com`,
  });
  return tenantId;
}

async function addUser(
  tenantId: string,
  opts: { permissions: Array<[string, string]>; userType?: 'internal' | 'client'; contactId?: string }
) {
  const userId = uuidv4();
  const roleId = uuidv4();
  const userType = opts.userType ?? 'internal';
  const isMsp = userType === 'internal';
  await tt(tenantId, 'users').insert({
    tenant: tenantId,
    user_id: userId,
    username: `u-${userId.slice(0, 8)}`,
    hashed_password: 'not-used',
    user_type: userType,
    email: `u-${userId.slice(0, 8)}@example.com`,
    is_inactive: false,
    ...(opts.contactId ? { contact_id: opts.contactId } : {}),
  });
  await tt(tenantId, 'roles').insert({
    tenant: tenantId, role_id: roleId, role_name: `role-${roleId.slice(0, 8)}`, msp: isMsp, client: !isMsp,
  });
  await tt(tenantId, 'user_roles').insert({ tenant: tenantId, user_id: userId, role_id: roleId });
  for (const [resource, action] of opts.permissions) {
    const permissionId = uuidv4();
    await tt(tenantId, 'permissions').insert({
      tenant: tenantId, permission_id: permissionId, resource, action, msp: isMsp, client: !isMsp,
    });
    await tt(tenantId, 'role_permissions').insert({ tenant: tenantId, role_id: roleId, permission_id: permissionId });
  }
  return { user_id: userId, user_type: userType, tenant: tenantId, roles: [{ role_id: roleId }], contact_id: opts.contactId };
}

async function addClient(tenantId: string) {
  const clientId = uuidv4();
  await tt(tenantId, 'clients').insert({ tenant: tenantId, client_id: clientId, client_name: `Client ${clientId.slice(0, 6)}` });
  return clientId;
}

async function addContact(tenantId: string, clientId: string) {
  const contactId = uuidv4();
  await tt(tenantId, 'contacts').insert({
    tenant: tenantId,
    contact_name_id: contactId,
    full_name: 'Casey Contact',
    email: `c-${contactId.slice(0, 6)}@example.com`,
    client_id: clientId,
  });
  return contactId;
}

async function addQuote(tenantId: string, clientId: string, status = 'sent') {
  const quoteId = uuidv4();
  await tt(tenantId, 'quotes').insert({
    tenant: tenantId, quote_id: quoteId, client_id: clientId, title: 'Decision fixture', status,
    sent_at: ['sent', 'accepted', 'rejected', 'expired'].includes(status) ? db.fn.now() : null,
  });
  const required = uuidv4();
  const optional = uuidv4();
  await tt(tenantId, 'quote_items').insert([
    { tenant: tenantId, quote_item_id: required, quote_id: quoteId, description: 'Core', quantity: 1, unit_price: 15000, total_price: 15000, net_amount: 15000, is_optional: false, is_selected: true, display_order: 0 },
    { tenant: tenantId, quote_item_id: optional, quote_id: quoteId, description: 'Optional', quantity: 1, unit_price: 5000, total_price: 5000, net_amount: 5000, is_optional: true, is_selected: true, display_order: 1 },
  ]);
  return { quoteId, required, optional };
}

const decisions = (tenantId: string, quoteId: string) => tt(tenantId, 'quote_decisions').where({ quote_id: quoteId });
const activities = (tenantId: string, quoteId: string, type: string) =>
  tt(tenantId, 'quote_activities').where({ quote_id: quoteId, activity_type: type });
const quoteRow = (tenantId: string, quoteId: string) => tt(tenantId, 'quotes').where({ quote_id: quoteId }).first();

async function decide(input: any) {
  const { decideQuote } = await import('@alga-psa/billing/services');
  return db.transaction((trx) => decideQuote(input, trx));
}

async function loadFingerprint(tenant: string, quoteId: string) {
  const { buildPortalQuoteDetail } = await import('@alga-psa/billing/services');
  const { default: Quote } = await import('@alga-psa/billing/models/quote');
  const quote = await Quote.getById(db, tenant, quoteId);
  const { detail: { contentFingerprint } } = await buildPortalQuoteDetail(db, tenant, quote!);
  expect(contentFingerprint).toBeTruthy();
  return contentFingerprint;
}

describe('decideQuote (alga-2026-0002820 1/6)', () => {
  beforeAll(async () => {
    db = await createTestDbConnection();
    testDb = db;
  });
  beforeEach(() => {
    onQuoteAcceptedSpy.mockClear();
    for (const spy of Object.values(paymentBridge)) spy.mockClear();
  });
  afterEach(async () => {
    mockCurrentUser = null;
    for (const tenantId of tenantsToCleanup) await cleanupTenant(tenantId);
    tenantsToCleanup.clear();
  });
  afterAll(async () => {
    if (db) await db.destroy();
  });

  it('T001–T003 binds payment profiles and methods before invoking the payment bridge', async () => {
    const tenantId = await createTenantFixture();
    const own = await addClient(tenantId);
    const other = await addClient(tenantId);
    const contactId = await addContact(tenantId, own);
    const withBilling = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const withoutBilling = await addUser(tenantId, { permissions: [], userType: 'client', contactId });
    const hasAutopayLedger = await db.schema.hasTable('billing_profile_autopay');
    const setup = async (clientId: string, name: string, last4: string) => {
      const profile = uuidv4();
      const method = uuidv4();
      await tt(tenantId, 'client_billing_profiles').insert({
        tenant: tenantId, client_id: clientId, billing_profile_id: profile, name, is_active: true, is_default: name !== 'Other department',
      });
      await tt(tenantId, 'payment_methods').insert({
        tenant: tenantId, client_id: clientId, billing_profile_id: profile,
        payment_method_id: method, last4, type: 'credit_card', is_deleted: false,
      });
      if (hasAutopayLedger) await tt(tenantId, 'billing_profile_autopay').insert({
        tenant: tenantId, client_id: clientId, billing_profile_id: profile, is_enabled: true, payment_method_id: method,
      });
      return { profile, method };
    };
    const allowed = await setup(own, 'Allowed', '4242');
    const sibling = await setup(own, 'Other department', '5151');
    const foreign = await setup(other, 'Another client', '6060');
    const actions = await import('../../../../packages/client-portal/src/actions/account');

    mockCurrentUser = withoutBilling;
    for (const call of [
      () => actions.getPaymentMethods(),
      () => actions.removePaymentMethod(allowed.method),
      () => actions.setDefaultPaymentMethod(allowed.method),
      () => actions.getClientPortalAutopayProfile(allowed.profile),
      () => actions.disableClientPortalAutopay(allowed.profile),
      () => actions.enrollClientPortalAutopay(allowed.profile, allowed.method, 'v1'),
      () => actions.startClientPortalCardSetup(allowed.profile),
      () => actions.completeClientPortalCardSetup('cs_fixture'),
    ]) {
      expect(await call()).toMatchObject({ messageKey: 'client-portal:errors.access.billingData' });
    }

    mockCurrentUser = withBilling;
    await expect(actions.disableClientPortalAutopay(foreign.profile)).rejects.toThrow('Billing profile not found');
    expect(await actions.getClientPortalAutopayProfile(foreign.profile)).toMatchObject({
      messageKey: 'client-portal:errors.account.billingProfileAccessDenied',
    });
    await expect(actions.startClientPortalCardSetup(foreign.profile)).rejects.toThrow('Billing profile is unavailable');
    await expect(actions.enrollClientPortalAutopay(allowed.profile, foreign.method, 'v1')).rejects.toThrow('Payment method not found');
    await expect(actions.removePaymentMethod(foreign.method)).rejects.toThrow('Payment method not found');
    await expect(actions.setDefaultPaymentMethod(foreign.method)).rejects.toThrow('Payment method not found');
    expect(await actions.getPaymentMethods(foreign.profile)).toEqual([]);
    if (hasAutopayLedger) expect(await tt(tenantId, 'billing_profile_autopay').where({ billing_profile_id: foreign.profile }).first())
      .toMatchObject({ is_enabled: true, payment_method_id: foreign.method });
    expect(await tt(tenantId, 'payment_methods').where({ payment_method_id: allowed.method }).first())
      .toMatchObject({ is_deleted: false });
    for (const spy of Object.values(paymentBridge)) expect(spy).not.toHaveBeenCalled();

    paymentBridge.inspectSavedPaymentMethodSetup.mockResolvedValueOnce({
      tenantId, clientId: other, billingProfileId: foreign.profile,
    });
    await expect(actions.completeClientPortalCardSetup('cs_foreign')).rejects.toThrow('Card setup does not belong to this client');
    expect(paymentBridge.completeSavedPaymentMethodSetup).not.toHaveBeenCalled();

    await tt(tenantId, 'client_portal_user_billing_profiles').insert({
      tenant: tenantId, user_id: withBilling.user_id, billing_profile_id: allowed.profile,
    });
    expect(await actions.getPaymentMethods()).toMatchObject([{ id: allowed.method, billingProfileId: allowed.profile }]);
    expect(await actions.getPaymentMethods(sibling.profile)).toEqual([]);
    await expect(actions.disableClientPortalAutopay(sibling.profile)).rejects.toThrow('You do not have access to that billing profile.');
    await expect(actions.removePaymentMethod(sibling.method)).rejects.toThrow('You do not have access to that billing profile.');
    await expect(actions.setDefaultPaymentMethod(sibling.method)).rejects.toThrow('You do not have access to that billing profile.');
    expect(paymentBridge.disableBillingProfileAutopay).not.toHaveBeenCalled();
    expect(paymentBridge.removeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(await tt(tenantId, 'payment_methods').where({ payment_method_id: sibling.method }).first())
      .toMatchObject({ is_deleted: false, is_default: false });
    expect(await actions.getClientPortalAutopayProfile(allowed.profile)).toEqual({ enabled: true });
    expect(paymentBridge.getAutopayProfileOverview).toHaveBeenCalledExactlyOnceWith(tenantId, allowed.profile);
    expect(await actions.setDefaultPaymentMethod(allowed.method)).toEqual({ success: true });
    expect(await tt(tenantId, 'payment_methods').where({ payment_method_id: allowed.method }).first())
      .toMatchObject({ is_default: true });
    expect(await actions.removePaymentMethod(allowed.method)).toEqual({ success: true });
    expect(await tt(tenantId, 'payment_methods').where({ payment_method_id: allowed.method }).first())
      .toMatchObject({ is_deleted: true });
  });

  it('T004 gates current usage and projects only client-safe bucket and service fields', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const noBilling = await addUser(tenantId, { permissions: [], userType: 'client', contactId });
    const canReadBilling = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const actions = await import('../../../../packages/client-portal/src/actions/client-portal-actions/client-billing');
    mockCurrentUser = noBilling;
    expect(await actions.getCurrentUsage()).toHaveProperty('permissionError');
    const serviceType = uuidv4();
    const service = uuidv4();
    const contract = uuidv4();
    const line = uuidv4();
    const bucket = uuidv4();
    const tenant = tenantId;
    await tt(tenant, 'service_types').insert({ tenant, id: serviceType, name: 'Usage service type' });
    await tt(tenant, 'service_catalog').insert({
      tenant, service_id: service, custom_service_type_id: serviceType, service_name: 'Managed usage',
      billing_method: 'hourly', default_rate: 7500, cost: 4321, cost_currency: 'EUR', vendor: 'Internal supplier', manufacturer: 'Internal manufacturer',
    });
    await tt(tenant, 'contracts').insert({ tenant, contract_id: contract, contract_name: 'Usage contract' });
    await tt(tenant, 'client_contracts').insert({ tenant, client_id: clientId, contract_id: contract, start_date: '2026-01-01', is_active: true });
    await tt(tenant, 'contract_lines').insert({ tenant, contract_line_id: line, contract_id: contract, contract_line_name: 'Usage line', contract_line_type: 'Bucket' });
    await tt(tenant, 'contract_line_services').insert({ tenant, contract_line_id: line, service_id: service });
    await tt(tenant, 'contract_line_buckets').insert({ tenant, contract_line_id: line, bucket_id: bucket, total_minutes: 10 });
    await tt(tenant, 'bucket_usage').insert({
      tenant, client_id: clientId, service_catalog_id: service, bucket_id: bucket, contract_line_id: line,
      period_start: db.raw("CURRENT_DATE - INTERVAL '1 day'"), period_end: db.raw("CURRENT_DATE + INTERVAL '1 day'"), minutes_used: 2, overage_minutes: 0,
    });

    mockCurrentUser = canReadBilling;
    const result = await actions.getCurrentUsage();
    expect(result).toMatchObject({ bucketUsage: { service_catalog_id: service, minutes_used: 2 }, services: [{ service_id: service, service_name: 'Managed usage' }] });
    expect(JSON.stringify(result)).not.toMatch(/"(tenant|cost|cost_currency|vendor|manufacturer|created_at|updated_at|client_id|contract_line_id)"|Internal supplier|Internal manufacturer/);
  }, 60_000);

  it('T009/T012/T017 enforces portal report identity and billing visibility and keeps MSP draft access', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClient = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const portal = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const noBilling = await addUser(tenantId, { permissions: [], userType: 'client', contactId });
    const msp = await addUser(tenantId, { permissions: [['billing', 'read'], ['time_entry', 'read']] });
    const billingOnly = await addUser(tenantId, { permissions: [['billing', 'read']] });
    const timeOnly = await addUser(tenantId, { permissions: [['time_entry', 'read']] });
    const date = new Date().toISOString().slice(0, 10);
    await tt(tenantId, 'invoices').insert([
      { tenant: tenantId, client_id: clientId, invoice_number: 'FINAL-A', invoice_date: date, due_date: date, total_amount: 12500, currency_code: 'EUR', status: 'sent', finalized_at: db.fn.now() },
      { tenant: tenantId, client_id: clientId, invoice_number: 'DRAFT-A', invoice_date: date, due_date: date, total_amount: 12500, currency_code: 'EUR', status: 'draft', finalized_at: null },
      { tenant: tenantId, client_id: otherClient, invoice_number: 'FINAL-B', invoice_date: date, due_date: date, total_amount: 12500, currency_code: 'EUR', status: 'sent', finalized_at: db.fn.now() },
    ]);
    await addQuote(tenantId, clientId);
    await addQuote(tenantId, clientId, 'approved');
    const { getRecentClientInvoices } = await import('../../../../packages/reporting/src/actions/report-actions/getRecentClientInvoices');
    const { getUsageDataMetrics } = await import('../../../../packages/reporting/src/actions/report-actions/getUsageDataMetrics');
    const { getRemainingBucketUnits } = await import('../../../../packages/reporting/src/actions/report-actions/getRemainingBucketUnits');
    const { getHoursByServiceType } = await import('../../../../packages/reporting/src/actions/report-actions/getHoursByServiceType');
    const { getRecentActivity, getDashboardMetrics } = await import('../../../../packages/client-portal/src/actions/client-portal-actions/dashboard');
    const range = { startDate: date, endDate: date };

    mockCurrentUser = noBilling;
    expect(await getRecentClientInvoices({ clientId })).toHaveProperty('permissionError');
    expect(await getUsageDataMetrics({ clientId, ...range })).toHaveProperty('permissionError');
    const metrics = await getDashboardMetrics();
    expect(metrics).toMatchObject({ canReadBilling: false });
    expect(metrics).not.toHaveProperty('pendingInvoices');
    const activity = await getRecentActivity();
    expect(Array.isArray(activity)).toBe(true);
    expect(activity).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'invoice' })]));
    expect(activity).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'quote' })]));

    mockCurrentUser = { ...portal, clientId: otherClient };
    expect(await getRecentClientInvoices({ clientId: otherClient })).toHaveProperty('permissionError');
    expect(await getUsageDataMetrics({ clientId: otherClient, ...range })).toHaveProperty('permissionError');
    expect(await getRecentClientInvoices({ clientId })).toMatchObject([{ invoice_number: 'FINAL-A', currency_code: 'EUR' }]);
    expect(await getUsageDataMetrics({ clientId, ...range })).toEqual([]);
    expect(await getHoursByServiceType({ clientId, ...range, groupByServiceType: false })).toHaveProperty('permissionError');
    expect(await getRemainingBucketUnits({ clientId, currentDate: date })).toHaveProperty('permissionError');
    expect(await getDashboardMetrics()).toMatchObject({ canReadBilling: true, pendingInvoices: 1 });
    const authorizedActivity = await getRecentActivity();
    expect(authorizedActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'invoice', name: 'FINAL-A', description: expect.stringContaining('€') }),
      expect.objectContaining({ type: 'quote' }),
    ]));

    mockCurrentUser = { ...portal, contact_id: undefined, clientId };
    expect(await getRecentClientInvoices({ clientId })).toHaveProperty('permissionError');
    mockCurrentUser = billingOnly;
    expect(await getHoursByServiceType({ clientId, ...range, groupByServiceType: false })).toHaveProperty('permissionError');
    mockCurrentUser = timeOnly;
    expect(await getRemainingBucketUnits({ clientId, currentDate: date })).toHaveProperty('permissionError');
    expect(await getRecentClientInvoices({ clientId })).toHaveProperty('permissionError');
    expect(await getUsageDataMetrics({ clientId, ...range })).toHaveProperty('permissionError');

    mockCurrentUser = msp;
    expect(await getRecentClientInvoices({ clientId })).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_number: 'FINAL-A' }),
      expect.objectContaining({ invoice_number: 'DRAFT-A' }),
    ]));
    expect(await getHoursByServiceType({ clientId, ...range, groupByServiceType: false })).toEqual([]);
    expect(await getRemainingBucketUnits({ clientId, currentDate: date })).toEqual([]);
  });

  describe('portal report billing-profile authorization', () => {
    const createFixture = async () => {
      const tenant = await createTenantFixture();
      const clientId = await addClient(tenant);
      const other = await addClient(tenant);
      const contactId = await addContact(tenant, clientId);
      const portal = await addUser(tenant, {
        permissions: [['billing', 'read'], ['ticket', 'read']], userType: 'client', contactId,
      });
      const defaultProfile = uuidv4();
      const secondaryProfile = uuidv4();
      await tt(tenant, 'client_billing_profiles').insert([
        { tenant, client_id: clientId, billing_profile_id: defaultProfile, name: 'Default', is_default: true },
        { tenant, client_id: clientId, billing_profile_id: secondaryProfile, name: 'Secondary', is_default: false },
      ]);
      const restrictTo = async (profile: string) => {
        await tt(tenant, 'client_portal_user_billing_profiles').where({ user_id: portal.user_id }).delete();
        await tt(tenant, 'client_portal_user_billing_profiles').insert({
          tenant, user_id: portal.user_id, billing_profile_id: profile,
        });
      };
      mockCurrentUser = portal;
      return { tenant, clientId, other, contactId, portal, defaultProfile, secondaryProfile, restrictTo };
    };

    it('refuses restricted organization usage before reading populated usage', async () => {
      const { tenant, clientId, other, contactId, portal, defaultProfile, secondaryProfile, restrictTo } = await createFixture();
      const date = '2026-02-12';
      const serviceId = uuidv4();
      const serviceTypeId = uuidv4();
      await tt(tenant, 'service_types').insert({ tenant, id: serviceTypeId, name: 'Metered usage' });
      await tt(tenant, 'service_catalog').insert({
        tenant, service_id: serviceId, service_name: 'Metered storage', billing_method: 'usage', default_rate: 500,
        custom_service_type_id: serviceTypeId,
      });
      for (const [profile, quantity] of [[defaultProfile, 7], [secondaryProfile, 13]] as const) {
        const contract = uuidv4();
        const line = uuidv4();
        await tt(tenant, 'contracts').insert({ tenant, contract_id: contract, contract_name: 'Usage contract', owner_client_id: clientId });
        await tt(tenant, 'client_contracts').insert({
          tenant, client_id: clientId, contract_id: contract, billing_profile_id: profile, start_date: date, is_active: true,
        });
        await tt(tenant, 'contract_lines').insert({
          tenant, contract_line_id: line, contract_id: contract, contract_line_name: 'Metered storage', contract_line_type: 'Usage',
        });
        await tt(tenant, 'usage_tracking').insert({
          tenant, client_id: clientId, contract_line_id: line, service_id: serviceId, usage_date: date, quantity,
        });
      }
      const { getUsageDataMetrics } = await import('../../../../packages/reporting/src/actions/report-actions/getUsageDataMetrics');
      const { getClientUsageMetrics } = await import('../../../../packages/client-portal/src/actions/client-portal-actions/client-billing-metrics');
      const range = { startDate: date, endDate: date };
      const input = { clientId, ...range };

      const combined = [{ service_id: serviceId, total_quantity: 20 }];
      expect(await getUsageDataMetrics(input)).toMatchObject(combined);
      expect(await getClientUsageMetrics(range)).toMatchObject(combined);
      mockCurrentUser = await addUser(tenant, { permissions: [['billing', 'read']], userType: 'internal' });
      expect(await getUsageDataMetrics(input)).toMatchObject(combined);
      mockCurrentUser = portal;
      expect(await getUsageDataMetrics({ ...input, clientId: other })).toHaveProperty('permissionError');
      mockCurrentUser = { ...portal, contact_id: undefined };
      expect(await getUsageDataMetrics(input)).toHaveProperty('permissionError');
      mockCurrentUser = await addUser(tenant, { permissions: [], userType: 'client', contactId });
      expect(await getUsageDataMetrics(input)).toHaveProperty('permissionError');

      mockCurrentUser = portal;
      await restrictTo(defaultProfile);
      expect(await getClientUsageMetrics(range)).toHaveProperty('permissionError');
      const queries: string[] = [];
      const recordQuery = ({ sql }: { sql: string }) => queries.push(sql);
      db.on('query', recordQuery);
      try {
        expect(await getUsageDataMetrics(input)).toHaveProperty('permissionError');
        expect(queries.some((sql) => sql.includes('usage_tracking'))).toBe(false);
      } finally {
        db.off('query', recordQuery);
      }
    });

    it('scopes invoice detail, activity and pending counts before limiting or aggregating', async () => {
      const { featureFlags } = await import('@alga-psa/core/server');
      const flagSpy = vi.spyOn(featureFlags, 'isEnabled').mockImplementation(async (flag) => flag === 'alga-pay');
      try {
      const { tenant, clientId, contactId, portal, defaultProfile, secondaryProfile, restrictTo } = await createFixture();
      const addInvoice = async (number: string, date: string, profile: string | null, final = true) => {
        await tt(tenant, 'invoices').insert({
          tenant, client_id: clientId, billing_profile_id: profile, invoice_number: number,
          invoice_date: date, due_date: date, updated_at: `${date}T12:00:00Z`, total_amount: 9500,
          status: final ? 'sent' : 'draft', finalized_at: final ? `${date}T12:00:00Z` : null,
        });
      };
      await addInvoice('INHERITED', '2026-02-01', null);
      await addInvoice('DEFAULT', '2026-02-02', defaultProfile);
      for (const [index, date] of ['2026-02-03', '2026-02-04', '2026-02-05'].entries()) {
        await addInvoice(`SECONDARY-${index}`, date, secondaryProfile);
      }
      await addInvoice('DRAFT-INHERITED', '2026-02-06', null, false);
      await addInvoice('DRAFT-SECONDARY-1', '2026-02-07', secondaryProfile, false);
      await addInvoice('DRAFT-SECONDARY-2', '2026-02-08', secondaryProfile, false);
      const boardId = uuidv4();
      const statusId = uuidv4();
      const priorityId = uuidv4();
      await tt(tenant, 'boards').insert({ tenant, board_id: boardId, board_name: 'Support' });
      await tt(tenant, 'statuses').insert({
        tenant, status_id: statusId, board_id: boardId, name: 'Open', status_type: 'ticket', order_number: 1, created_by: portal.user_id,
      });
      await tt(tenant, 'priorities').insert({
        tenant, priority_id: priorityId, priority_name: 'Normal', item_type: 'ticket', order_number: 1, created_by: portal.user_id,
      });
      await tt(tenant, 'tickets').insert({
        tenant, client_id: clientId, board_id: boardId, status_id: statusId, priority_id: priorityId,
        title: 'Visible support ticket', ticket_number: 'TEST-001', entered_by: portal.user_id, contact_name_id: contactId,
      });

      const { getRecentClientInvoices } = await import('../../../../packages/reporting/src/actions/report-actions/getRecentClientInvoices');
      const { getRecentActivity, getDashboardMetrics } = await import('../../../../packages/client-portal/src/actions/client-portal-actions/dashboard');
      const details = async (limit?: number) => {
        const invoices = await getRecentClientInvoices({ clientId, limit });
        if (!Array.isArray(invoices)) throw new Error('Expected invoice rows');
        return invoices.map(({ invoice_number }) => invoice_number);
      };
      const activityInvoices = async () => {
        const activity = await getRecentActivity();
        if (!Array.isArray(activity)) throw new Error('Expected dashboard activity');
        expect(activity).toContainEqual(expect.objectContaining({ type: 'ticket', name: 'Visible support ticket' }));
        return activity.filter((item) => item.type === 'invoice').map(({ name }) => name);
      };
      const secondaryInvoices = ['SECONDARY-2', 'SECONDARY-1', 'SECONDARY-0'];
      expect(await details()).toEqual([...secondaryInvoices, 'DEFAULT', 'INHERITED']);
      expect(await activityInvoices()).toEqual(secondaryInvoices);
      expect(await getDashboardMetrics()).toMatchObject({ canReadBilling: true, pendingInvoices: 3 });

      await restrictTo(defaultProfile);
      expect.soft(await details(1)).toEqual(['DEFAULT']);
      expect.soft(await details()).toEqual(['DEFAULT', 'INHERITED']);
      expect.soft(await activityInvoices()).toEqual(['DEFAULT', 'INHERITED']);
      expect.soft(await getDashboardMetrics()).toMatchObject({ canReadBilling: true, pendingInvoices: 1 });

      await restrictTo(secondaryProfile);
      expect.soft(await details()).toEqual(secondaryInvoices);
      expect.soft(await activityInvoices()).toEqual(secondaryInvoices);
      expect.soft(await getDashboardMetrics()).toMatchObject({ canReadBilling: true, pendingInvoices: 2 });

      mockCurrentUser = await addUser(tenant, { permissions: [['ticket', 'read']], userType: 'client', contactId });
      expect(await getRecentClientInvoices({ clientId })).toHaveProperty('permissionError');
      expect(await activityInvoices()).toEqual([]);
      const metrics = await getDashboardMetrics();
      expect(metrics).toMatchObject({ canReadBilling: false });
      expect(metrics).not.toHaveProperty('pendingInvoices');
      } finally {
        flagSpy.mockRestore();
      }
    });
  });

  it.each([
    { fallback: false, redaction: 'clients.billing_email', hideClient: true, hideContact: false },
    { fallback: true, redaction: 'client_locations.email', hideClient: true, hideContact: false },
    { fallback: false, redaction: 'client_locations.email', hideClient: false, hideContact: false },
    { fallback: true, redaction: 'clients.billing_email', hideClient: false, hideContact: false },
    { fallback: false, redaction: 'contacts.email', hideClient: false, hideContact: true },
    ...['quotes.', 'billing.', 'values.quotes.', 'values.billing.'].flatMap((prefix) => [
      { fallback: false, redaction: `${prefix}billing_email`, hideClient: true, hideContact: false },
      { fallback: true, redaction: `${prefix}billing_email`, hideClient: false, hideContact: false },
      { fallback: true, redaction: `${prefix}location_email`, hideClient: true, hideContact: false },
      { fallback: false, redaction: `${prefix}location_email`, hideClient: false, hideContact: false },
      { fallback: false, redaction: `${prefix}contact_email`, hideClient: false, hideContact: true },
      { fallback: true, redaction: `${prefix}contact_email`, hideClient: false, hideContact: true },
    ]),
    { fallback: true, redaction: 'quotes.description', hideClient: false, hideContact: false },
    { fallback: false, redaction: null, hideClient: false, hideContact: false },
    { fallback: true, redaction: null, hideClient: false, hideContact: false },
  ])('T005 projects staff document data, HTML and PDF with fallback=$fallback and redaction=$redaction',
    async ({ fallback, redaction, hideClient, hideContact }) => {
      const { getQuoteForRendering, renderQuotePreview, downloadQuotePdf } =
        await import('@alga-psa/billing/actions/quoteActions');
      const { PDFGenerationService } = await import('@alga-psa/billing/services/pdfGenerationService');
      const tenant = await createTenantFixture();
      const client = await addClient(tenant);
      const contact = await addContact(tenant, client);
      const { quoteId } = await addQuote(tenant, client, 'draft');
      mockCurrentUser = await addUser(tenant, { permissions: [['billing', 'read']] });
      const billingEmail = 'render-billing-only@example.test';
      const locationEmail = 'render-location-only@example.test';
      const contactEmail = 'render-contact-only@example.test';
      const description = 'Unique render description fixture';
      await tt(tenant, 'clients').where({ client_id: client }).update({ billing_email: fallback ? null : billingEmail });
      await tt(tenant, 'contacts').where({ contact_name_id: contact }).update({ email: contactEmail });
      await tt(tenant, 'client_locations').insert({
        tenant, client_id: client, location_id: uuidv4(), location_name: 'Billing office',
        is_default: true, is_billing_address: true, email: locationEmail,
        address_line1: '123 Test Lane', city: 'Test city', country_code: 'US', country_name: 'United States',
      });

      const templateId = uuidv4();
      const templateAst: TemplateAst = {
        kind: 'invoice-template-ast',
        version: TEMPLATE_AST_VERSION,
        layout: {
          id: 'root', type: 'document',
          children: ['client.email', 'contact.email', 'description', 'scope_of_work'].map((path) => ({
            id: path, type: 'text', content: { type: 'path', path },
          })),
        },
      };
      await tt(tenant, 'quote_document_templates').insert({
        tenant, template_id: templateId, name: 'Document projection fixture', version: 1, templateAst,
      });
      await tt(tenant, 'quotes').where({ quote_id: quoteId }).update({ description, contact_id: contact, template_id: templateId });
      actionBundleRules.set(tenant, (action) => action === 'read' && redaction ? [{
        id: 'render-policy', resource: 'billing', action, templateKey: 'selected_clients',
        selectedClientIds: [client], redactedFields: [redaction],
      }] : []);

      // Capture the complete document sent to the PDF renderer without invoking Chromium.
      const print = vi.spyOn(PDFGenerationService.prototype as unknown as {
        generatePDFBuffer: (html: string) => Promise<Buffer>;
      }, 'generatePDFBuffer').mockResolvedValue(Buffer.from('fixture PDF'));
      try {
        const data = JSON.stringify(await getQuoteForRendering(quoteId));
        const preview = await renderQuotePreview(quoteId);
        expect(preview).toHaveProperty('html');
        expect(await downloadQuotePdf(quoteId)).toHaveProperty('pdfData');
        expect(print).toHaveBeenCalledOnce();
        for (const output of [data, JSON.stringify(preview), print.mock.calls[0][0]]) {
          expect(output).not.toContain(fallback ? billingEmail : locationEmail);
          const clientEmail = fallback ? locationEmail : billingEmail;
          if (hideClient) expect.soft(output).not.toContain(clientEmail);
          else expect(output).toContain(clientEmail);
          if (hideContact) expect.soft(output).not.toContain(contactEmail);
          else expect(output).toContain(contactEmail);
          expect(output.split(description)).toHaveLength(redaction === 'quotes.description' ? 1 : 3);
        }
      } finally {
        print.mockRestore();
      }
    },
  );

  it.each(['hidden status', 'denied read'])('T018 staff send refuses an invalid transition with %s', async (access) => {
    const { sendQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const { mint } = await import('../../../../packages/billing/src/services/quoteAccessLinks');
    const tenant = await createTenantFixture();
    const client = await addClient(tenant);
    const { quoteId } = await addQuote(tenant, client, 'rejected');
    mockCurrentUser = await addUser(tenant, { permissions: [['billing', 'update'], ['billing', 'read']] });
    actionBundleRules.set(tenant, (action) => action === 'read' ? [{
      id: 'read-policy', resource: 'billing', action, templateKey: 'selected_clients',
      selectedClientIds: [access === 'denied read' ? uuidv4() : client], redactedFields: ['quotes.status'],
    }] : []);
    await mint(db, tenant, {
      quote: await quoteRow(tenant, quoteId),
      recipient: { contactId: null, email: 'staff-rejection@example.test' },
    });
    const links = tt(tenant, 'quote_access_links').where({ quote_id: quoteId });
    const before = await quoteRow(tenant, quoteId);
    const linksBefore = await links.clone();
    sendQuoteEmail.mockClear();
    publishQuoteEvent.mockClear();

    const result = await sendQuote(quoteId, { email_addresses: ['staff-attempt@example.test'] });
    if (access === 'denied read') expect(result).toMatchObject({ permissionError: 'Permission denied for quote action' });
    else expect(result).toMatchObject({ actionError: 'Invalid quote status transition' });
    expect(JSON.stringify(result)).not.toContain('rejected');
    expect(await quoteRow(tenant, quoteId)).toEqual(before);
    expect(await links).toEqual(linksBefore);
    expect(await tt(tenant, 'quote_activities').where({ quote_id: quoteId })).toHaveLength(0);
    expect(sendQuoteEmail).not.toHaveBeenCalled();
    expect(publishQuoteEvent).not.toHaveBeenCalled();
  });

  describe.each(['resendQuote', 'sendQuoteReminder'] as const)('%s validity', (operation) => {
    it.each(['yesterday', 'today', 'tomorrow', 'no expiry'] as const)('checks %s before delivery', async (validity) => {
      const { [operation]: run } = await import('@alga-psa/billing/actions/quoteActions');
      const { mint } = await import('../../../../packages/billing/src/services/quoteAccessLinks');
      const tenant = await createTenantFixture();
      const client = await addClient(tenant);
      const { quoteId } = await addQuote(tenant, client);
      mockCurrentUser = await addUser(tenant, { permissions: [['billing', 'read'], ['billing', 'update']] });
      sendQuoteEmail.mockReset().mockResolvedValue({ success: true, messageId: 'test-send' });
      publishQuoteEvent.mockClear();
      const validUntil = new Date();
      validUntil.setUTCDate(validUntil.getUTCDate() + (validity === 'yesterday' ? -1 : validity === 'tomorrow' ? 1 : 0));
      await tt(tenant, 'quotes').where({ quote_id: quoteId }).update({
        valid_until: validity === 'no expiry' ? null : validUntil.toISOString().slice(0, 10),
      });
      const recipient = { contactId: null, email: 'expiry-check@example.test' };
      const { link } = await mint(db, tenant, {
        quote: { ...(await quoteRow(tenant, quoteId)), valid_until: null },
        recipient,
      });
      const invoke = () => run(quoteId, { email_addresses: [recipient.email] });
      const deliveryType = operation === 'resendQuote' ? 'resent' : 'reminder_sent';

      if (validity === 'yesterday') {
        // Assert the committed state before a second call can trigger any expiry.
        expect(await invoke()).toMatchObject({ actionError: 'Invalid quote status transition' });
        expect(await quoteRow(tenant, quoteId)).toMatchObject({ status: 'expired', expired_at: expect.anything() });
        const links = await tt(tenant, 'quote_access_links').where({ quote_id: quoteId });
        expect(links).toMatchObject([{ link_id: link.link_id, revoked_at: expect.anything(), revoked_reason: 'cancelled' }]);
        expect(sendQuoteEmail).not.toHaveBeenCalled();
        expect(await activities(tenant, quoteId, deliveryType)).toHaveLength(0);
        expect(await invoke()).toMatchObject({ actionError: 'Invalid quote status transition' });
        expect(await activities(tenant, quoteId, 'expired')).toMatchObject([{
          description: 'Quote automatically expired on access',
          performed_by: null,
          metadata: { previous_status: 'sent' },
        }]);
        expect(publishQuoteEvent.mock.calls.map(([event]) => event.eventType)).toEqual(['QUOTE_EXPIRED']);
      } else {
        expect(await invoke()).toMatchObject({ status: 'sent' });
        expect(await quoteRow(tenant, quoteId)).toMatchObject({ status: 'sent', expired_at: null });
        expect(sendQuoteEmail).toHaveBeenCalledTimes(1);
        expect(await activities(tenant, quoteId, deliveryType)).toHaveLength(1);
        expect(await activities(tenant, quoteId, 'expired')).toHaveLength(0);
      }
    });
  });

  it.each([
    { redactedFields: [], hideRecipient: false, hideStatus: false },
    { redactedFields: ['contacts.email'], hideRecipient: true, hideStatus: false },
    { redactedFields: ['billing.status'], hideRecipient: false, hideStatus: true },
    { redactedFields: ['client_locations.email', 'values.status'], hideRecipient: true, hideStatus: true },
    { redactedFields: ['recipients'], hideRecipient: true, hideStatus: false },
    { redactedFields: ['values.recipients'], hideRecipient: true, hideStatus: false },
    { redactedFields: ['quotes.recipients'], hideRecipient: true, hideStatus: false },
    { redactedFields: ['billing.recipients'], hideRecipient: true, hideStatus: false },
  ])('projects persisted audit copies on staff detail and version reads under $redactedFields',
    async ({ redactedFields, hideRecipient, hideStatus }) => {
      const { getQuote, listQuoteVersions } = await import('@alga-psa/billing/actions/quoteActions');
      const tenant = await createTenantFixture();
      const client = await addClient(tenant);
      const { quoteId } = await addQuote(tenant, client);
      mockCurrentUser = await addUser(tenant, { permissions: [['billing', 'read']] });
      const recipient = 'staff-audit@example.test';
      await tt(tenant, 'quote_activities').insert([
        { tenant, quote_id: quoteId, activity_type: 'resent', description: `Quote resent to ${recipient}`,
          metadata: { recipients: [recipient], email_sent: true, message_id: `message-for-${recipient}` } },
        { tenant, quote_id: quoteId, activity_type: 'reminder_sent', description: 'Quote reminder attempted',
          metadata: { failed_recipients: [recipient], deliveries: [{ email: recipient, error: `Refused ${recipient}` }] } },
        { tenant, quote_id: quoteId, activity_type: 'status_changed', description: 'Quote status changed from draft to approved',
          metadata: { previous_status: 'draft', next_status: 'approved' } },
      ]);
      actionBundleRules.set(tenant, () => [{
        id: 'audit-view', resource: 'billing', action: 'read', templateKey: 'selected_clients',
        selectedClientIds: [client], redactedFields,
      }]);
      const detail = await getQuote(quoteId);
      const versions = await listQuoteVersions(quoteId);
      for (const response of [detail, versions]) {
        const serialized = JSON.stringify(response);
        expect(serialized).toContain('quote_activities');
        expect(serialized).toContain('activity_id');
        if (hideRecipient) {
          expect(serialized).not.toContain(recipient);
          expect(serialized).not.toContain('Refused');
          expect(serialized).not.toContain('failed_recipients');
        } else {
          expect(serialized).toContain(`Refused ${recipient}`);
          expect(serialized).toContain(`message-for-${recipient}`);
          if (!hideStatus) expect(serialized).toContain(`Quote resent to ${recipient}`);
        }
        if (hideStatus) {
          expect(serialized).not.toMatch(/draft|approved/);
        } else if (redactedFields.length === 0) {
          expect(serialized).toContain('Quote status changed from draft to approved');
        }
      }
      expect(await activities(tenant, quoteId, 'resent')).toMatchObject([{
        description: `Quote resent to ${recipient}`, metadata: { recipients: [recipient] },
      }]);
    },
  );
  it('portal_user accept with optional selections: accepted_by = user, one portal decision row, hook once', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const portalUser = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const { quoteId, optional } = await addQuote(tenantId, clientId);

    const result: any = await decide({
      tenantId, quoteId, action: 'accept',
      context: { contentFingerprint: await loadFingerprint(tenantId, quoteId) },
      actor: { kind: 'portal_user', userId: portalUser.user_id },
      selections: { selectedOptionalQuoteItemIds: [] },
    });

    expect(result.status).toBe('decided');
    const row = await quoteRow(tenantId, quoteId);
    expect(row.status).toBe('accepted');
    expect(row.accepted_by).toBe(portalUser.user_id);
    expect(Number(row.subtotal)).toBe(15000); // optional deselected, totals recalculated
    const item = await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).first();
    expect(item.is_selected).toBe(false);

    const rows = await decisions(tenantId, quoteId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      decision: 'accepted', method: 'portal', actor_user_id: portalUser.user_id, contact_id: null, link_id: null,
    });
    expect(rows[0].selections).toEqual({
      selected_optional_quote_item_ids: [],
      deselected_optional_quote_item_ids: [optional],
    });

    const [accepted] = await activities(tenantId, quoteId, 'accepted');
    expect(accepted.description).toBe('Quote accepted by client for MSP review');
    expect(accepted.performed_by).toBe(portalUser.user_id);
    expect(accepted.metadata).toEqual({
      selected_optional_quote_item_ids: [],
      deselected_optional_quote_item_ids: [optional],
      decision_id: rows[0].decision_id,
    });
    expect(await activities(tenantId, quoteId, 'status_changed')).toHaveLength(1);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);
  });

  it('portal_user reject with a comment', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const portalUser = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const { quoteId } = await addQuote(tenantId, clientId);

    const result: any = await decide({
      tenantId, quoteId, action: 'reject',
      context: { contentFingerprint: await loadFingerprint(tenantId, quoteId) },
      actor: { kind: 'portal_user', userId: portalUser.user_id },
      comment: ' Budget is not approved yet. ',
    });

    expect(result.status).toBe('decided');
    const row = await quoteRow(tenantId, quoteId);
    expect(row).toMatchObject({ status: 'rejected', rejection_reason: 'Budget is not approved yet.', accepted_by: null });
    expect(row.rejected_at).toBeTruthy();
    const rows = await decisions(tenantId, quoteId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'rejected', method: 'portal', comment: 'Budget is not approved yet.' });
    const [rejected] = await activities(tenantId, quoteId, 'rejected');
    expect(rejected.description).toBe('Quote rejected by client');
    expect(rejected.metadata).toEqual({ rejection_reason: 'Budget is not approved yet.', decision_id: rows[0].decision_id });
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it.each(['accept', 'reject'] as const)('T007 declines missing and stale portal %s fingerprints without writes', async (action) => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const user = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const { quoteId, optional } = await addQuote(tenantId, clientId);
    const input = {
      tenantId, quoteId, action, actor: { kind: 'portal_user', userId: user.user_id },
      comment: 'Customer comment',
      selections: { selectedOptionalQuoteItemIds: [] },
    };
    const fingerprint = await loadFingerprint(tenantId, quoteId);
    expect(await decide(input)).toEqual({ status: 'changed' });
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ client_notes: 'Revised terms' });
    expect(await decide({ ...input, context: { contentFingerprint: fingerprint } })).toEqual({ status: 'changed' });
    expect((await quoteRow(tenantId, quoteId)).status).toBe('sent');
    expect(await decisions(tenantId, quoteId)).toEqual([]);
    expect(await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).first()).toMatchObject({ is_selected: true });
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it('T023 waits for an item edit after locking the quote and recomputes before writing', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const user = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const { quoteId, optional } = await addQuote(tenantId, clientId);
    const fingerprint = await loadFingerprint(tenantId, quoteId);
    const editor = await db.transaction();
    await tenantDb(editor, tenantId).table('quote_items')
      .where({ quote_item_id: optional }).update({ unit_price: 7000 });
    const decisionQueries: string[] = [];
    let itemLockIssued!: () => void;
    const itemLock = new Promise<void>((resolve) => { itemLockIssued = resolve; });
    const pending = db.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '5s'");
      trx.on('query', ({ sql }) => {
        decisionQueries.push(sql);
        if (sql.includes('"quote_items"') && sql.includes('for update')) itemLockIssued();
      });
      const { decideQuote } = await import('@alga-psa/billing/services');
      return decideQuote({
        tenantId, quoteId, action: 'accept', actor: { kind: 'portal_user', userId: user.user_id },
        selections: { selectedOptionalQuoteItemIds: [] },
        context: { contentFingerprint: fingerprint },
      }, trx);
    });
    try {
      const state = await Promise.race([
        itemLock.then(() => 'locked'),
        pending.then(() => 'finished', (error: Error) => `${error.message} after ${decisionQueries.join('; ')}`),
      ]);
      expect(state).toBe('locked');
    } finally {
      await editor.commit();
    }
    expect(await pending).toEqual({ status: 'changed' });
    const quoteLock = decisionQueries.findIndex((sql) => sql.includes('"quotes"') && sql.includes('for update'));
    const itemLockIndex = decisionQueries.findIndex((sql) => sql.includes('"quote_items"') && sql.includes('for update'));
    const itemProjection = decisionQueries.findIndex((sql) => sql.includes('"quote_items"') && !sql.includes('for update'));
    expect(quoteLock).toBeGreaterThanOrEqual(0);
    expect(itemLockIndex).toBeGreaterThan(quoteLock);
    expect(itemProjection).toBeGreaterThan(itemLockIndex);
    expect(decisionQueries.some((sql) => /^(insert|update) /.test(sql))).toBe(false);
    expect(await decisions(tenantId, quoteId)).toEqual([]);
    expect((await quoteRow(tenantId, quoteId)).status).toBe('sent');
    expect(await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).first()).toMatchObject({ is_selected: true });
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it('T005/T006 lists and reads only published client-safe quote data', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const actions = await import('../../../../packages/client-portal/src/actions/client-portal-actions/client-billing');
    const absent = await actions.getClientQuoteById(uuidv4());
    let approved: Awaited<ReturnType<typeof addQuote>> | undefined;
    for (const status of ['draft', 'pending_approval', 'approved']) {
      const fixture = await addQuote(tenantId, clientId, status);
      expect(await actions.getClientQuoteById(fixture.quoteId)).toEqual(absent);
      expect(await actions.getLocationsForClientQuote(fixture.quoteId)).toEqual(absent);
      expect(await actions.downloadClientQuotePdf(fixture.quoteId)).toEqual(await actions.downloadClientQuotePdf(uuidv4()));
      if (status === 'approved') approved = fixture;
    }

    if (!approved) throw new Error('Expected an approved quote fixture');
    const { quoteId, optional } = approved;
    const { default: Quote } = await import('@alga-psa/billing/models/quote');
    // Exercise the durable publication transition used by sendQuote without
    // dispatching an email or starting Chromium to generate a PDF.
    const published = await Quote.update(db, tenantId, quoteId, { status: 'sent', sent_at: new Date().toISOString() });
    const { buildDocumentFileName } = await import('@alga-psa/core/fileNames');
    const documentName = buildDocumentFileName(published.title, `Quote_${published.quote_number ?? quoteId}`);
    const fileId = uuidv4();
    const documentId = uuidv4();
    await tt(tenantId, 'external_files').insert({
      tenant: tenantId, file_id: fileId, file_name: documentName, original_name: documentName, file_size: 10,
      mime_type: 'application/pdf', storage_path: 'test/issued-quote.pdf', uploaded_by_id: mockCurrentUser.user_id,
    });
    await tt(tenantId, 'documents').insert({
      tenant: tenantId, document_id: documentId, document_name: documentName, file_id: fileId,
      user_id: mockCurrentUser.user_id, created_by: mockCurrentUser.user_id, is_client_visible: true,
    });
    await tt(tenantId, 'document_associations').insert({
      tenant: tenantId, document_id: documentId, entity_id: quoteId, entity_type: 'quote',
    });
    expect(await actions.downloadClientQuotePdf(quoteId)).toMatchObject({ success: true, fileId });
    const quoteLocationId = uuidv4();
    const address = {
      tenant: tenantId, client_id: clientId, is_active: true,
      address_line1: '1 Example Way', city: 'Testville', country_code: 'US', country_name: 'United States',
    };
    await tt(tenantId, 'client_locations').insert([
      { ...address, location_id: quoteLocationId, location_name: 'Quoted site', email: 'private@example.test' },
      { ...address, location_id: uuidv4(), location_name: 'Unrelated site' },
    ]);
    await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).update({ location_id: quoteLocationId });
    const locations = await actions.getLocationsForClientQuote(quoteId);
    expect(locations).toMatchObject([{ location_id: quoteLocationId, location_name: 'Quoted site' }]);
    expect(JSON.stringify(locations)).not.toContain('private@example.test');
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({
      viewed_at: db.fn.now(), internal_notes: 'Internal commercial guidance',
    });
    await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).update({ cost: 1729, cost_currency: 'EUR' });
    for (const status of ['accepted', 'rejected', 'expired']) await addQuote(tenantId, clientId, status);
    const list = await actions.getClientQuotes();
    const detail = await actions.getClientQuoteById(quoteId);
    expect(list).toHaveLength(4);
    expect(detail).toMatchObject({
      quote_id: quoteId,
      contentFingerprint: expect.any(String),
      locations,
      quote_items: expect.arrayContaining([expect.objectContaining({ quote_item_id: optional, tax_rate_if_included: expect.any(Number) })]),
    });
    expect(JSON.stringify({ list, detail })).not.toMatch(/internal_notes|Internal commercial guidance|cost_currency|created_by|quote_activities|"cost"/);
  });

  it('portal_user without billing:read, or for another client\'s quote, is refused and writes nothing', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const noPerm = await addUser(tenantId, { permissions: [], userType: 'client', contactId });
    const { quoteId } = await addQuote(tenantId, clientId);
    const other = await addQuote(tenantId, otherClientId);

    expect(await decide({ tenantId, quoteId, action: 'accept', actor: { kind: 'portal_user', userId: noPerm.user_id } }))
      .toEqual({ status: 'forbidden', reason: 'no_billing_permission' });

    const withPerm = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    expect(await decide({ tenantId, quoteId: other.quoteId, action: 'accept', actor: { kind: 'portal_user', userId: withPerm.user_id } }))
      .toEqual({ status: 'not_found' });

    expect((await quoteRow(tenantId, quoteId)).status).toBe('sent');
    expect(await tt(tenantId, 'quote_decisions')).toHaveLength(0);
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it('wrong-tenant actors are refused: a portal user or link contact from tenant A cannot decide tenant B\'s quote', async () => {
    const tenantA = await createTenantFixture();
    const tenantB = await createTenantFixture();
    const clientA = await addClient(tenantA);
    const clientB = await addClient(tenantB);
    const contactA = await addContact(tenantA, clientA);
    const userA = await addUser(tenantA, { permissions: [['billing', 'read']], userType: 'client', contactId: contactA });
    const quoteB = await addQuote(tenantB, clientB);

    // Acting inside tenant B: the tenant A user does not exist there.
    const asUserInB = await decide({ tenantId: tenantB, quoteId: quoteB.quoteId, action: 'accept', actor: { kind: 'portal_user', userId: userA.user_id } });
    expect(asUserInB.status).toBe('forbidden');
    // Acting inside tenant A: tenant B's quote does not exist there.
    expect(await decide({ tenantId: tenantA, quoteId: quoteB.quoteId, action: 'accept', actor: { kind: 'portal_user', userId: userA.user_id } }))
      .toEqual({ status: 'not_found' });
    // A tenant A contact on a link, against tenant B's quote.
    expect(await decide({ tenantId: tenantB, quoteId: quoteB.quoteId, action: 'accept', actor: { kind: 'access_link', linkId: uuidv4(), contactId: contactA, email: 'x@example.com' } }))
      .toEqual({ status: 'not_found' });

    expect((await quoteRow(tenantB, quoteB.quoteId)).status).toBe('sent');
    expect(await tt(tenantB, 'quote_decisions')).toHaveLength(0);
    expect(await tt(tenantA, 'quote_decisions')).toHaveLength(0);
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it('access_link actor whose contact has no users row: accepted, accepted_by NULL, decision row carries link/contact/signer/ip/ua', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const linkId = uuidv4();
    const { quoteId, optional } = await addQuote(tenantId, clientId);
    expect(await tt(tenantId, 'users').where({ contact_id: contactId })).toHaveLength(0);

    const result: any = await decide({
      tenantId, quoteId, action: 'accept',
      actor: { kind: 'access_link', linkId, contactId, email: 'casey@example.com' },
      selections: { selectedOptionalQuoteItemIds: [optional] },
      signer: { name: 'Casey Contact', email: 'casey@example.com', title: 'CFO' },
      context: { ip: '203.0.113.9', userAgent: 'vitest/1.0', agreementTextHash: 'sha256:abc' },
    });

    expect(result.status).toBe('decided');
    const row = await quoteRow(tenantId, quoteId);
    expect(row.status).toBe('accepted');
    expect(row.accepted_by).toBeNull();
    expect(row.accepted_at).toBeTruthy();
    const [decision] = await decisions(tenantId, quoteId);
    expect(decision).toMatchObject({
      decision: 'accepted', method: 'email_link', actor_user_id: null, contact_id: contactId, link_id: linkId,
      signer_name: 'Casey Contact', signer_email: 'casey@example.com', signer_title: 'CFO',
      ip: '203.0.113.9', user_agent: 'vitest/1.0', agreement_text_hash: 'sha256:abc',
    });
    const [accepted] = await activities(tenantId, quoteId, 'accepted');
    expect(accepted.performed_by).toBeNull();
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);
  });

  it('access_link actor: a contact from another client, a template and a draft are refused', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const foreignContact = await addContact(tenantId, otherClientId);
    const { quoteId } = await addQuote(tenantId, clientId);
    const template = await addQuote(tenantId, clientId);
    await tt(tenantId, 'quotes').where({ quote_id: template.quoteId }).update({ is_template: true });
    const draft = await addQuote(tenantId, clientId, 'draft');
    const actor = { kind: 'access_link', linkId: uuidv4(), email: 'x@example.com' };

    expect(await decide({ tenantId, quoteId, action: 'accept', actor: { ...actor, contactId: foreignContact } }))
      .toEqual({ status: 'not_found' });
    expect(await decide({ tenantId, quoteId: template.quoteId, action: 'accept', actor })).toEqual({ status: 'not_found' });
    expect(await decide({ tenantId, quoteId: draft.quoteId, action: 'accept', actor })).toEqual({ status: 'not_found' });
    expect(await decide({ tenantId: uuidv4(), quoteId, action: 'accept', actor })).toEqual({ status: 'not_found' });
    expect(await tt(tenantId, 'quote_decisions')).toHaveLength(0);
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it('msp_user via markQuoteAccepted: method msp_marked and the pre-existing activity text/metadata', async () => {
    const { markQuoteAccepted } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const me = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const { quoteId } = await addQuote(tenantId, clientId);
    mockCurrentUser = me;

    const result: any = await markQuoteAccepted(quoteId, '  Verbal OK on the phone  ');

    expect(result.status).toBe('accepted');
    const row = await quoteRow(tenantId, quoteId);
    expect(row.accepted_by).toBe(me.user_id);
    const [decision] = await decisions(tenantId, quoteId);
    expect(decision).toMatchObject({ decision: 'accepted', method: 'msp_marked', actor_user_id: me.user_id, comment: 'Verbal OK on the phone' });
    const [accepted] = await activities(tenantId, quoteId, 'accepted');
    expect(accepted.description).toBe('Quote marked as accepted by MSP on behalf of the client: Verbal OK on the phone');
    expect(accepted.performed_by).toBe(me.user_id);
    expect(accepted.metadata).toEqual({
      accepted_via: 'msp',
      accepted_by: me.user_id,
      accepted_at: row.accepted_at.toISOString(),
      note: 'Verbal OK on the phone',
      decision_id: decision.decision_id,
    });
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);
  });

  it('T001/T002 fails closed and uses one read decision per list row for totals and projection', async () => {
    const { getQuote, listQuotes, updateQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const { quoteId } = await addQuote(tenantId, clientId, 'draft');
    await addQuote(tenantId, otherClientId, 'draft');
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ internal_notes: 'Private note' });
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const fault = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      actionBundleRules.set(tenantId, () => { throw new Error('Quote rule lookup fault'); });
      await expect(getQuote(quoteId)).rejects.toThrow('Quote authorization rules are unavailable');
      await expect(listQuotes()).rejects.toThrow('Quote authorization rules are unavailable');
      await expect(updateQuote(quoteId, { title: 'Denied change' })).rejects.toThrow('Quote authorization rules are unavailable');
      expect((await quoteRow(tenantId, quoteId)).title).toBe('Decision fixture');
    } finally {
      fault.mockRestore();
    }
    const calls = vi.fn((action: string) => [{
      id: 'portfolio', resource: 'billing', action, templateKey: 'selected_clients',
      selectedClientIds: [clientId], redactedFields: ['internal_notes'],
    }]);
    actionBundleRules.set(tenantId, calls);
    const page = await listQuotes();
    expect(page.total).toBe(1);
    expect(page.data.map((quote) => quote.quote_id)).toEqual([quoteId]);
    expect(page.data[0]).not.toHaveProperty('internal_notes');
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('authorizes quote copy sources for read and proposed destinations for create', async () => {
    const actions = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const sourceClient = await addClient(tenantId);
    const destinationClient = await addClient(tenantId);
    const { quoteId: templateId } = await addQuote(tenantId, sourceClient, 'draft');
    const { quoteId: sourceQuoteId } = await addQuote(tenantId, sourceClient, 'draft');
    await tt(tenantId, 'quotes').where({ quote_id: templateId }).update({ is_template: true, status: null });
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'create']] });
    const input = {
      client_id: destinationClient, title: 'From authorized source',
      quote_date: '2026-12-01', valid_until: '2027-01-01',
    };
    const setCopyScopes = (readClients: string[], createClients: string[]) => actionBundleRules.set(tenantId, () => [
      { id: 'read', resource: 'billing', action: 'read', templateKey: 'selected_clients', selectedClientIds: readClients },
      { id: 'create', resource: 'billing', action: 'create', templateKey: 'selected_clients', selectedClientIds: createClients },
    ]);
    const count = async () => (await tt(tenantId, 'quotes').count('* as total').first())?.total;
    const before = await count();

    setCopyScopes([sourceClient, destinationClient], [sourceClient]);
    await expect(actions.createQuoteFromTemplate(templateId, input)).resolves.toHaveProperty('permissionError');
    await expect(actions.saveQuoteAsTemplate(sourceQuoteId)).resolves.toHaveProperty('permissionError');
    expect(await count()).toBe(before);

    setCopyScopes([destinationClient], [destinationClient]);
    await expect(actions.createQuoteFromTemplate(templateId, input)).resolves.toHaveProperty('permissionError');
    expect(await count()).toBe(before);

    setCopyScopes([sourceClient, destinationClient], [destinationClient]);
    await expect(actions.duplicateQuote(sourceQuoteId)).resolves.toHaveProperty('permissionError');
    expect(await count()).toBe(before);
    await expect(actions.createQuoteFromTemplate(templateId, input)).resolves.toMatchObject({
      client_id: destinationClient, status: 'draft', created_by: mockCurrentUser.user_id,
    });

    actionBundleRules.set(tenantId, (action) => action === 'create' ? [{
      id: 'new-owner', resource: 'billing', action, templateKey: 'own',
    }] : []);
    // The source has no creator. The copy is owned by the actor.
    await expect(actions.duplicateQuote(sourceQuoteId)).resolves.toMatchObject({
      client_id: sourceClient, created_by: mockCurrentUser.user_id,
    });
    await expect(actions.saveQuoteAsTemplate(sourceQuoteId)).resolves.toMatchObject({
      client_id: null, is_template: true, created_by: mockCurrentUser.user_id,
    });
  });

  it('T003/T004 validates action writes and ignores historically foreign render locations', async () => {
    const { addQuoteItem, updateQuoteItem, getQuoteForRendering } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const { quoteId, required } = await addQuote(tenantId, clientId, 'draft');
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const [local, foreign] = await tt(tenantId, 'client_locations').insert([
      { tenant: tenantId, client_id: clientId, location_id: uuidv4(), city: 'Test city', country_code: 'US', country_name: 'United States', location_name: 'Visible office', address_line1: 'Local address' },
      { tenant: tenantId, client_id: otherClientId, location_id: uuidv4(), city: 'Test city', country_code: 'US', country_name: 'United States', location_name: 'Private foreign office', address_line1: 'Private foreign address' },
    ]).returning('location_id');
    const input = { quote_id: quoteId, description: 'Line', quantity: 1, unit_price: 10 };
    expect(await addQuoteItem({ ...input, location_id: foreign.location_id } as any)).toHaveProperty('actionError');
    expect(await updateQuoteItem(required, { location_id: foreign.location_id })).toHaveProperty('actionError');
    expect(await addQuoteItem({ ...input, location_id: local.location_id } as any)).toMatchObject({ location_id: local.location_id });
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ location_id: foreign.location_id });
    const serialized = JSON.stringify(await getQuoteForRendering(quoteId));
    expect(serialized).toContain('Local address');
    expect(serialized).not.toContain('Private foreign');
  });

  it('T004 resolves conversion preview locations only for the quote client in actions and workflows', async () => {
    const { getQuoteConversionPreview } = await import('@alga-psa/billing/actions/quoteActions');
    const worker = await import('../../../../shared/workflow/runtime/actions/businessOperations/crmWorkerDal');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const { quoteId, required, optional } = await addQuote(tenantId, clientId, 'accepted');
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read']] });
    const [local, foreign] = await tt(tenantId, 'client_locations').insert([
      { tenant: tenantId, client_id: clientId, location_id: uuidv4(), city: 'Test city', country_code: 'US', country_name: 'United States', location_name: 'Visible office', address_line1: 'Local address' },
      { tenant: tenantId, client_id: otherClientId, location_id: uuidv4(), city: 'Test city', country_code: 'US', country_name: 'United States', location_name: null, address_line1: 'Private foreign address' },
    ]).returning('location_id');
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ location_id: local.location_id });
    await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).update({ location_id: foreign.location_id });

    const previews = [
      () => getQuoteConversionPreview(quoteId),
      async () => {
        const quote = await worker.Quote.getById(db, tenantId, quoteId);
        if (!quote) throw new Error('Preview quote fixture not found');
        return worker.buildQuoteConversionPreview(quote, db, tenantId);
      },
    ];
    const expected = (localName: string | null) => ({
      invoice_items: expect.arrayContaining([
        expect.objectContaining({ quote_item_id: required, location_name: localName }),
        expect.objectContaining({ quote_item_id: optional, location_name: null }),
      ]),
    });
    for (const preview of previews) await expect(preview()).resolves.toMatchObject(expected('Visible office'));

    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ client_id: null });
    for (const preview of previews) await expect(preview()).resolves.toMatchObject(expected(null));
  });

  it('T008 preserves creation provenance and denies self approval with another active approver', async () => {
    const { createQuote, approveQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const { Quote } = await import('@alga-psa/billing/models');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const actor = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'create'], ['quotes', 'approve']] });
    const other = await addUser(tenantId, { permissions: [['quotes', 'approve']] });
    mockCurrentUser = actor;
    const quote = await createQuote({ client_id: clientId, title: 'Own quote', quote_date: '2026-12-27', valid_until: '2027-01-01' } as any);
    expect(quote.created_by).toBe(actor.user_id);
    const { created_at } = await quoteRow(tenantId, quote.quote_id);
    await Quote.update(db, tenantId, quote.quote_id, {
      created_by: null, created_at: '2000-01-01T00:00:00.000Z', status: 'pending_approval',
    });
    expect(await quoteRow(tenantId, quote.quote_id)).toMatchObject({ created_by: actor.user_id, created_at });
    const refusal = 'Permission denied: Cannot approve your own quote';
    expect(await approveQuote(quote.quote_id)).toMatchObject({ permissionError: refusal });
    const { QuoteService } = await import('@/lib/api/services/QuoteService');
    const { runWithTenant } = await import('@alga-psa/db');
    await expect(runWithTenant(tenantId, () => new QuoteService()
      .approve(quote.quote_id, { tenant: tenantId, userId: actor.user_id, user: actor } as any)))
      .rejects.toMatchObject({ statusCode: 403, message: refusal });
    await tt(tenantId, 'users').where({ user_id: other.user_id }).update({ is_inactive: true });
    expect(await approveQuote(quote.quote_id)).toMatchObject({ status: 'approved' });
  });

  it('T009 leaves one live review link after concurrent resend and reminder delivery', async () => {
    const { resendQuote, sendQuote, sendQuoteReminder } = await import('@alga-psa/billing/actions/quoteActions');
    const { PDFGenerationService } = await import('@alga-psa/billing/services');
    const { TenantEmailService } = await import('@alga-psa/email');
    const tenantId = await createTenantFixture();
    const { quoteId } = await addQuote(tenantId, await addClient(tenantId), 'draft');
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    await tt(tenantId, 'tenant_settings').insert({
      tenant: tenantId, settings: { billing: { quotes: { emailLinkReview: { enabled: true } } } },
    });
    vi.stubEnv('NEXTAUTH_URL', 'https://quote.example.test');
    const pdf = vi.spyOn(PDFGenerationService.prototype, 'generatePDF').mockResolvedValue(Buffer.from('fixture PDF'));
    const store = vi.spyOn(PDFGenerationService.prototype, 'generateAndStore').mockResolvedValue({
      file_id: uuidv4(),
    } as Awaited<ReturnType<PDFGenerationService['generateAndStore']>>);
    const sendEmail = vi.fn().mockResolvedValue({ success: true });
    const email = vi.spyOn(TenantEmailService, 'getInstance').mockReturnValue({ sendEmail } as unknown as TenantEmailService);
    try {
      const recipient = 'buyer@example.test';
      await sendQuote(quoteId, { email_addresses: [recipient] });
      await Promise.all([
        resendQuote(quoteId, { email_addresses: [recipient.toUpperCase()] }),
        sendQuoteReminder(quoteId, { email_addresses: [recipient] }),
      ]);
      expect(sendEmail).toHaveBeenCalledTimes(3);
      const links = await tt(tenantId, 'quote_access_links').where({ quote_id: quoteId, recipient_email: recipient })
        .select('revoked_at', 'revoked_reason');
      expect(links).toHaveLength(3);
      expect(links.filter(({ revoked_at }) => revoked_at == null)).toHaveLength(1);
      expect(links.filter(({ revoked_reason }) => revoked_reason === 'superseded')).toHaveLength(2);
    } finally {
      pdf.mockRestore();
      store.mockRestore();
      email.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('T011 rejects every decided or retired status in the item and header writers', async () => {
    const { Quote, QuoteItem } = await import('@alga-psa/billing/models');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const { quoteId, required, optional } = await addQuote(tenantId, clientId, 'draft');
    const writes = [
      () => Quote.update(db, tenantId, quoteId, { title: 'Rewritten' }),
      () => QuoteItem.create(db, tenantId, { quote_id: quoteId, description: 'Added', quantity: 1, unit_price: 10 } as any),
      () => QuoteItem.update(db, tenantId, required, { unit_price: 10 }),
      () => QuoteItem.delete(db, tenantId, required),
      () => QuoteItem.reorder(db, tenantId, quoteId, [optional, required]),
    ];
    for (const status of ['accepted', 'converted', 'rejected', 'expired', 'cancelled', 'superseded', 'archived']) {
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ status });
      for (const write of writes) await expect(write()).rejects.toThrow('Quote content can only be edited in draft status');
    }
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ status: 'draft' });
    const lock = await db.transaction();
    try {
      await lock('quotes').where({ tenant: tenantId, quote_id: quoteId }).forUpdate().first();
      const competing = writes[2]().then(() => null, (error: Error) => error);
      await lock('quotes').where({ tenant: tenantId, quote_id: quoteId }).update({ status: 'accepted' });
      await lock.commit();
      expect(await competing).toMatchObject({ message: 'Quote content can only be edited in draft status' });
    } finally {
      if (!lock.isCompleted()) await lock.rollback();
    }
  });

  it.each([
    { path: 'portal decision', storedRegion: null },
    { path: 'workflow recalculation', storedRegion: null },
    { path: 'portal decision', storedRegion: 'US-CA' },
    { path: 'workflow recalculation', storedRegion: 'US-CA' },
  ])('T004 scopes $path tax with stored region $storedRegion', async ({ path, storedRegion }) => {
    const { resolveQuoteItemTaxesIfIncluded } = await import('@alga-psa/billing/services');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const user = await addUser(tenantId, { permissions: [['billing', 'read']], userType: 'client', contactId });
    const regions = { 'US-MN': 5, 'US-NY': 10, 'US-CA': 20, 'US-WA': 15 };
    for (const [region_code, tax_percentage] of Object.entries(regions)) {
      await tt(tenantId, 'tax_regions').insert({ tenant: tenantId, region_code, region_name: region_code, is_active: true });
      await tt(tenantId, 'tax_rates').insert({
        tenant: tenantId, tax_rate_id: uuidv4(), region_code, description: region_code,
        tax_percentage, start_date: '2025-01-01', is_active: true,
      });
    }
    await tt(tenantId, 'clients').where({ client_id: clientId }).update({ region_code: 'US-MN' });
    const [local, foreign] = await tt(tenantId, 'client_locations').insert([
      {
        tenant: tenantId, location_id: uuidv4(), client_id: clientId, location_name: 'Local',
        address_line1: 'Local address', city: 'Albany', country_code: 'US', country_name: 'United States', region_code: 'US-NY',
      },
      {
        tenant: tenantId, location_id: uuidv4(), client_id: otherClientId, location_name: 'Foreign',
        address_line1: 'Foreign address', city: 'Sacramento', country_code: 'US', country_name: 'United States', region_code: 'US-CA',
      },
    ]).returning('location_id');
    const { quoteId, required, optional } = await addQuote(tenantId, clientId, path === 'portal decision' ? 'sent' : 'draft');
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ quote_date: '2026-12-01' });
    // Bypass authoring validation to reproduce a foreign reference and the
    // region and rate the old calculators could already have persisted.
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({
      location_id: foreign.location_id, is_taxable: true, tax_region: storedRegion, tax_rate: storedRegion ? 20 : 0,
    });
    await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).update({
      location_id: local.location_id, is_taxable: true, tax_region: null,
    });
    const ownedOverride = uuidv4();
    const unlocatedOverride = uuidv4();
    await tt(tenantId, 'quote_items').insert([
      { quote_item_id: ownedOverride, location_id: local.location_id, display_order: 2 },
      { quote_item_id: unlocatedOverride, location_id: null, display_order: 3 },
    ].map((line) => ({
      tenant: tenantId, quote_id: quoteId, description: 'Explicit tax override',
      quantity: 1, unit_price: 1000, total_price: 1000, net_amount: 1000,
      is_optional: false, is_selected: true, is_taxable: true, tax_region: 'US-WA',
      ...line,
    })));

    if (path === 'workflow recalculation') {
      const { Quote: WorkerQuote } = await import('@shared/workflow/runtime/actions/businessOperations/crmWorkerDal');
      const recalculated = await WorkerQuote.update(db, tenantId, quoteId, { title: 'Updated by workflow' });
      expect([Number(recalculated.tax), Number(recalculated.total_amount)]).toEqual([1550, 23550]);
      await WorkerQuote.update(db, tenantId, quoteId, { status: 'sent' });
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ sent_at: db.fn.now() });
    }

    const preview = await resolveQuoteItemTaxesIfIncluded(db, tenantId, quoteId);
    expect(preview.get(required)).toEqual({ taxAmount: 750, taxPercentage: 5 });
    expect(preview.get(optional)).toEqual({ taxAmount: 500, taxPercentage: 10 });
    expect(preview.get(ownedOverride)).toEqual({ taxAmount: 150, taxPercentage: 15 });
    expect(preview.get(unlocatedOverride)).toEqual({ taxAmount: 150, taxPercentage: 15 });

    expect(await decide({
      tenantId, quoteId, action: 'accept', actor: { kind: 'portal_user', userId: user.user_id },
      context: { contentFingerprint: await loadFingerprint(tenantId, quoteId) },
      selections: { selectedOptionalQuoteItemIds: [optional] },
    })).toMatchObject({ status: 'decided', quote: { status: 'accepted' } });
    const row = await quoteRow(tenantId, quoteId);
    expect([Number(row.tax), Number(row.total_amount)]).toEqual([1550, 23550]);
    const lines = await tt(tenantId, 'quote_items').where({ quote_id: quoteId }).orderBy('display_order');
    expect(lines.map((line) => [line.tax_region, Number(line.tax_amount)])).toEqual([
      ['US-MN', 750], ['US-NY', 500], ['US-WA', 150], ['US-WA', 150],
    ]);
    const [decision] = await decisions(tenantId, quoteId);
    expect(Number(decision.snapshot_content.view.quote.tax)).toBe(1550);
    expect(Number(decision.snapshot_content.view.quote.total_amount)).toBe(23550);
  });

  it('T011 freezes accepted quote and item amounts after tax settings change', async () => {
    const { markQuoteAccepted, updateQuote, cancelQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const { Quote } = await import('@alga-psa/billing/models');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const { quoteId, required } = await addQuote(tenantId, clientId, 'draft');
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const rateId = uuidv4();
    const region = 'US-MN';
    await tt(tenantId, 'tax_regions').insert({ tenant: tenantId, region_code: region, region_name: 'Minnesota', is_active: true });
    await tt(tenantId, 'tax_rates').insert({
      tenant: tenantId, tax_rate_id: rateId, region_code: region, description: 'Quote tax',
      tax_percentage: 10, start_date: '2025-01-01', is_active: true,
    });
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ is_taxable: true, tax_region: region });
    await Quote.update(db, tenantId, quoteId, { title: 'Taxed quote', quote_date: '2026-12-01' });
    await Quote.update(db, tenantId, quoteId, { status: 'sent' });
    await expect(markQuoteAccepted(quoteId)).resolves.toMatchObject({ status: 'accepted' });
    const amounts = async () => ({
      quote: await tt(tenantId, 'quotes').where({ quote_id: quoteId }).first('subtotal', 'discount_total', 'tax', 'total_amount'),
      lines: await tt(tenantId, 'quote_items').where({ quote_id: quoteId }).orderBy('display_order')
        .select('unit_price', 'total_price', 'net_amount', 'tax_amount', 'tax_rate', 'updated_at'),
    });
    const acceptedAmounts = await amounts();
    // Both lines at 10%: the regionless one takes the tenant default rate (the only rate here).
    expect(Number(acceptedAmounts.quote?.tax)).toBe(2000);

    await tt(tenantId, 'tax_rates').where({ tax_rate_id: rateId }).update({ tax_percentage: 23 });
    await expect(updateQuote(quoteId, {})).resolves.toHaveProperty('actionError');
    await expect(Quote.update(db, tenantId, quoteId, { updated_by: mockCurrentUser.user_id }))
      .rejects.toThrow('Quote content can only be edited in draft status');
    expect(await amounts()).toEqual(acceptedAmounts);
    await expect(cancelQuote(quoteId)).resolves.toMatchObject({ status: 'cancelled' });
    expect(await amounts()).toEqual(acceptedAmounts);
    await expect(Quote.updateIfStatus(db, tenantId, quoteId, 'cancelled', { status: 'archived' }))
      .resolves.toMatchObject({ status: 'archived' });
    expect(await amounts()).toEqual(acceptedAmounts);
  });

  describe('editor save of a stored quote (saveQuoteWithItems)', () => {
    async function addLocation(tenantId: string, clientId: string) {
      const locationId = uuidv4();
      await tt(tenantId, 'client_locations').insert({
        tenant: tenantId, client_id: clientId, location_id: locationId, city: 'Test city',
        country_code: 'US', country_name: 'United States', location_name: 'Site', address_line1: 'Street',
      });
      return locationId;
    }

    // Mirrors buildQuoteItemWritePayload plus the ids QuoteForm adds.
    function editorRow(row: Record<string, any>, overrides: Record<string, unknown> = {}) {
      return {
        local_id: row.quote_item_id, quote_item_id: row.quote_item_id,
        description: row.description, quantity: Number(row.quantity), unit_price: Number(row.unit_price),
        needs_price: undefined, unit_of_measure: row.unit_of_measure ?? null, unit_code: row.unit_code ?? null,
        phase: row.phase ?? null, is_optional: row.is_optional, is_selected: row.is_selected,
        is_recurring: row.is_recurring ?? false, billing_frequency: row.billing_frequency ?? null,
        billing_method: row.billing_method ?? null, is_discount: row.is_discount ?? false,
        discount_type: row.discount_type ?? null, discount_percentage: row.discount_percentage ?? null,
        applies_to_item_id: row.applies_to_item_id ?? null, applies_to_service_id: null,
        is_taxable: row.is_taxable ?? true, tax_region: row.tax_region ?? null,
        tax_rate: row.tax_rate == null ? null : Number(row.tax_rate), location_id: row.location_id ?? null,
        image_choice: undefined, // QuoteForm's payload carries no cost: the server resolves it.
        ...overrides,
      } as any;
    }

    // A browser on a plain-HTTP origin has no crypto.randomUUID, so new local ids are not uuids.
    const newRow = (localId: string, overrides: Record<string, unknown>) => ({
      ...editorRow({ description: localId, quantity: 1, unit_price: 1000, is_optional: false, is_selected: true }, overrides),
      local_id: localId, quote_item_id: undefined, service_id: null,
    });

    const header = (clientId: string | null, overrides: Record<string, unknown> = {}) => ({
      client_id: clientId, contact_id: null, title: 'Edited title', description: null,
      quote_date: '2026-12-01', valid_until: '2027-01-31', po_number: null,
      recurring_section_title: null, onetime_section_title: null, client_notes: null,
      terms_and_conditions: null, terms_and_conditions_block: null,
      subtotal: 0, discount_total: 0, tax: 0, total_amount: 0,
      currency_code: 'USD', is_template: false, template_id: null, ...overrides,
    }) as any;

    const lineRows = (tenantId: string, quoteId: string) =>
      tt(tenantId, 'quote_items').where({ quote_id: quoteId }).orderBy('display_order').orderBy('quote_item_id');
    const storedState = async (tenantId: string, quoteId: string) => ({
      quote: await quoteRow(tenantId, quoteId),
      lines: await lineRows(tenantId, quoteId),
      activities: await tt(tenantId, 'quote_activities').where({ quote_id: quoteId }).orderBy('activity_id'),
    });

    /** A draft with two lines sited at the old client and one line with no site. */
    async function locatedDraft() {
      const tenantId = await createTenantFixture();
      const clientId = await addClient(tenantId);
      const nextClientId = await addClient(tenantId);
      const oldSite = await addLocation(tenantId, clientId);
      const newSite = await addLocation(tenantId, nextClientId);
      const { quoteId, required: resited, optional: unsited } = await addQuote(tenantId, clientId, 'draft');
      const removed = uuidv4();
      await tt(tenantId, 'quote_items').insert({
        tenant: tenantId, quote_item_id: removed, quote_id: quoteId, description: 'Removed', quantity: 1,
        unit_price: 700, total_price: 700, net_amount: 700, is_optional: false, is_selected: true, display_order: 2,
      });
      await tt(tenantId, 'quote_items').where({ quote_id: quoteId }).whereIn('quote_item_id', [resited, removed])
        .update({ location_id: oldSite });
      mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
      const rows = await lineRows(tenantId, quoteId);
      const row = (id: string) => rows.find((candidate) => candidate.quote_item_id === id)!;
      const input = (rowOverrides: Record<string, unknown> = {}) => ({
        quote: header(nextClientId),
        items: [
          newRow('quote-item-discount', {
            is_discount: true, discount_type: 'percentage', discount_percentage: 10, unit_price: 0,
            is_taxable: false, applies_to_item_id: 'quote-item-base',
          }),
          editorRow(row(unsited), { location_id: null }),
          newRow('quote-item-base', { unit_price: 2000, location_id: newSite }),
          editorRow(row(resited), { location_id: newSite, ...rowOverrides }),
        ],
        removed_item_ids: [removed],
      });
      return { tenantId, clientId, nextClientId, oldSite, newSite, quoteId, resited, unsited, removed, input };
    }

    const save = async (quoteId: string, input: any) => {
      const { saveQuoteWithItems } = await import('@alga-psa/billing/actions/quoteActions');
      return saveQuoteWithItems(quoteId, input);
    };

    it('T003 changes the client and re-sites the lines in one save', async () => {
      const fixture = await locatedDraft();
      const { tenantId, nextClientId, newSite, quoteId, resited, unsited, removed } = fixture;

      const result: any = await save(quoteId, fixture.input());
      expect(result).toMatchObject({ quote_id: quoteId, client_id: nextClientId, title: 'Edited title' });

      const lines = await lineRows(tenantId, quoteId);
      const discount = lines[0];
      const added = lines[2];
      expect(lines.map((line) => line.quote_item_id)).toEqual([discount.quote_item_id, unsited, added.quote_item_id, resited]);
      expect(lines.map((line) => line.location_id)).toEqual([null, null, newSite, newSite]);
      expect(discount).toMatchObject({ is_discount: true, applies_to_item_id: added.quote_item_id });
      expect(lines.map((line) => line.quote_item_id)).not.toContain(removed);
      expect(result.quote_items.map((item: any) => item.quote_item_id)).toEqual(lines.map((line) => line.quote_item_id));
      // 15000 + 5000 + 2000, less 10% of the new line.
      const quote = await quoteRow(tenantId, quoteId);
      expect([quote.subtotal, quote.discount_total, quote.tax, quote.total_amount].map(Number))
        .toEqual([22000, 200, 0, 21800]);
    });

    it('refuses a location of another client and changes nothing', async () => {
      const fixture = await locatedDraft();
      const { tenantId, oldSite, quoteId } = fixture;
      const before = await storedState(tenantId, quoteId);

      expect(await save(quoteId, fixture.input({ location_id: oldSite })))
        .toMatchObject({ actionError: 'Quote item location_id must belong to the quote client' });
      expect(await storedState(tenantId, quoteId)).toEqual(before);
    });

    it('rolls back a failure after the lines were written, and the same save then succeeds', async () => {
      const { QuoteItem } = await import('@alga-psa/billing/models');
      const fixture = await locatedDraft();
      const { tenantId, nextClientId, quoteId } = fixture;
      const before = await storedState(tenantId, quoteId);
      let writtenBeforeFailure: unknown;
      const reorder = vi.spyOn(QuoteItem, 'reorder').mockImplementationOnce(async (trx, tenant, id) => {
        const scoped = tenantDb(trx as Knex, tenant);
        writtenBeforeFailure = {
          client_id: (await scoped.table('quotes').where({ quote_id: id }).first()).client_id,
          lines: (await scoped.table('quote_items').where({ quote_id: id })).length,
        };
        throw new Error('Late failure');
      });
      try {
        await expect(save(quoteId, fixture.input())).rejects.toThrow('Late failure');
        expect(writtenBeforeFailure).toEqual({ client_id: nextClientId, lines: 4 });
        expect(await storedState(tenantId, quoteId)).toEqual(before);
      } finally {
        reorder.mockRestore();
      }
      expect(await save(quoteId, fixture.input())).toMatchObject({ client_id: nextClientId });
    });

    it('refuses a line of another quote, and a line list that is out of date', async () => {
      const fixture = await locatedDraft();
      const { tenantId, clientId, quoteId } = fixture;
      const other = await addQuote(tenantId, clientId, 'draft');
      const before = await storedState(tenantId, quoteId);
      const otherBefore = await storedState(tenantId, other.quoteId);
      const notFound = { actionError: expect.stringContaining('Quote item not found') };

      const input = fixture.input();
      expect(await save(quoteId, { ...input, removed_item_ids: [...input.removed_item_ids, other.required] }))
        .toMatchObject(notFound);
      expect(await save(quoteId, fixture.input({ quote_item_id: other.required }))).toMatchObject(notFound);
      // Another session added a line that this editor never loaded.
      expect(await save(quoteId, { ...input, removed_item_ids: [] })).toMatchObject({
        actionError: 'Quote lines changed since this quote was loaded. Please refresh and try again.',
      });
      expect(await storedState(tenantId, quoteId)).toEqual(before);
      expect(await storedState(tenantId, other.quoteId)).toEqual(otherBefore);
    });

    it('refuses a non-draft quote, an opportunity-linked client change and a user without permission', async () => {
      const fixture = await locatedDraft();
      const { tenantId, clientId, quoteId } = fixture;
      const editor = mockCurrentUser;
      const expectRefusal = async (refusal: Record<string, unknown>) => {
        const before = await storedState(tenantId, quoteId);
        expect(await save(quoteId, fixture.input())).toMatchObject(refusal);
        expect(await storedState(tenantId, quoteId)).toEqual(before);
      };

      mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read']] });
      await expectRefusal({ permissionError: expect.stringContaining('Permission denied') });
      mockCurrentUser = editor;

      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ status: 'sent' });
      await expectRefusal({ actionError: 'Quote content can only be edited in draft status' });
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ status: 'draft' });

      const opportunityId = uuidv4();
      await tt(tenantId, 'opportunities').insert({
        tenant: tenantId, opportunity_id: opportunityId, opportunity_number: 'O-SAVE', client_id: clientId, title: 'Deal',
        opportunity_type: 'new_logo', owner_id: editor.user_id, created_by: editor.user_id,
        currency_code: 'USD', last_activity_at: new Date(),
      });
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ opportunity_id: opportunityId });
      await expectRefusal({ actionError: 'Unlink the opportunity before changing the quote client' });
    });

    it('locks the layout after draft and leaves drafts and business templates editable', async () => {
      const { updateQuote } = await import('@alga-psa/billing/actions/quoteActions');
      const tenantId = await createTenantFixture();
      const { quoteId } = await addQuote(tenantId, await addClient(tenantId), 'draft');
      mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
      const draftLayout = uuidv4();
      expect(await updateQuote(quoteId, { template_id: draftLayout })).toMatchObject({ template_id: draftLayout });

      for (const status of ['pending_approval', 'approved', 'sent', 'accepted', 'rejected', 'converted']) {
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ status });
        expect(await updateQuote(quoteId, { template_id: uuidv4() }))
          .toMatchObject({ actionError: 'Quote content can only be edited in draft status' });
        expect((await quoteRow(tenantId, quoteId)).template_id).toBe(draftLayout);
      }

      const templateLayout = uuidv4();
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ is_template: true, status: null, client_id: null });
      expect(await updateQuote(quoteId, { template_id: templateLayout })).toMatchObject({ template_id: templateLayout });
    });

    it('T003 still refuses a header-only client change while lines are located', async () => {
      const { updateQuote } = await import('@alga-psa/billing/actions/quoteActions');
      const { tenantId, nextClientId, quoteId } = await locatedDraft();
      const before = await storedState(tenantId, quoteId);

      expect(await updateQuote(quoteId, { client_id: nextClientId }))
        .toMatchObject({ actionError: 'Quote item location_id must belong to the quote client' });
      expect(await storedState(tenantId, quoteId)).toEqual(before);
    });

    describe('fields the editing user cannot read', () => {
      const FINANCE_REVIEWER = ['internal_cost', 'margin'];
      const restrict = (tenantId: string, clientIds: string[], redactedFields: string[]) =>
        actionBundleRules.set(tenantId, (action) => action === 'read' ? [{
          id: 'finance-reviewer', resource: 'billing', action, templateKey: 'selected_clients',
          selectedClientIds: clientIds, redactedFields,
        }] : []);

      async function addCosts(tenantId: string, lineIds: string[]) {
        const { QuoteItem } = await import('@alga-psa/billing/models');
        // The update recalculates the quote totals; the cost itself is written directly, since the
        // model takes a line's cost from the catalog and never from its caller.
        for (const id of lineIds) await QuoteItem.update(db, tenantId, id, {});
        await tt(tenantId, 'quote_items').whereIn('quote_item_id', lineIds).update({ cost: 300, cost_currency: 'USD' });
      }

      // What QuoteForm would submit for the quote exactly as this user receives it.
      async function loadInEditor(quoteId: string) {
        const { getQuote } = await import('@alga-psa/billing/actions/quoteActions');
        const { createDraftQuoteItemFromQuoteItem, buildQuoteItemWritePayload } =
          await import('@alga-psa/billing/components/billing-dashboard/quotes/quoteLineItemDraft');
        const quote: any = await getQuote(quoteId);
        const day = (value: unknown) => (value ? new Date(value as string).toISOString().slice(0, 10) : null);
        return {
          quote: header(quote.client_id || null, {
            contact_id: quote.contact_id || null, title: quote.title || '', description: quote.description || null,
            quote_date: day(quote.quote_date), valid_until: day(quote.valid_until), po_number: quote.po_number || null,
            client_notes: quote.client_notes || null, terms_and_conditions: quote.terms_and_conditions || null,
            terms_and_conditions_block: quote.terms_and_conditions_block || null,
          }),
          items: (quote.quote_items ?? []).map(createDraftQuoteItemFromQuoteItem).map((draft: any) => ({
            ...buildQuoteItemWritePayload(draft, draft.applies_to_item_id ?? null),
            quote_item_id: draft.quote_item_id, local_id: draft.local_id,
          })),
          removed_item_ids: [] as string[],
        };
      }

      const money = (lines: any[]) => lines.map(({ quote_item_id, unit_price, cost, cost_currency, total_price }) =>
        ({ quote_item_id, unit_price, cost, cost_currency, total_price }));
      const totals = ({ subtotal, discount_total, tax, total_amount }: any) => ({ subtotal, discount_total, tax, total_amount });

      it('keeps hidden prices and costs when a Finance Reviewer changes only the title', async () => {
        const tenantId = await createTenantFixture();
        const clientId = await addClient(tenantId);
        const { quoteId, required, optional } = await addQuote(tenantId, clientId, 'draft');
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ quote_date: '2026-12-01', valid_until: '2027-01-31' });
        await addCosts(tenantId, [required, optional]);
        mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
        restrict(tenantId, [clientId], FINANCE_REVIEWER);
        const before = await storedState(tenantId, quoteId);

        const input = await loadInEditor(quoteId);
        for (const item of input.items) {
          expect(item).not.toHaveProperty('unit_price');
          expect(item).not.toHaveProperty('cost');
          expect(item).not.toHaveProperty('cost_currency');
        }
        const result: any = await save(quoteId, { ...input, quote: { ...input.quote, title: 'Retitled' } });

        const after = await storedState(tenantId, quoteId);
        expect(after.quote.title).toBe('Retitled');
        expect(money(after.lines)).toEqual(money(before.lines));
        expect(totals(after.quote)).toEqual(totals(before.quote));
        expect(Number(after.quote.total_amount)).toBe(20000);
        expect(result.quote_items).toHaveLength(2);
        for (const item of result.quote_items) {
          expect(item).not.toHaveProperty('unit_price');
          expect(item).not.toHaveProperty('cost');
          expect(item).not.toHaveProperty('cost_currency');
        }
      });

      it.each([
        { hidden: FINANCE_REVIEWER, locationHidden: false },
        { hidden: [...FINANCE_REVIEWER, 'location_id', 'contact_id'], locationHidden: true },
      ])('changes the client with $hidden hidden', async ({ hidden, locationHidden }) => {
        const { tenantId, clientId, nextClientId, newSite, quoteId, resited, unsited, removed } = await locatedDraft();
        const contactId = await addContact(tenantId, clientId);
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ contact_id: contactId, quote_date: '2026-12-01', valid_until: '2027-01-31' });
        await addCosts(tenantId, [resited, unsited, removed]);
        restrict(tenantId, [clientId, nextClientId], hidden);
        const before = await lineRows(tenantId, quoteId);

        const input = await loadInEditor(quoteId);
        // The editor clears the contact and sites every line at the new client.
        expect(await save(quoteId, {
          ...input,
          quote: { ...input.quote, client_id: nextClientId, contact_id: null },
          items: input.items.map((item: any) => ({ ...item, location_id: newSite })),
        })).toMatchObject({ client_id: nextClientId });

        const lines = await lineRows(tenantId, quoteId);
        expect(money(lines)).toEqual(money(before));
        const site = locationHidden ? null : newSite;
        expect(lines.map((line) => line.location_id)).toEqual([site, site, site]);
        expect((await quoteRow(tenantId, quoteId)).contact_id).toBeNull();
      });

      it.each([
        { unit_price: 0 }, { unit_price: 999 }, { cost: null }, { cost_currency: null },
      ])('refuses a submitted hidden value %j and changes nothing', async (submitted) => {
        const tenantId = await createTenantFixture();
        const clientId = await addClient(tenantId);
        const { quoteId, required, optional } = await addQuote(tenantId, clientId, 'draft');
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ quote_date: '2026-12-01', valid_until: '2027-01-31' });
        await addCosts(tenantId, [required, optional]);
        mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
        restrict(tenantId, [clientId], FINANCE_REVIEWER);
        const before = await storedState(tenantId, quoteId);

        const input = await loadInEditor(quoteId);
        const result: any = await save(quoteId, {
          ...input,
          quote: { ...input.quote, title: 'Retitled' },
          items: input.items.map((item: any) => (item.quote_item_id === required ? { ...item, ...submitted } : item)),
        });

        expect(result.actionError).toMatch(/hidden from you.*Refresh the page/);
        expect(result.actionError).not.toMatch(/15000|300|150\.00/);
        expect(await storedState(tenantId, quoteId)).toEqual(before);
      });

      it('hides the same prices in the conversion preview as in getQuote', async () => {
        const { getQuote, getQuoteConversionPreview } = await import('@alga-psa/billing/actions/quoteActions');
        const { QuoteItem } = await import('@alga-psa/billing/models');
        const tenantId = await createTenantFixture();
        const clientId = await addClient(tenantId);
        const serviceTypeId = uuidv4();
        await tt(tenantId, 'service_types').insert({ id: serviceTypeId, tenant: tenantId, name: 'Hardware', order_number: 1, is_active: true });
        const addService = async (name: string, item_kind: string) => {
          const serviceId = uuidv4();
          await tt(tenantId, 'service_catalog').insert({
            tenant: tenantId, service_id: serviceId, service_name: name, item_kind, billing_method: 'usage',
            custom_service_type_id: serviceTypeId, default_rate: 100, unit_of_measure: 'each', is_active: true,
          });
          return serviceId;
        };
        const quoteId = uuidv4();
        await tt(tenantId, 'quotes').insert({
          tenant: tenantId, quote_id: quoteId, client_id: clientId, title: 'Preview', status: 'draft', currency_code: 'USD',
        });
        const add = (line: Record<string, unknown>) => QuoteItem.create(db, tenantId, {
          quote_id: quoteId, quantity: 1, is_optional: false, is_selected: true, is_recurring: false, ...line,
        } as any);
        const recurring = { is_recurring: true, billing_frequency: 'monthly' };
        const monthly = await add({ description: 'Support', unit_price: 41300, service_id: await addService('Support', 'service'), ...recurring });
        const oneTime = await add({ description: 'Switch', unit_price: 73900, service_id: await addService('Switch', 'product') });
        await add({
          description: 'Monthly off', unit_price: 1130, is_discount: true, discount_type: 'fixed',
          applies_to_item_id: monthly.quote_item_id, ...recurring,
        });
        await add({
          description: 'Hardware off', unit_price: 0, is_discount: true, discount_type: 'percentage',
          discount_percentage: 20, applies_to_item_id: oneTime.quote_item_id,
        });
        mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read']] });

        const prices = async () => {
          const preview: any = await getQuoteConversionPreview(quoteId);
          const quote: any = await getQuote(quoteId);
          const lines = (list: any[]) => list.map((item) => [item.unit_price ?? null, item.total_price ?? null]);
          return {
            quote: lines(quote.quote_items),
            contract: lines(preview.contract_items),
            invoice: lines(preview.invoice_items),
            salesOrder: lines(preview.sales_order_items),
            discounts: preview.contract_discounts.map((entry: any) => entry.amount),
            monthly: preview.contract_monthly_total,
          };
        };

        expect(await prices()).toEqual({
          quote: [[41300, 41300], [73900, 73900], [1130, 1130], [0, 14780]],
          contract: [[41300, 41300]],
          invoice: [[73900, 73900], [-14780, -14780]],
          salesOrder: [[59120, 59120]],
          discounts: [1130],
          monthly: 40170,
        });

        restrict(tenantId, [clientId], FINANCE_REVIEWER);
        const hidden = [null, null];
        expect(await prices()).toEqual({
          quote: [hidden, hidden, hidden, hidden],
          contract: [hidden],
          invoice: [hidden, hidden],
          salesOrder: [hidden],
          discounts: [null],
          monthly: null,
        });
      });

      it('keeps hidden header fields, and still clears and sets visible ones', async () => {
        const tenantId = await createTenantFixture();
        const clientId = await addClient(tenantId);
        const { quoteId } = await addQuote(tenantId, clientId, 'draft');
        const block = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: 'Net 30', styles: {} }] }]);
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({
          quote_date: '2026-12-01', valid_until: '2027-01-31', client_notes: 'Keep these notes',
          terms_and_conditions: 'Net 30', terms_and_conditions_block: block, description: 'Old description',
        });
        mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
        // Only the plain terms are named; the editor still receives the rich block, which would rewrite them.
        restrict(tenantId, [clientId], ['client_notes', 'terms_and_conditions']);
        const before = await quoteRow(tenantId, quoteId);

        const input = await loadInEditor(quoteId);
        await save(quoteId, {
          ...input,
          quote: { ...input.quote, description: null, po_number: 'PO-7', terms_and_conditions_block: [
            { type: 'paragraph', content: [{ type: 'text', text: 'Net 90', styles: {} }] },
          ] },
        });

        const after = await quoteRow(tenantId, quoteId);
        expect(after).toMatchObject({ description: null, po_number: 'PO-7', client_notes: 'Keep these notes', terms_and_conditions: 'Net 30' });
        expect(after.terms_and_conditions_block).toEqual(before.terms_and_conditions_block);
      });

      it('lets an unrestricted user change a price, and ignores a submitted cost', async () => {
        const tenantId = await createTenantFixture();
        const { quoteId, required, optional } = await addQuote(tenantId, await addClient(tenantId), 'draft');
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ quote_date: '2026-12-01', valid_until: '2027-01-31' });
        await addCosts(tenantId, [required, optional]);
        mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update'], ['service', 'update']] });

        const input = await loadInEditor(quoteId);
        await save(quoteId, { ...input, items: input.items.map((item: any) => item.quote_item_id === required
          ? { ...item, unit_price: 12345, cost: null, cost_currency: null } : item) });

        expect(money(await lineRows(tenantId, quoteId))).toEqual([
          expect.objectContaining({ quote_item_id: required, unit_price: '12345', cost: '300', cost_currency: 'USD' }),
          expect.objectContaining({ quote_item_id: optional, unit_price: '5000', cost: '300', cost_currency: 'USD' }),
        ]);
      });

      it('saves for a user without service:update, keeping stored costs and serving no cost keys', async () => {
        const tenantId = await createTenantFixture();
        const clientId = await addClient(tenantId);
        const { quoteId, required, optional } = await addQuote(tenantId, clientId, 'draft');
        await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ quote_date: '2026-12-01', valid_until: '2027-01-31' });
        await addCosts(tenantId, [required, optional]);
        mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });

        const input = await loadInEditor(quoteId);
        for (const item of input.items) {
          expect(item).toHaveProperty('unit_price');
          expect(item).not.toHaveProperty('cost');
          expect(item).not.toHaveProperty('cost_currency');
        }
        const result: any = await save(quoteId, {
          ...input,
          quote: { ...input.quote, title: 'Retitled' },
          items: input.items.map((item: any) => (item.quote_item_id === required ? { ...item, unit_price: 12345 } : item)),
        });

        expect(result.actionError).toBeUndefined();
        expect(money(await lineRows(tenantId, quoteId))).toEqual([
          expect.objectContaining({ quote_item_id: required, unit_price: '12345', cost: '300', cost_currency: 'USD' }),
          expect.objectContaining({ quote_item_id: optional, unit_price: '5000', cost: '300', cost_currency: 'USD' }),
        ]);
        expect(result.quote_items).toHaveLength(2);
        for (const item of result.quote_items) {
          expect(item).toHaveProperty('unit_price');
          expect(item).not.toHaveProperty('cost');
          expect(item).not.toHaveProperty('cost_currency');
        }
      });

      describe('creating from a template', () => {
        const lineValues = (lines: any[]) => lines.map(({ description, quantity, unit_price, cost, cost_currency, total_price }) =>
          ({ description, quantity: Number(quantity), unit_price, cost, cost_currency, total_price }));

        /** A client-scoped template: a product line, an optional line, a line to remove and a fixed discount. */
        async function templateFixture() {
          const tenantId = await createTenantFixture();
          const clientId = await addClient(tenantId);
          const serviceTypeId = uuidv4();
          const productId = uuidv4();
          await tt(tenantId, 'service_types').insert({ id: serviceTypeId, tenant: tenantId, name: 'Hardware', order_number: 1, is_active: true });
          await tt(tenantId, 'service_catalog').insert({
            tenant: tenantId, service_id: productId, service_name: 'Switch', item_kind: 'product', billing_method: 'usage',
            custom_service_type_id: serviceTypeId, default_rate: 9000, cost: 4000, cost_currency: 'USD',
            unit_of_measure: 'each', is_active: true,
          });
          const templateId = uuidv4();
          await tt(tenantId, 'quotes').insert({
            tenant: tenantId, quote_id: templateId, client_id: clientId, title: 'Site package', status: null,
            is_template: true, currency_code: 'USD',
          });
          const { QuoteItem } = await import('@alga-psa/billing/models');
          const add = (line: Record<string, unknown>) => QuoteItem.create(db, tenantId, {
            quote_id: templateId, quantity: 1, is_optional: false, is_selected: true, is_recurring: false, ...line,
          } as any);
          const product = await add({ service_id: productId, description: 'Switch', unit_price: 12000 });
          const install = await add({ description: 'Install', unit_price: 8000 });
          const training = await add({ description: 'Training', unit_price: 700 });
          // Custom-line costs already on a template; the model no longer accepts them from a caller.
          for (const [line, cost] of [[install, 3000], [training, 200]] as const) {
            await tt(tenantId, 'quote_items').where({ quote_item_id: line.quote_item_id }).update({ cost, cost_currency: 'USD' });
          }
          await add({
            description: 'Discount', unit_price: 1000, is_discount: true, discount_type: 'fixed',
            applies_to_item_id: product.quote_item_id, is_taxable: false,
          });
          const restricted = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'create']] });
          const unrestricted = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'create'], ['service', 'update']] });
          mockCurrentUser = restricted;
          const counts = async () => ({
            quotes: (await tt(tenantId, 'quotes')).length,
            items: (await tt(tenantId, 'quote_items')).length,
          });
          return { tenantId, clientId, productId, templateId, restricted, unrestricted, counts };
        }

        // The create-from-template input QuoteForm builds from what this user is served.
        async function formInput(templateId: string, clientId: string, edit: (drafts: any[]) => any[] = (drafts) => drafts) {
          const { getQuote } = await import('@alga-psa/billing/actions/quoteActions');
          const draftLib = await import('@alga-psa/billing/components/billing-dashboard/quotes/quoteLineItemDraft');
          const template: any = await getQuote(templateId);
          const drafts = draftLib.createDraftQuoteItemsFromTemplate(template.quote_items ?? []);
          return {
            ...header(clientId, { currency_code: template.currency_code ?? 'USD' }),
            items: edit(drafts).map((draft: any) => ({
              ...draftLib.buildQuoteItemWritePayload(draft, draft.applies_to_item_id ?? null),
              ...draftLib.templateLineReference(draft),
              service_id: draft.service_id ?? null,
              local_id: draft.local_id,
            })),
          } as any;
        }

        const create = async (templateId: string, input: any) => {
          const { createQuoteFromTemplate } = await import('@alga-psa/billing/actions/quoteActions');
          return createQuoteFromTemplate(templateId, input) as Promise<any>;
        };

        const expectHidden = (result: any) => {
          expect(result.quote_id).toBeTruthy();
          for (const item of result.quote_items) {
            expect(item).not.toHaveProperty('unit_price');
            expect(item).not.toHaveProperty('cost');
            expect(item).not.toHaveProperty('cost_currency');
          }
          expect(result.total_amount ?? null).toBeNull();
        };

        async function editDrafts() {
          const { createCustomDraftQuoteItem } =
            await import('@alga-psa/billing/components/billing-dashboard/quotes/quoteLineItemDraft');
          return (drafts: any[]) => [
            ...drafts.filter((draft) => draft.description !== 'Training')
              .map((draft) => (draft.description === 'Install' ? { ...draft, quantity: 2, description: 'Install on site' } : draft)),
            createCustomDraftQuoteItem({ description: 'Added', unit_price: 2500 }),
          ];
        }

        it('keeps the template prices, costs and totals a Finance Reviewer cannot see', async () => {
          const { tenantId, clientId, templateId, restricted, counts } = await templateFixture();
          restrict(tenantId, [clientId], FINANCE_REVIEWER);

          const result = await create(templateId, await formInput(templateId, clientId));

          expectHidden(result);
          const lines = await lineRows(tenantId, result.quote_id);
          const templateLines = await lineRows(tenantId, templateId);
          expect(lineValues(lines)).toEqual(lineValues(templateLines));
          expect(lines.map((line) => Number(line.unit_price))).toEqual([12000, 8000, 700, 1000]);
          expect(totals(await quoteRow(tenantId, result.quote_id))).toEqual(totals(await quoteRow(tenantId, templateId)));
          expect(mockCurrentUser).toBe(restricted);
          expect((await counts()).quotes).toBe(2);
        });

        it('applies visible edits, a removed line and an added line on top of the hidden values', async () => {
          const { tenantId, clientId, templateId, restricted, unrestricted } = await templateFixture();
          const edit = await editDrafts();
          mockCurrentUser = unrestricted;
          const reference = await create(templateId, await formInput(templateId, clientId, edit));
          mockCurrentUser = restricted;
          restrict(tenantId, [clientId], FINANCE_REVIEWER);

          const result = await create(templateId, await formInput(templateId, clientId, edit));

          expectHidden(result);
          const lines = await lineRows(tenantId, result.quote_id);
          expect(lineValues(lines)).toEqual(lineValues(await lineRows(tenantId, reference.quote_id)));
          expect(lines.map((line) => [line.description, Number(line.quantity), Number(line.unit_price)])).toEqual([
            ['Switch', 1, 12000], ['Install on site', 2, 8000], ['Discount', 1, 1000], ['Added', 1, 2500],
          ]);
          const discount = lines.find((line) => line.is_discount)!;
          expect(discount.applies_to_item_id).toBe(lines.find((line) => line.description === 'Switch')!.quote_item_id);
          const stored = totals(await quoteRow(tenantId, result.quote_id));
          expect(stored).toEqual(totals(await quoteRow(tenantId, reference.quote_id)));
          expect(Number(stored.total_amount)).toBe(29500);
        });

        it.each([
          { hidden: ['internal_cost'] },
          { hidden: FINANCE_REVIEWER },
        ])('keeps the stored product cost under $hidden after the catalog cost changes', async ({ hidden }) => {
          const { tenantId, clientId, productId, templateId, restricted, unrestricted } = await templateFixture();
          await tt(tenantId, 'service_catalog').where({ service_id: productId }).update({ cost: 6500 });
          restrict(tenantId, [clientId], hidden);
          const productCost = async (quoteId: string) =>
            Number((await lineRows(tenantId, quoteId)).find((line) => line.service_id === productId)!.cost);

          const result = await create(templateId, await formInput(templateId, clientId));
          expect(await productCost(result.quote_id)).toBe(4000);

          // An unrestricted user still gets the current catalog cost.
          actionBundleRules.delete(tenantId);
          mockCurrentUser = unrestricted;
          const current = await create(templateId, await formInput(templateId, clientId));
          expect(await productCost(current.quote_id)).toBe(6500);
          expect(restricted).not.toBe(unrestricted);
        });

        it('keeps the hidden values through the opportunity entry point', async () => {
          const { createQuoteFromTemplateForOpportunity } = await import('@alga-psa/billing/actions/quoteActions');
          const { tenantId, clientId, templateId } = await templateFixture();
          const linker = await addUser(tenantId, {
            permissions: [['billing', 'create'], ['billing', 'read'], ['billing', 'update'], ['opportunities', 'update']],
          });
          const opportunityId = uuidv4();
          await tt(tenantId, 'opportunities').insert({
            tenant: tenantId, opportunity_id: opportunityId, opportunity_number: 'O-TPL', client_id: clientId, title: 'Deal',
            opportunity_type: 'new_logo', owner_id: linker.user_id, created_by: linker.user_id,
            currency_code: 'USD', last_activity_at: new Date(),
          });
          mockCurrentUser = linker;
          restrict(tenantId, [clientId], FINANCE_REVIEWER);
          const input = await formInput(templateId, clientId);

          // A refused create leaves no link behind.
          const stale = { ...input, items: input.items.map(({ template_item_id: _id, ...item }: any) => item) };
          expect(await createQuoteFromTemplateForOpportunity(opportunityId, templateId, stale)).toHaveProperty('actionError');
          expect(await tt(tenantId, 'quotes').where({ opportunity_id: opportunityId })).toHaveLength(0);

          const result: any = await createQuoteFromTemplateForOpportunity(opportunityId, templateId, input);
          expectHidden(result);
          expect(await quoteRow(tenantId, result.quote_id)).toMatchObject({ opportunity_id: opportunityId });
          expect(lineValues(await lineRows(tenantId, result.quote_id)))
            .toEqual(lineValues(await lineRows(tenantId, templateId)));
        });

        it('refuses rows it cannot trace to the template, and writes nothing', async () => {
          const { tenantId, clientId, templateId, counts } = await templateFixture();
          const { optional: foreignLine } = await addQuote(tenantId, clientId, 'draft');
          restrict(tenantId, [clientId], FINANCE_REVIEWER);
          const input = await formInput(templateId, clientId);
          const [first, second, ...rest] = input.items;
          const before = await counts();

          const cases: Array<[any[], RegExp]> = [
            // An old tab: stand-in values and no template line ids.
            [input.items.map(({ template_item_id: _id, ...item }: any) => ({ ...item, unit_price: 0, cost: null })),
              /cannot be matched/],
            // One unmarked row beside matched ones.
            [[first, { ...second, template_item_id: undefined }, ...rest], /cannot be matched/],
            [[{ ...first, template_item_id: foreignLine }, second, ...rest], /no longer match the template/],
            [[first, { ...second, template_item_id: first.template_item_id }, ...rest], /no longer match the template/],
            [[{ ...first, unit_price: 1 }, second, ...rest], /hidden from you, so it cannot be changed/],
          ];
          for (const [items, message] of cases) {
            const result = await create(templateId, { ...input, items });
            expect(result.actionError).toMatch(message);
            expect(result.actionError).not.toMatch(/12000|8000|120\.00/);
            expect(await counts()).toEqual(before);
          }
        });

        it.each(['quote_items', 'quote_item_id'])('refuses when a rule hiding %s serves no template lines', async (field) => {
          const { tenantId, clientId, templateId, counts } = await templateFixture();
          restrict(tenantId, [clientId], [field]);
          const before = await counts();
          const input = await formInput(templateId, clientId);
          expect(input.items).toEqual([]);

          expect((await create(templateId, input)).actionError).toMatch(/cannot be matched/);
          expect(await counts()).toEqual(before);
        });

        it.each([
          { hidden: FINANCE_REVIEWER, currency: 'EUR' },
          // A hidden template currency cannot be confirmed, even when the codes agree.
          { hidden: [...FINANCE_REVIEWER, 'currency_code'], currency: 'USD' },
        ])('refuses to relabel hidden prices as $currency with $hidden hidden', async ({ hidden, currency }) => {
          const { tenantId, clientId, templateId, counts } = await templateFixture();
          restrict(tenantId, [clientId], hidden);
          const before = await counts();

          const result = await create(templateId, { ...await formInput(templateId, clientId), currency_code: currency });

          expect(result.actionError).toMatch(/cannot be copied into this currency/);
          expect(await counts()).toEqual(before);
        });

        it.each([
          { submitted: 'the editor rows' },
          { submitted: 'no rows' },
        ])('keeps the template costs for a user without service:update who submits $submitted', async ({ submitted }) => {
          const { tenantId, clientId, productId, templateId } = await templateFixture();
          await tt(tenantId, 'service_catalog').where({ service_id: productId }).update({ cost: 6500 });
          const input = await formInput(templateId, clientId);
          for (const item of input.items) expect(item).not.toHaveProperty('cost');

          const result = await create(templateId, submitted === 'no rows' ? { ...input, items: undefined } : input);

          expect(result.actionError).toBeUndefined();
          expect(result.quote_items).toHaveLength(4);
          for (const item of result.quote_items) {
            expect(item).toHaveProperty('unit_price');
            expect(item).not.toHaveProperty('cost');
            expect(item).not.toHaveProperty('cost_currency');
          }
          expect(lineValues(await lineRows(tenantId, result.quote_id)))
            .toEqual(lineValues(await lineRows(tenantId, templateId)));
        });

        it('ignores submitted costs from an unrestricted user and keeps a deliberate 0 price', async () => {
          const { tenantId, clientId, templateId, unrestricted } = await templateFixture();
          mockCurrentUser = unrestricted;
          const edit = (drafts: any[]) => drafts.map((draft) =>
            draft.description === 'Install' ? { ...draft, unit_price: 0 }
              : draft.description === 'Training' ? { ...draft, unit_price: 950, cost: null, cost_currency: null } : draft);
          const input = await formInput(templateId, clientId, edit);
          const expected = [['Switch', 12000, 4000], ['Install', 0, 3000], ['Training', 950, 200], ['Discount', 1000, null]];
          const values = async (quoteId: string) => (await lineRows(tenantId, quoteId))
            .map((line) => [line.description, Number(line.unit_price), line.cost == null ? null : Number(line.cost)]);

          const result = await create(templateId, input);
          expect(await values(result.quote_id)).toEqual(expected);

          // Callers that predate the template line id keep working, in any currency.
          const legacy = await create(templateId, {
            ...input, currency_code: 'EUR', items: input.items.map(({ template_item_id: _id, ...item }: any) => item),
          });
          // Without that id a custom line has no stored cost to carry over.
          expect(await values(legacy.quote_id)).toEqual(expected.map(([description, price, cost]) =>
            [description, price, description === 'Switch' ? cost : null]));
        });
      });
    });

    it('saves a business template, which has no status or client', async () => {
      const tenantId = await createTenantFixture();
      const { quoteId, required, optional } = await addQuote(tenantId, await addClient(tenantId), 'draft');
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ is_template: true, status: null, client_id: null });
      mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
      const [first] = await lineRows(tenantId, quoteId);

      expect(await save(quoteId, {
        quote: header(null, { is_template: true }),
        items: [newRow('quote-item-added', {}), editorRow(first, { description: 'Renamed' })],
        removed_item_ids: [optional],
      })).toMatchObject({ quote_id: quoteId, is_template: true, title: 'Edited title' });
      expect((await lineRows(tenantId, quoteId)).map((line) => line.description)).toEqual(['quote-item-added', 'Renamed']);
      expect(first.quote_item_id).toBe(required);
    });
  });

  it('stamps item actors after parsing and preserves the original creator', async () => {
    const { addQuoteItem, updateQuoteItem } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const { quoteId } = await addQuote(tenantId, await addClient(tenantId), 'draft');
    const author = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const editor = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    mockCurrentUser = author;
    const item = await addQuoteItem({
      quote_id: quoteId, description: 'New item', quantity: 1, unit_price: 100,
      created_by: editor.user_id, updated_by: editor.user_id,
    } as any);
    expect(item).toMatchObject({ created_by: author.user_id, updated_by: null });
    if (!('quote_item_id' in item)) throw new Error('Expected item creation to succeed');
    mockCurrentUser = editor;
    await expect(updateQuoteItem(item.quote_item_id, {
      description: 'Edited item', created_by: editor.user_id, updated_by: author.user_id,
    } as any)).resolves.toMatchObject({ created_by: author.user_id, updated_by: editor.user_id });
  });

  it('T014 refuses all MSP content actions for a Client Admin while allowing a portal decision', async () => {
    const actions = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const contactId = await addContact(tenantId, clientId);
    const portalUser = await addUser(tenantId, {
      permissions: [['billing', 'read'], ['billing', 'update'], ['billing', 'create'], ['billing', 'delete']],
      userType: 'client', contactId,
    });
    mockCurrentUser = portalUser;
    const { quoteId, required, optional } = await addQuote(tenantId, clientId, 'draft');
    for (const status of ['draft', 'sent']) {
      await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ status, ...(status === 'sent' ? { sent_at: db.fn.now() } : {}) });
      expect(await actions.updateQuote(quoteId, { title: 'Forged title' })).toHaveProperty('permissionError');
      expect(await actions.addQuoteItem({ quote_id: quoteId, description: 'Forged line', quantity: 1 } as any)).toHaveProperty('permissionError');
      expect(await actions.updateQuoteItem(required, { unit_price: 1 })).toHaveProperty('permissionError');
      expect(await actions.removeQuoteItem(required)).toHaveProperty('permissionError');
      expect(await actions.reorderQuoteItems(quoteId, [optional, required])).toHaveProperty('permissionError');
      expect(await actions.createQuoteRevision(quoteId)).toHaveProperty('permissionError');
      expect(await actions.deleteQuote(quoteId)).toHaveProperty('permissionError');
    }
    expect(await decide({
      tenantId, quoteId, actor: { kind: 'portal_user', userId: portalUser.user_id },
      context: { contentFingerprint: await loadFingerprint(tenantId, quoteId) },
      action: 'accept', selections: { selectedOptionalQuoteItemIds: [] },
    })).toMatchObject({ status: 'decided' });
    expect((await quoteRow(tenantId, quoteId)).title).toBe('Decision fixture');
    expect(await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).first()).toMatchObject({ is_selected: false });
  });

  it('T015 checks both grants and client ownership and removes the previous accepted value and evidence', async () => {
    const { changeQuoteOpportunity } = await import('@alga-psa/opportunities/lib/changeQuoteOpportunity');
    const { createQuoteActionAuthorizer } = await import('@alga-psa/authorization/quoteActionAuthorization');
    const { hasPermission } = await import('@alga-psa/authorization/rbac');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const actor = await addUser(tenantId, { permissions: [['billing', 'update'], ['opportunities', 'update']] });
    const finance = await addUser(tenantId, { permissions: [['billing', 'update']] });
    const sales = await addUser(tenantId, { permissions: [['opportunities', 'update']] });
    const { quoteId } = await addQuote(tenantId, clientId, 'accepted');
    const ids = [uuidv4(), uuidv4(), uuidv4()];
    await tt(tenantId, 'opportunities').insert(ids.map((id, index) => ({
      tenant: tenantId, opportunity_id: id, opportunity_number: `O-${index}`,
      client_id: index === 2 ? otherClientId : clientId, title: 'Deal', opportunity_type: 'new_logo',
      owner_id: actor.user_id, created_by: actor.user_id, currency_code: 'USD', last_activity_at: new Date(),
    })));
    const link = (id: string | null, user = actor) => changeQuoteOpportunity(db, {
      tenant: tenantId, quoteId, opportunityId: id, actorUserId: user.user_id,
      authorize: async (trx, quote) => createQuoteActionAuthorizer(trx, {
        tenant: tenantId, userId: user.user_id, userType: 'internal',
        roleIds: user.roles.map(({ role_id }) => role_id),
      }, (resource, action) => hasPermission(user, resource, action, trx))('link', quote),
    });
    await expect(link(ids[0], finance)).rejects.toThrow('Permission denied');
    await expect(link(ids[0], sales)).rejects.toThrow('Permission denied');
    await expect(link(ids[2])).rejects.toThrow('same client');
    await link(ids[0]);
    await expect(link(null, finance)).rejects.toThrow('Permission denied');
    await expect(link(null, sales)).rejects.toThrow('Permission denied');
    expect(await quoteRow(tenantId, quoteId)).toMatchObject({ opportunity_id: ids[0] });
    expect(await tt(tenantId, 'opportunities').where({ opportunity_id: ids[0] }).first())
      .toMatchObject({ values_locked_by_quote: true, nrr_cents: '20000' });
    actionBundleRules.set(tenantId, (action, id, resource) =>
      resource === 'opportunity' && action === 'update' && id === ids[0] ? [{
        id: 'opportunity-scope', resource, action, templateKey: 'selected_clients',
        selectedClientIds: [otherClientId], redactedFields: [],
      }] : []);
    await expect(link(ids[1])).rejects.toThrow('Cannot update quote opportunity');
    expect(await quoteRow(tenantId, quoteId)).toMatchObject({ opportunity_id: ids[0] });
    actionBundleRules.delete(tenantId);
    await link(ids[1]);
    expect(await tt(tenantId, 'opportunities').where({ opportunity_id: ids[0] }).first())
      .toMatchObject({ values_locked_by_quote: false, nrr_cents: '0' });
    expect(await tt(tenantId, 'opportunities').where({ opportunity_id: ids[1] }).first())
      .toMatchObject({ values_locked_by_quote: true, nrr_cents: '20000' });
    expect(await tt(tenantId, 'opportunity_evidence').where({ opportunity_id: ids[0], ref_id: quoteId }).whereNull('corrected_at'))
      .toHaveLength(0);
  });

  it('duplicates a linked quote without its opportunity and leaves the original linked', async () => {
    const { duplicateQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'create']] });
    const { quoteId } = await addQuote(tenantId, clientId, 'draft');
    const opportunityId = uuidv4();
    await tt(tenantId, 'opportunities').insert({
      tenant: tenantId, opportunity_id: opportunityId, opportunity_number: 'O-DUP', client_id: clientId, title: 'Deal',
      opportunity_type: 'new_logo', owner_id: mockCurrentUser.user_id, created_by: mockCurrentUser.user_id,
      currency_code: 'USD', last_activity_at: new Date(),
    });
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ opportunity_id: opportunityId });

    const copy: any = await duplicateQuote(quoteId);
    expect(copy).toMatchObject({ status: 'draft', client_id: clientId });
    expect(await quoteRow(tenantId, copy.quote_id)).toMatchObject({ opportunity_id: null });
    expect(await quoteRow(tenantId, quoteId)).toMatchObject({ opportunity_id: opportunityId });
  });

  it('creates a quote from an opportunity only for a user who may also link it', async () => {
    const { createQuoteForOpportunity } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const seller = await addUser(tenantId, { permissions: [['billing', 'create'], ['billing', 'read']] });
    const linker = await addUser(tenantId, {
      permissions: [['billing', 'create'], ['billing', 'read'], ['billing', 'update'], ['opportunities', 'update']],
    });
    const opportunityId = uuidv4();
    await tt(tenantId, 'opportunities').insert({
      tenant: tenantId, opportunity_id: opportunityId, opportunity_number: 'O-NEW', client_id: clientId, title: 'Deal',
      opportunity_type: 'new_logo', owner_id: seller.user_id, created_by: seller.user_id,
      currency_code: 'USD', last_activity_at: new Date(),
    });
    const input = { client_id: clientId, title: 'From the deal', quote_date: '2026-12-01', valid_until: '2027-01-31' } as any;

    mockCurrentUser = seller;
    expect(await createQuoteForOpportunity(opportunityId, input)).toHaveProperty('permissionError');
    expect(await tt(tenantId, 'quotes').where({ client_id: clientId })).toHaveLength(0);

    mockCurrentUser = linker;
    const created: any = await createQuoteForOpportunity(opportunityId, input);
    expect(await quoteRow(tenantId, created.quote_id)).toMatchObject({ client_id: clientId, opportunity_id: opportunityId });
  });

  it('refuses to revise a quote whose line is sited at another client', async () => {
    const { createQuoteRevision } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const otherClientId = await addClient(tenantId);
    const { quoteId, required } = await addQuote(tenantId, clientId, 'sent');
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const [foreign] = await tt(tenantId, 'client_locations').insert({
      tenant: tenantId, client_id: otherClientId, location_id: uuidv4(), city: 'Test city',
      country_code: 'US', country_name: 'United States', location_name: 'Other office', address_line1: 'Street',
    }).returning('location_id');
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ location_id: foreign.location_id });

    expect(await createQuoteRevision(quoteId))
      .toMatchObject({ actionError: 'Quote item location_id must belong to the quote client' });
    expect(await quoteRow(tenantId, quoteId)).toMatchObject({ status: 'sent' });

    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ location_id: null });
    expect(await createQuoteRevision(quoteId)).toMatchObject({ status: 'draft', version: 2 });
  });

  it('T016 rejects a decision or provenance patch through generic update', async () => {
    const { updateQuote, createQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    mockCurrentUser = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update'], ['billing', 'create']] });
    const { quoteId } = await addQuote(tenantId, clientId, 'draft');
    for (const patch of [
      { status: 'approved' }, { status: 'sent' }, { status: 'accepted' },
      { created_by: null }, { updated_by: uuidv4() }, { sent_at: new Date() },
      { converted_invoice_id: uuidv4() }, { opportunity_id: uuidv4() },
    ]) {
      expect(await updateQuote(quoteId, patch as any)).toHaveProperty('actionError');
    }
    expect(await createQuote({
      client_id: clientId, title: 'Forged', quote_date: '2026-12-27', valid_until: '2027-01-01',
      created_by: uuidv4(), opportunity_id: uuidv4(),
    } as any)).toHaveProperty('actionError');
    expect((await quoteRow(tenantId, quoteId)).status).toBe('draft');
    expect(await decisions(tenantId, quoteId)).toHaveLength(0);
    expect(onQuoteAcceptedSpy).not.toHaveBeenCalled();
  });

  it('T010 retains decision content after changes to addresses and quote lines', async () => {
    const { loadPublicQuoteContent, computePublicQuoteFingerprint, createPDFGenerationService } = await import('@alga-psa/billing/services');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const { quoteId, required } = await addQuote(tenantId, clientId);
    const [location] = await tt(tenantId, 'client_locations').insert({
      tenant: tenantId, client_id: clientId, location_id: uuidv4(), city: 'Test city', country_code: 'US', country_name: 'United States', location_name: 'Signing office', address_line1: 'Original address',
    }).returning('location_id');
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ location_id: location.location_id });
    const fingerprint = await computePublicQuoteFingerprint(db, tenantId, quoteId);
    await tt(tenantId, 'client_locations').where({ location_id: location.location_id }).update({ address_line1: 'Corrected before signing' });
    expect(await computePublicQuoteFingerprint(db, tenantId, quoteId)).not.toBe(fingerprint);
    const actor = { kind: 'access_link', linkId: uuidv4(), email: 'signer@example.com' };
    expect(await decide({
      tenantId, quoteId, action: 'accept', actor, signer: { name: 'Snapshot Signer', email: actor.email },
    })).toMatchObject({ status: 'decided' });
    const [decision] = await decisions(tenantId, quoteId);
    expect(decision.snapshot_id).toEqual(expect.any(String));
    expect(decision.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
    const original = await loadPublicQuoteContent(db, tenantId, quoteId);
    expect(original?.decisionContent).toBe('snapshot');
    expect(original?.view.locations[0].address_line1).toBe('Corrected before signing');
    const pdf = createPDFGenerationService(tenantId);
    // Capture the exact HTML handed to Chromium by the signed-PDF path.
    vi.spyOn(pdf as any, 'generatePDFBuffer').mockImplementation(async (html) => Buffer.from(String(html)));
    const originalPdfHtml = (await pdf.generatePDF({ quoteId, userId: '', publicQuote: true })).toString();
    expect(originalPdfHtml.includes('Snapshot Signer')).toBe(true);
    await tt(tenantId, 'client_locations').where({ location_id: location.location_id }).update({ address_line1: 'Moved after signing' });
    await tt(tenantId, 'quotes').where({ quote_id: quoteId }).update({ tax: 99 });
    await tt(tenantId, 'quote_items').where({ quote_item_id: required }).update({ description: 'Edited after signing' });
    expect(await loadPublicQuoteContent(db, tenantId, quoteId)).toEqual(original);
    const renderedPdfHtml = (await pdf.generatePDF({ quoteId, userId: '', publicQuote: true })).toString();
    expect(renderedPdfHtml === originalPdfHtml).toBe(true);
    expect(JSON.stringify(decision.snapshot_content.pdf)).toContain('Corrected before signing');
    expect(JSON.stringify(decision.snapshot_content.pdf)).not.toContain('Moved after signing');
  });

  it('a second decide on a decided quote returns not_pending and writes nothing', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const { quoteId } = await addQuote(tenantId, clientId);
    const actor = { kind: 'access_link', linkId: uuidv4(), email: 'x@example.com' };

    expect((await decide({ tenantId, quoteId, action: 'accept', actor }) as any).status).toBe('decided');
    expect(await decide({ tenantId, quoteId, action: 'accept', actor })).toEqual({ status: 'not_pending', currentStatus: 'accepted' });
    expect(await decide({ tenantId, quoteId, action: 'reject', actor, comment: 'changed my mind' }))
      .toEqual({ status: 'not_pending', currentStatus: 'accepted' });

    expect(await decisions(tenantId, quoteId)).toHaveLength(1);
    expect(await activities(tenantId, quoteId, 'accepted')).toHaveLength(1);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);
  });

  it('concurrent accepts: exactly one wins, the others are refused without writing, hook fires once', async () => {
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const { quoteId, optional } = await addQuote(tenantId, clientId);
    const attempt = (selected: string[]) => decide({
      tenantId, quoteId, action: 'accept',
      actor: { kind: 'access_link', linkId: uuidv4(), email: 'x@example.com' },
      selections: { selectedOptionalQuoteItemIds: selected },
    });

    const results: any[] = await Promise.all([attempt([]), attempt([optional]), attempt([]), attempt([optional])]);

    expect(results.filter((r) => r.status === 'decided')).toHaveLength(1);
    // Losers queue on the row lock and then see the decided quote.
    const losers = results.filter((r) => r.status !== 'decided');
    expect(losers).toHaveLength(3);
    for (const loser of losers) {
      expect(loser.status === 'already_decided' || (loser.status === 'not_pending' && loser.currentStatus === 'accepted')).toBe(true);
    }
    expect(await decisions(tenantId, quoteId)).toHaveLength(1);
    expect(await activities(tenantId, quoteId, 'accepted')).toHaveLength(1);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);
    // The winner's selection is what was persisted, not a loser's.
    const [decision] = await decisions(tenantId, quoteId);
    const item = await tt(tenantId, 'quote_items').where({ quote_item_id: optional }).first();
    expect(item.is_selected).toBe(decision.selections.selected_optional_quote_item_ids.includes(optional));
  });
  // quote_decisions.actor_user_id / contact_id are NO ACTION composite FKs on Citus (and
  // on PG < 15), so every hard-delete path must clear them itself. Plain PG15+ declares
  // SET NULL (col) and would hide a missing clear, hence the explicit code-path asserts.
  describe('hard-delete paths clear quote_decisions links', () => {
    it('deleting a contact nulls contact_id via clearContactLinksBeforeDelete and keeps the row and signer', async () => {
      const { clearContactLinksBeforeDelete } = await import('../../../../shared/models/contactModel');
      const tenantId = await createTenantFixture();
      const clientId = await addClient(tenantId);
      const contactId = await addContact(tenantId, clientId);
      const { quoteId } = await addQuote(tenantId, clientId);
      await decide({
        tenantId, quoteId, action: 'accept',
        actor: { kind: 'access_link', linkId: uuidv4(), contactId, email: 'casey@example.com' },
        signer: { name: 'Casey Contact', email: 'casey@example.com' },
      });
      expect((await decisions(tenantId, quoteId))[0].contact_id).toBe(contactId);

      await db.transaction(async (trx) => {
        await clearContactLinksBeforeDelete(trx, tenantId, contactId);
        // Asserted before the delete so it proves the code path, not the FK action.
        expect((await tenantDb(trx, tenantId).table('quote_decisions').where({ quote_id: quoteId }))[0].contact_id).toBeNull();
        await tenantDb(trx, tenantId).table('contacts').where({ contact_name_id: contactId }).del();
      });

      const [row] = await decisions(tenantId, quoteId);
      expect(row).toMatchObject({ contact_id: null, signer_name: 'Casey Contact', signer_email: 'casey@example.com' });
    });
  });
});
