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
  if (await db.schema.hasTable('billing_profile_autopay')) await tt(tenantId, 'billing_profile_autopay').del();
  for (const table of [
    'document_associations', 'documents', 'external_files',
    'usage_tracking', 'bucket_usage', 'contract_line_buckets', 'contract_line_services', 'client_contracts',
    'contract_lines', 'contracts', 'service_catalog', 'service_types', 'invoices',
    'client_portal_user_billing_profiles', 'payment_methods', 'client_billing_profiles',
    'quote_decisions', 'quote_activities', 'quote_items', 'quotes', 'next_number', 'user_roles',
    'tickets', 'statuses', 'priorities', 'boards', 'role_permissions', 'roles', 'permissions', 'users', 'contacts', 'clients', 'tenant_settings',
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
    await expect(actions.getClientPortalAutopayProfile(foreign.profile)).rejects.toThrow('Billing profile not found');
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
    });
  });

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

  it('updateQuote(status:accepted) routes through the service: one msp_marked row, hook once, patch fields applied; repeats and drafts are refused', async () => {
    const { updateQuote } = await import('@alga-psa/billing/actions/quoteActions');
    const tenantId = await createTenantFixture();
    const clientId = await addClient(tenantId);
    const me = await addUser(tenantId, { permissions: [['billing', 'read'], ['billing', 'update']] });
    const { quoteId } = await addQuote(tenantId, clientId);
    mockCurrentUser = me;

    const result: any = await updateQuote(quoteId, { status: 'accepted', title: 'Renamed on accept' } as any);

    expect(result.status).toBe('accepted');
    expect(result.title).toBe('Renamed on accept');
    const row = await quoteRow(tenantId, quoteId);
    expect(row.accepted_by).toBe(me.user_id);
    expect(row.accepted_at).toBeTruthy();
    const rows = await decisions(tenantId, quoteId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'accepted', method: 'msp_marked', actor_user_id: me.user_id });
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);

    await expect(updateQuote(quoteId, { status: 'accepted' } as any)).rejects.toThrow(
      'Invalid quote status transition from accepted to accepted'
    );
    expect(await decisions(tenantId, quoteId)).toHaveLength(1);
    expect(onQuoteAcceptedSpy).toHaveBeenCalledTimes(1);

    const draft = await addQuote(tenantId, clientId, 'draft');
    await expect(updateQuote(draft.quoteId, { status: 'accepted' } as any)).rejects.toThrow(
      'Invalid quote status transition from draft to accepted'
    );
    expect(await decisions(tenantId, draft.quoteId)).toHaveLength(0);
    expect((await quoteRow(tenantId, draft.quoteId)).status).toBe('draft');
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
