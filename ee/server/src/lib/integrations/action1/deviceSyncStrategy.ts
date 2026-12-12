import { runWithTenant } from '@alga-psa/db';
import { runAction1DeviceSync } from './service';

export const action1DeviceSyncStrategy = {
  async syncDevicesIncremental(input: { tenantId: string; integrationId: string; since: Date }) {
    // The service resolves its connection through createTenantKnex(), which
    // reads the AsyncLocalStorage tenant a job does not have.
    return runWithTenant(input.tenantId, async () => {
      const result = await runAction1DeviceSync(input.tenantId, { integrationId: input.integrationId, since: input.since });
      // The job advances the delta cursor on any resolved promise, so a failed
      // organization — whether its listing or its write failed — has to throw
      // or its endpoints are skipped for good. What other organizations wrote
      // is already committed and stays.
      if (result.failed > 0 || result.errors.length > 0) {
        throw new Error(`Action1 device sync failed for ${result.failed} endpoint(s)${result.errors.length ? `: ${result.errors.join('; ')}` : ''}`);
      }
      return { devicesProcessed: result.devicesProcessed };
    });
  },
};
