import { expect, it } from 'vitest';
import * as actions from '@alga-psa/billing/actions/manualInvoiceActions';

it('does not expose the legacy wholesale manual invoice editor', () => {
  expect(actions).not.toHaveProperty('updateManualInvoice');
});
