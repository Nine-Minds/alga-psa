import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  stripe: {
    customers: { retrieve: vi.fn(), update: vi.fn() },
  },
  rows: {} as Record<string, any>,
  inserts: [] as Array<{ table: string; row: any }>,
  auditLog: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock('@temporalio/activity', () => ({
  Context: { current: () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, heartbeat: vi.fn() }) },
}));
vi.mock('@alga-psa/core/secrets', () => ({ getSecret: async () => 'sk_test_fixture' }));
vi.mock('../../config/stripeClient.js', () => ({ createWorkerStripeClient: () => h.stripe }));
vi.mock('@alga-psa/db/admin.js', () => ({
  getAdminConnection: async () => ({ fn: { now: () => 'now()' } }),
  refreshAdminConnection: vi.fn(),
}));
vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const query = (table: string) => {
    const q: any = {
      where: () => q,
      first: async () => h.rows[table],
      insert: async (row: any) => { h.inserts.push({ table, row }); },
    };
    return q;
  };
  return {
    ...actual,
    auditLog: h.auditLog,
    tenantDb: () => ({ table: query, unscoped: (table: string) => query(table) }),
  };
});
vi.mock('../../services/email-service.js', () => ({
  emailService: Promise.resolve({ sendEmail: h.sendEmail }),
}));

import { stampCustomerTenantMetadata } from '../../services/stripe-service.js';
import { recordStripeCustomerStampAlert, stampStripeCustomerTenant } from '../stripe-activities.js';
import { recordReactivationPaymentAlert } from '../tenant-deletion-activities.js';

const TENANT = 'tenant-fixture-a';
const OTHER = 'tenant-fixture-b';

beforeEach(() => {
  h.stripe.customers.retrieve.mockReset();
  h.stripe.customers.update.mockReset().mockResolvedValue({});
  h.auditLog.mockReset();
  h.sendEmail.mockReset().mockResolvedValue({ messageId: 'm1' });
  h.inserts.length = 0;
  h.rows = {
    stripe_customers: { stripe_customer_external_id: 'cus_fixture' },
    stripe_customer_bindings: { tenant: TENANT },
  };
  delete process.env.REACTIVATION_REFUND_ALERT_EMAIL;
  process.env.BILLING_OPS_EMAIL = 'ops@example.test';
});

describe('stampCustomerTenantMetadata', () => {
  it('stamps an unstamped customer', async () => {
    h.stripe.customers.retrieve.mockResolvedValue({ id: 'cus_fixture', metadata: {} });
    await expect(stampCustomerTenantMetadata('cus_fixture', TENANT)).resolves.toEqual({ outcome: 'stamped' });
    expect(h.stripe.customers.update).toHaveBeenCalledWith('cus_fixture', { metadata: { tenant_id: TENANT } });
  });

  it('is a no-op when the customer already names the tenant (either key)', async () => {
    h.stripe.customers.retrieve.mockResolvedValue({ id: 'cus_fixture', metadata: { alga_tenant_id: TENANT } });
    await expect(stampCustomerTenantMetadata('cus_fixture', TENANT)).resolves.toEqual({ outcome: 'already_stamped' });
    expect(h.stripe.customers.update).not.toHaveBeenCalled();
  });

  it.each([
    ['another tenant', { id: 'cus_fixture', metadata: { tenant_id: OTHER } }, 'customer_names_other_tenant'],
    ['conflicting keys', { id: 'cus_fixture', metadata: { tenant_id: TENANT, alga_tenant_id: OTHER } }, 'customer_names_other_tenant'],
    ['a deleted customer', { id: 'cus_fixture', deleted: true }, 'customer_deleted'],
  ])('refuses %s without updating', async (_name, customer, reason) => {
    h.stripe.customers.retrieve.mockResolvedValue(customer);
    await expect(stampCustomerTenantMetadata('cus_fixture', TENANT)).resolves.toEqual({ outcome: 'refused', reason });
    expect(h.stripe.customers.update).not.toHaveBeenCalled();
  });

  it('rethrows Stripe errors so the activity retries', async () => {
    h.stripe.customers.retrieve.mockRejectedValue(new Error('Stripe unavailable'));
    await expect(stampCustomerTenantMetadata('cus_fixture', TENANT)).rejects.toThrow('Stripe unavailable');
  });
});

