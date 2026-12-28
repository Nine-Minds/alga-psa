import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/services/enterprisePaymentsBridge', () => ({
  loadEnterprisePaymentsModule: vi.fn(),
}));
vi.mock('../src/services/invoiceCollectionOwner', () => ({}));

import { getAutopayProfileOverview, getInvoiceAutopayContextsForTenant } from '../src/services/autopayBridge';
import { loadEnterprisePaymentsModule } from '../src/services/enterprisePaymentsBridge';

const loadModule = vi.mocked(loadEnterprisePaymentsModule);

describe('auto-pay display when the EE payments import fails', () => {
  it.each(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'])('handles direct module absence (%s)', async (code) => {
    loadModule.mockRejectedValue(Object.assign(new Error("Cannot find module '@enterprise/lib/payments'"), { code }));

    await expect(getAutopayProfileOverview('tenant', 'profile')).resolves.toEqual({ enabled: false, status: 'unavailable' });
    await expect(getInvoiceAutopayContextsForTenant('tenant', ['invoice'])).resolves.toEqual({});
  });

  it.each([
    Object.assign(new Error("Cannot find package 'stripe' imported from @enterprise/lib/payments"), { code: 'ERR_MODULE_NOT_FOUND' }),
    new Error('Payments initialization failed'),
  ])('propagates a genuine import failure (%s)', async (error) => {
    loadModule.mockRejectedValue(error);

    await expect(getAutopayProfileOverview('tenant', 'profile')).rejects.toBe(error);
    await expect(getInvoiceAutopayContextsForTenant('tenant', ['invoice'])).rejects.toBe(error);
  });

  it('does not hide service failures even if they look like import failures', async () => {
    const error = Object.assign(new Error("Cannot find module '@enterprise/lib/payments'"), { code: 'MODULE_NOT_FOUND' });
    loadModule.mockResolvedValue({ AutopayService: { create: vi.fn().mockRejectedValue(error) } });

    await expect(getAutopayProfileOverview('tenant', 'profile')).rejects.toBe(error);
    await expect(getInvoiceAutopayContextsForTenant('tenant', ['invoice'])).rejects.toBe(error);
  });
});
