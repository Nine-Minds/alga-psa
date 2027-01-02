/** Community Edition takes no license payments: the payment hook is absent and inert. */
import { describe, expect, it } from 'vitest';
import { storeOnlyExecutionProvider } from '../../../lib/service-requests/providers/builtins/storeOnlyExecutionProvider';
import { ticketOnlyExecutionProvider } from '../../../lib/service-requests/providers/builtins/ticketOnlyExecutionProvider';
import {
  getApplianceLicenseIssuanceState,
  startApplianceLicenseIssuance,
} from '../../../../../packages/ee/src/lib/workflows/applianceLicenseIssuanceTemporal';

describe('Community Edition payment hook', () => {
  it('is not implemented by any built-in provider', () => {
    for (const provider of [storeOnlyExecutionProvider, ticketOnlyExecutionProvider]) {
      expect(provider.checkAwaitingPayment).toBeUndefined();
      expect(provider.getPaymentLink).toBeUndefined();
    }
  });

  it('has issuance stubs that refuse', async () => {
    await expect(getApplianceLicenseIssuanceState('pi_1')).rejects.toThrow('Enterprise Edition');
    await expect(startApplianceLicenseIssuance('pi_1', {} as never)).rejects.toThrow('Enterprise Edition');
  });
});