describe('stampStripeCustomerTenant', () => {
  it('stamps when the mapping and binding name the tenant', async () => {
    h.stripe.customers.retrieve.mockResolvedValue({ id: 'cus_fixture', metadata: {} });
    await expect(stampStripeCustomerTenant({ tenantId: TENANT, stripeCustomerId: 'cus_fixture' }))
      .resolves.toEqual({ outcome: 'stamped' });
  });

  it.each([
    ['no mapping', { stripe_customers: undefined, stripe_customer_bindings: { tenant: TENANT } }],
    ['binding to another tenant', { stripe_customers: { stripe_customer_external_id: 'cus_fixture' }, stripe_customer_bindings: { tenant: OTHER } }],
    ['no binding', { stripe_customers: { stripe_customer_external_id: 'cus_fixture' }, stripe_customer_bindings: undefined }],
  ])('returns mapping_mismatch for %s without touching Stripe', async (_name, rows) => {
    h.rows = rows;
    await expect(stampStripeCustomerTenant({ tenantId: TENANT, stripeCustomerId: 'cus_fixture' }))
      .resolves.toEqual({ outcome: 'refused', reason: 'mapping_mismatch' });
    expect(h.stripe.customers.retrieve).not.toHaveBeenCalled();
  });
});

describe('alerts', () => {
  it('recordStripeCustomerStampAlert writes an audit row and emails billing ops', async () => {
    const result = await recordStripeCustomerStampAlert({
      tenantId: TENANT, stripeCustomerId: 'cus_fixture', reason: 'customer_names_other_tenant', source: 'tenant_creation',
    });
    expect(result).toEqual({ success: true, emailed: true });
    expect(h.auditLog).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      tenant: TENANT,
      operation: 'stripe_customer_stamp_failed',
      tableName: 'stripe_customers',
      details: expect.objectContaining({ reason: 'customer_names_other_tenant', source: 'tenant_creation' }),
    }));
    expect(h.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'ops@example.test',
      subject: 'Stripe customer not stamped with tenant: customer_names_other_tenant',
    }));
    expect(h.inserts).toEqual([]);
  });

  it('recordStripeCustomerStampAlert still audits when no ops address is configured', async () => {
    delete process.env.BILLING_OPS_EMAIL;
    const result = await recordStripeCustomerStampAlert({
      tenantId: TENANT, stripeCustomerId: 'cus_fixture', reason: 'stamp_retries_exhausted', source: 'reactivation',
    });
    expect(result).toEqual({ success: true, emailed: false });
    expect(h.auditLog).toHaveBeenCalledTimes(1);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('recordReactivationPaymentAlert still records the refund row and sends the same mail', async () => {
    await recordReactivationPaymentAlert({
      tenantId: TENANT, stripeCheckoutSessionId: 'cs_fixture', stripeSubscriptionExternalId: 'sub_fixture', reason: 'duplicate_payment',
    } as any);
    expect(h.inserts).toEqual([{ table: 'pending_reactivation_refunds', row: expect.objectContaining({
      tenant: TENANT, stripe_checkout_session_id: 'cs_fixture', reason: 'duplicate_payment',
    }) }]);
    expect(h.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'ops@example.test',
      subject: 'Manual reactivation payment review: duplicate_payment',
      html: expect.stringContaining('<h1>Manual reactivation payment review</h1><p>Tenant: tenant-fixture-a</p>'),
      metadata: { tenantId: TENANT, entityType: 'tenant_reactivation', entityId: 'cs_fixture' },
    }));
  });
});
