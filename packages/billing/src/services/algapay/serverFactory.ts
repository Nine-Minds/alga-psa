import type { AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';
import { loadAlgaPayServerConfig } from './connectionConfig';
import { AlgaPayConnectionService } from './connectionService';
import { createKnexAlgaPayConnectionStore } from './connectionStore';
import {
  createAlgaPaySecretStore,
  createServerAlgaPaySyncEngineWithRegistry,
} from './outboundServerFactory';
import { AlgaPayPublishGate } from './publishGate';
import type { AlgaPaySyncEngine } from './syncEngine';
import {
  getAlgaPaySyncObservability,
  type AlgaPaySyncObservabilityOptions,
  type AlgaPaySyncObservabilityReport,
} from './syncObservability';
import {
  getAlgaPaySyncHandlerRegistry,
  type AlgaPaySyncHandlerRegistry,
} from './syncRegistry';
import { createKnexAlgaPaySyncStore } from './syncStore';

export {
  createAlgaPaySecretStore,
  createServerAlgaPayOutboundSyncEngine,
} from './outboundServerFactory';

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

/** Server-only composition for the outbound AlgaPay sync engine (S5/S7). */
export async function createServerAlgaPaySyncEngine(options?: {
  tenant?: string;
  registry?: AlgaPaySyncHandlerRegistry;
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
}): Promise<AlgaPaySyncEngine> {
  return createServerAlgaPaySyncEngineWithRegistry(getAlgaPaySyncHandlerRegistry, options);
}

/** Server-only payer-data-free sync observability query for a single tenant (S5). */
export async function getServerAlgaPaySyncObservability(
  tenant: string,
  options?: AlgaPaySyncObservabilityOptions,
): Promise<AlgaPaySyncObservabilityReport> {
  const { knex } = await createTenantKnex(tenant);
  return getAlgaPaySyncObservability(createKnexAlgaPaySyncStore(knex, options?.clock), tenant, options);
}
