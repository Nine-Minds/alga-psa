import { createTenantKnex } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { loadAlgaPayServerConfig } from './connectionConfig';
import { AlgaPayConnectionService } from './connectionService';
import { createKnexAlgaPayConnectionStore } from './connectionStore';
import { AlgaPayPublishGate } from './publishGate';
import type { AlgaPaySecretStore } from './types';

/** Installation secret store adapter: tenant secrets keyed by connection id. */
export async function createAlgaPaySecretStore(): Promise<AlgaPaySecretStore> {
  const provider = await getSecretProviderInstance();
  return {
    get: (tenant, name) => provider.getTenantSecret(tenant, name),
    set: (tenant, name, value) => provider.setTenantSecret(tenant, name, value),
    delete: (tenant, name) => provider.deleteTenantSecret(tenant, name),
  };
}

/** Server-only composition: env config (validated), tenant knex, installation secret store. */
export async function createServerAlgaPayConnectionService(): Promise<AlgaPayConnectionService> {
  const config = loadAlgaPayServerConfig();
  const { knex } = await createTenantKnex();
  return new AlgaPayConnectionService({
    config,
    store: createKnexAlgaPayConnectionStore(knex),
    secrets: await createAlgaPaySecretStore(),
  });
}

/** Server-only composition for the single canonical outbound publish gate (S5/S7). */
export async function createServerAlgaPayPublishGate(): Promise<AlgaPayPublishGate> {
  const config = loadAlgaPayServerConfig();
  const { knex } = await createTenantKnex();
  return new AlgaPayPublishGate({
    config,
    store: createKnexAlgaPayConnectionStore(knex),
    secrets: await createAlgaPaySecretStore(),
  });
}
