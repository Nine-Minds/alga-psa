import type { Knex } from 'knex';
import type { AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import type { AlgaPayRetryConfig } from '@alga-psa/shared/lib/algapay';
import { loadAlgaPayServerConfig } from './connectionConfig';
import { AlgaPayConnectionService } from './connectionService';
import { createKnexAlgaPayConnectionStore } from './connectionStore';
import { AlgaPayPublishGate } from './publishGate';
import { createAlgaPayExternalReferenceResolver } from './publishPolicy';
import { AlgaPaySyncEngine } from './syncEngine';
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

export interface CreateServerAlgaPayPublishGateOptions {
  /** Optional tenant scope for `createTenantKnex`. */
  tenant?: string;
  /**
   * When true, configures the gate's `AlgaPayClient` with `retry: { maxAttempts: 1 }`
   * so ambiguous transport/gateway failures surface immediately to GET-before-retry recovery.
   */
  singleAttempt?: boolean;
  /** Explicit client retry configuration override. */
  clientRetry?: AlgaPayRetryConfig;
}

/** Server-only composition for the single canonical outbound publish gate (S5/S7/S8). */
export async function createServerAlgaPayPublishGate(
  options?: CreateServerAlgaPayPublishGateOptions,
): Promise<AlgaPayPublishGate> {
  const config = loadAlgaPayServerConfig();
  const { knex } = await createTenantKnex(options?.tenant);
  const clientRetry =
    options?.clientRetry ?? (options?.singleAttempt ? { maxAttempts: 1 } : undefined);
  return new AlgaPayPublishGate({
    config,
    store: createKnexAlgaPayConnectionStore(knex),
    secrets: await createAlgaPaySecretStore(),
    ...(options?.singleAttempt ? { singleAttempt: true } : {}),
    ...(clientRetry ? { clientRetry } : {}),
  });
}

/** Server-only composition for the outbound AlgaPay sync engine (S5/S7). */
export async function createServerAlgaPaySyncEngine(options?: {
  tenant?: string;
  registry?: AlgaPaySyncHandlerRegistry;
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
  publishInvoiceDocuments?: (
    trx: Knex.Transaction,
    tenant: string,
    invoiceId: string,
  ) => Promise<number>;
}): Promise<AlgaPaySyncEngine> {
  const config = loadAlgaPayServerConfig();
  const { knex } = await createTenantKnex(options?.tenant);
  return new AlgaPaySyncEngine({
    config,
    store: createKnexAlgaPaySyncStore(knex, undefined, {
      publishInvoiceDocuments: options?.publishInvoiceDocuments,
    }),
    secrets: await createAlgaPaySecretStore(),
    registry: options?.registry ?? getAlgaPaySyncHandlerRegistry(),
    externalReferenceResolver:
      options?.externalReferenceResolver ?? createAlgaPayExternalReferenceResolver(config),
  });
}

/** Server-only payer-data-free sync observability query for a single tenant (S5). */
export async function getServerAlgaPaySyncObservability(
  tenant: string,
  options?: AlgaPaySyncObservabilityOptions,
): Promise<AlgaPaySyncObservabilityReport> {
  const { knex } = await createTenantKnex(tenant);
  return getAlgaPaySyncObservability(createKnexAlgaPaySyncStore(knex, options?.clock), tenant, options);
}
