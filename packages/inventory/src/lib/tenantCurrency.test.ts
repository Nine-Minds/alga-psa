import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState: {
  defaultBillingSettingsRow: { default_currency_code: string | null } | undefined;
} = {
  defaultBillingSettingsRow: undefined,
};

const mockKnex = ((table: string) => {
  const query = {
    where() {
      return query;
    },
    select() {
      return query;
    },
    async first() {
      if (table === 'default_billing_settings') {
        return mockState.defaultBillingSettingsRow;
      }
      return undefined;
    },
  };
  return query;
}) as any;

vi.mock('@alga-psa/db', () => ({
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => conn(table).where({ tenant }),
  }),
}));

import { resolveConfiguredTenantCurrency, resolveTenantCurrency } from './tenantCurrency';

describe('tenantCurrency AMP currency guard', () => {
  beforeEach(() => {
    mockState.defaultBillingSettingsRow = undefined;
  });

  it('resolveConfiguredTenantCurrency returns null when default_billing_settings has no row', async () => {
    const result = await resolveConfiguredTenantCurrency(mockKnex, 'tenant-1');
    expect(result).toBeNull();
  });

  it('resolveConfiguredTenantCurrency returns null when default_currency_code is blank or null', async () => {
    mockState.defaultBillingSettingsRow = { default_currency_code: null };
    expect(await resolveConfiguredTenantCurrency(mockKnex, 'tenant-1')).toBeNull();

    mockState.defaultBillingSettingsRow = { default_currency_code: '   ' };
    expect(await resolveConfiguredTenantCurrency(mockKnex, 'tenant-1')).toBeNull();
  });

  it('resolveConfiguredTenantCurrency returns trimmed currency code when configured', async () => {
    mockState.defaultBillingSettingsRow = { default_currency_code: ' EUR ' };
    expect(await resolveConfiguredTenantCurrency(mockKnex, 'tenant-1')).toBe('EUR');
  });

  it('resolveTenantCurrency still falls back to USD for interactive inventory flows', async () => {
    expect(await resolveTenantCurrency(mockKnex, 'tenant-1')).toBe('USD');
  });
});
