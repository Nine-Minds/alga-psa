import { describe, expect, it } from 'vitest';

import { XeroAdapter } from '@alga-psa/billing/adapters/accounting/xeroAdapter';

// This suite runs with `@enterprise` resolved to the Community stubs.
describe('Xero adjustment accounting in Community Edition', () => {
  it('offers no adjustment provider', async () => {
    const adapter = await XeroAdapter.create();

    await expect(adapter.adjustmentAccounting('00000000-0000-0000-0000-000000000001', 'connection-a'))
      .resolves.toBeUndefined();
  });
});
