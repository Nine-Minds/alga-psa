import { isAlgaPayFlagEnabled } from './hostedLinkResolver';
import type { Knex } from 'knex';
import type { AlgapayInvoiceDelegationRow } from '@alga-psa/db';
import { createTenantKnex } from '@alga-psa/db';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { loadAlgaPayServerConfig } from './connectionConfig';
import { getAlgaPayOutboundSyncHandlerRegistry } from './outboundRegistry';
import { createAlgaPayExternalReferenceResolver } from './publishPolicy';
import { AlgaPaySyncEngine } from './syncEngine';
import type { AlgaPaySyncHandlerRegistry } from './syncRegistryCore';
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

/**
 * Shared server-only composition helper parameterized by the default handler registry.
 */
export async function createServerAlgaPaySyncEngineWithRegistry(
  defaultRegistry: () => AlgaPaySyncHandlerRegistry,
  options?: {
    tenant?: string;
    registry?: AlgaPaySyncHandlerRegistry;
    recoverInvoiceCredit?: (knex: Knex, tenant: string, now: Date) => Promise<void>;
    externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
    publishInvoiceDocuments?: (
      trx: Knex.Transaction,
      tenant: string,
      invoiceId: string,
    ) => Promise<number>;
  },
): Promise<AlgaPaySyncEngine> {
  const config = loadAlgaPayServerConfig();
  const { knex } = await createTenantKnex(options?.tenant);
  return new AlgaPaySyncEngine({
    config,
    recoverInvoiceCredit: options?.recoverInvoiceCredit?.bind(null, knex),
    isCollectionEnabled: (tenantId) => isAlgaPayFlagEnabled({ tenantId }).catch(() => false),
    store: createKnexAlgaPaySyncStore(knex, undefined, {
      publishInvoiceDocuments: options?.publishInvoiceDocuments,
    }),
    secrets: await createAlgaPaySecretStore(),
    registry: options?.registry ?? defaultRegistry(),
    externalReferenceResolver:
      options?.externalReferenceResolver ?? createAlgaPayExternalReferenceResolver(config),
  });
}

/**
 * Outbound-only AlgaPay sync engine composition for interactive server actions (`dispatchOutbox`).
 * Keeps interactive billing actions decoupled from inbound money-posting handlers.
 */
export async function createServerAlgaPayOutboundSyncEngine(options?: {
  tenant?: string;
  registry?: AlgaPaySyncHandlerRegistry;
  externalReferenceResolver?: (delegation: AlgapayInvoiceDelegationRow) => string;
  publishInvoiceDocuments?: (
    trx: Knex.Transaction,
    tenant: string,
    invoiceId: string,
  ) => Promise<number>;
}): Promise<AlgaPaySyncEngine> {
  return createServerAlgaPaySyncEngineWithRegistry(getAlgaPayOutboundSyncHandlerRegistry, options);
}
