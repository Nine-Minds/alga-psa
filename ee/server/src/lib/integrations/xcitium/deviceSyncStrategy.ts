import { runWithTenant } from '@alga-psa/db';
import { syncXcitiumImportedDevices } from './service';

export const xcitiumDeviceSyncStrategy = {
  async syncDevicesIncremental(input: { tenantId: string; integrationId: string; since: Date }) {
    // v1 has no verified delta endpoint; refresh the explicitly imported identities.
    return runWithTenant(input.tenantId, () => syncXcitiumImportedDevices(input.tenantId, input.integrationId));
  },
};
