import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as any,
  status: 'sent',
  hasPermission: vi.fn(),
  createService: vi.fn(),
  expire: vi.fn(),
  getLink: vi.fn(),
  getActiveLink: vi.fn(),
  getStatus: vi.fn(),
}));

vi.mock('../lib/authHelpers', () => ({ getCurrentUserAsync: async () => state.user }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: state.hasPermission }));
vi.mock('../services/enterprisePaymentsBridge', () => ({
  isEnterpriseBuild: () => true,
  loadEnterprisePaymentsModule: async () => ({ PaymentService: { create: state.createService } }),
}));
vi.mock('../services/invoiceCollectionOwner', () => ({ resolveInvoiceCollectionOwner: async () => ({ owner: 'direct' }) }));
vi.mock('../services/algapay/hostedLinkResolver', () => ({
  isAlgaPayFlagEnabled: vi.fn(),
  lookupAlgaPayInvoiceHostedLink: vi.fn(),
}));
vi.mock('../services/autopayBridge', () => ({
  getInvoiceAutopayContextsForTenant: vi.fn(),
  chargeInvoiceWithAutopayNow: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: (_knex: unknown, tenant: string) => ({
    tenantJoin: vi.fn(),
    table(name: string) {
      const where: Record<string, string> = {};
      const query = {
        where(values: Record<string, string> | string, value?: string) {
          Object.assign(where, typeof values === 'string' ? { [values]: value } : values);
          return query;
        },
        select: () => name === 'contacts' ? query : Promise.resolve([]),
        async first() {
          if (tenant !== 'tenant') return undefined;
          if (name === 'contacts' && where.contact_name_id === 'contact') return { client_id: 'owner' };
          if (name === 'contacts' && where.contact_name_id === 'other-contact') return { client_id: 'other-client' };
          if (name !== 'invoices' || where.invoice_id !== 'invoice') return undefined;
          if (where.client_id && where.client_id !== 'owner') return undefined;
          return {
            invoice_id: 'invoice', client_id: 'owner', status: state.status,
            total_amount: 100, credit_applied: 0, finalized_at: '2026-01-02',
          };
        },
      };
      return query;
    },
  }),
}));

import * as actions from './paymentActions';
import { expireInvoicePaymentLinksForTerminalStatus } from '../lib/payments/paymentServiceInternal';
import { hasMspInvoicePermission } from '../lib/invoiceAuthorization';

const msp = { tenant: 'tenant', user_type: 'internal', user_id: 'staff' };
const client = { tenant: 'tenant', user_type: 'client', user_id: 'portal', contact_id: 'contact', clientId: 'ignored' };

beforeEach(() => {
  vi.clearAllMocks();
  state.user = msp;
  state.status = 'sent';
  state.hasPermission.mockResolvedValue(true);
  state.createService.mockResolvedValue({
    hasEnabledProvider: async () => true,
    expireActiveLinksForInvoice: state.expire,
    getOrCreatePaymentLink: state.getLink.mockResolvedValue({ url: 'https://example.test/pay' }),
    getActivePaymentLink: state.getActiveLink.mockResolvedValue({ url: 'https://example.test/pay' }),
    getInvoicePaymentStatus: state.getStatus.mockResolvedValue({ status: 'pending' }),
  });
});

describe('invoice payment server actions', () => {
  it('has no tenant-trusting Server Action exports', () => {
    expect(actions).not.toHaveProperty('getInvoicePaymentLinkUrlForEmail');
    expect(actions).not.toHaveProperty('getPaymentService');
    expect(actions).not.toHaveProperty('expireInvoicePaymentLinksForTerminalStatus');
  });

  it.each([
    ['create', actions.getOrCreateInvoicePaymentLink],
    ['active', actions.getActiveInvoicePaymentLinkUrl],
    ['status', actions.getInvoicePaymentStatus],
  ])('%s requires authorized invoice scope before loading a payment provider', async (_name, action) => {
    for (const user of [null, { ...msp, tenant: 'foreign' }, { ...client, contact_id: null }, { ...client, contact_id: 'other-contact' }, { ...client, contact_id: 'unrelated' }]) {
      state.user = user;
      expect(await action('invoice')).toBeNull();
    }
    state.user = msp;
    state.hasPermission.mockResolvedValue(false);
    expect(await action('invoice')).toBeNull();
    expect(state.createService).not.toHaveBeenCalled();

    state.user = client;
    expect(await action('invoice')).toBeTruthy();
    state.user = msp;
    state.hasPermission.mockResolvedValue(true);
    expect(await action('invoice')).toBeTruthy();
    expect(state.createService).toHaveBeenCalledTimes(2);
  });

  it.each(['paid', 'cancelled'])('expires links only when persisted status is %s', async (status) => {
    await expireInvoicePaymentLinksForTerminalStatus('tenant', 'invoice', status);
    await expireInvoicePaymentLinksForTerminalStatus('foreign', 'invoice', status);
    expect(state.expire).not.toHaveBeenCalled();
    expect(state.createService).not.toHaveBeenCalled();

    state.status = status;
    await expireInvoicePaymentLinksForTerminalStatus('tenant', 'invoice', status);
    expect(state.expire).toHaveBeenCalledWith('invoice', 'invoice_not_payable', status);
  });
});

it('checks MSP principal type and tenant membership before the named permission', async () => {
  const allowed = (user: unknown, tenant: string) => hasMspInvoicePermission(user as never, tenant, ['invoice', 'finalize']);
  await expect(allowed(client, 'tenant')).resolves.toBe(false);
  await expect(allowed(msp, 'foreign')).resolves.toBe(false);
  expect(state.hasPermission).not.toHaveBeenCalled();
  await expect(allowed(msp, 'tenant')).resolves.toBe(true);
  expect(state.hasPermission).toHaveBeenCalledWith(msp, 'invoice', 'finalize', undefined);
  state.hasPermission.mockResolvedValue(false);
  await expect(allowed(msp, 'tenant')).resolves.toBe(false);
});
