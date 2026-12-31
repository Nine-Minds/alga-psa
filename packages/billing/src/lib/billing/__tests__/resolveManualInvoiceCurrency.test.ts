import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MissingManualInvoiceCurrencyError,
  resolveManualInvoiceCurrency,
} from '../resolveManualInvoiceCurrency';

function createMockTrx(settingsCurrency: string | null | undefined) {
  const queries: Array<{ table: string; tenantWhere?: unknown }> = [];
  const trx = vi.fn((table: string) => {
    const record: { table: string; tenantWhere?: unknown } = { table };
    queries.push(record);
    const builder: any = {
      where: vi.fn((arg1: unknown, arg2?: unknown) => {
        record.tenantWhere = arg2 !== undefined ? { [String(arg1)]: arg2 } : arg1;
        return builder;
      }),
      andWhere: vi.fn(() => builder),
      select: vi.fn(() => builder),
      first: vi.fn(async () =>
        table === 'default_billing_settings' && settingsCurrency !== undefined
          ? { default_currency_code: settingsCurrency }
          : undefined,
      ),
    };
    return builder;
  }) as any;

  return { trx, queries };
}

describe('resolveManualInvoiceCurrency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('prefers the explicit requested currency code and trims/uppercases it without querying billing settings', async () => {
    const { trx, queries } = createMockTrx('EUR');

    const code = await resolveManualInvoiceCurrency(trx, 'tenant-1', 'AUD', ' gbp ');

    expect(code).toBe('GBP');
    expect(queries).toHaveLength(0);
  });

  it('uses the client default currency when no requested currency is provided', async () => {
    const { trx, queries } = createMockTrx('EUR');

    const code = await resolveManualInvoiceCurrency(trx, 'tenant-1', ' aud ', undefined);

    expect(code).toBe('AUD');
    expect(queries).toHaveLength(0);
  });

  it('falls back to tenant default_billing_settings when request and client currencies are absent or blank', async () => {
    const { trx, queries } = createMockTrx(' eur ');

    const code = await resolveManualInvoiceCurrency(trx, 'tenant-1', '   ', null);

    expect(code).toBe('EUR');
    expect(queries).toEqual([
      expect.objectContaining({ table: 'default_billing_settings' }),
    ]);
  });

  it('throws MissingManualInvoiceCurrencyError when no currency is configured anywhere', async () => {
    const { trx } = createMockTrx(null);

    await expect(resolveManualInvoiceCurrency(trx, 'tenant-1', null, undefined))
      .rejects.toThrow(MissingManualInvoiceCurrencyError);
  });

  it('throws MissingManualInvoiceCurrencyError when default_billing_settings row does not exist', async () => {
    const { trx } = createMockTrx(undefined);

    await expect(resolveManualInvoiceCurrency(trx, 'tenant-1', '', '   '))
      .rejects.toThrow(MissingManualInvoiceCurrencyError);
  });
});
