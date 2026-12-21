import type { TenantSelector } from '@alga-psa/jobs/fanout';
import logger from '@alga-psa/core/logger';
import { publishGeneratedDocumentsToClientWithDb } from '@alga-psa/billing/services';
import {
  createServerAlgaPaySyncEngine,
  isAlgaPayConfigured,
  sanitizeSyncErrorCode,
  type AlgaPaySyncEngine,
  type AlgaPayTenantSyncResult,
} from '@alga-psa/billing/services/algapay';

/**
 * Shared CE + EE background job handler for the outbound AlgaPay sync engine
 * (plan pl-9b55ce36, slice S5, feature F005).
 *
 * Dark posture:
 * - Returns immediately as a zero-work no-op when `ALGAPAY_ENVIRONMENT` or
 *   `ALGAPAY_INSTALLATION_ID` is unset (no DB query, no secret store access, no error noise).
 * - Fans out to tenants with a non-disconnected connection or a held initial publication.
 * - Lives entirely in CE with zero `ee/` or `@enterprise/` imports so Essentials (pg-boss)
 *   and Pro (Temporal) execute the exact same outbound sync loop.
 */

export const ALGAPAY_SYNC_JOB = 'algapay-sync';
export const ALGAPAY_SYNC_CRON = '*/1 * * * *';

export interface AlgaPaySyncJobData extends Record<string, unknown> {
  tenantId: string;
}

export interface AlgaPaySyncJobSummary {
  tenantId: string;
  skipped: boolean;
  reason?: 'not_configured' | 'no_connections';
  connectionsProcessed: number;
  connectionsFailed: number;
}

export interface AlgaPaySyncHandlerDeps {
  env?: Record<string, string | undefined>;
  createEngine?: (tenantId: string) => Promise<Pick<AlgaPaySyncEngine, 'runTenantSync'>>;
}

export async function algapaySyncHandler(
  data: AlgaPaySyncJobData,
  deps: AlgaPaySyncHandlerDeps = {},
): Promise<AlgaPaySyncJobSummary> {
  const tenantId = data?.tenantId;
  if (!tenantId) {
    throw new Error('Tenant ID is required for AlgaPay sync job.');
  }

  const env = deps.env ?? process.env;
  if (!isAlgaPayConfigured(env)) {
    return {
      tenantId,
      skipped: true,
      reason: 'not_configured',
      connectionsProcessed: 0,
      connectionsFailed: 0,
    };
  }

  const engine = deps.createEngine
    ? await deps.createEngine(tenantId)
    : await createServerAlgaPaySyncEngine({
        tenant: tenantId,
        publishInvoiceDocuments: (trx, t, invoiceId) =>
          publishGeneratedDocumentsToClientWithDb(trx, t, 'invoice', invoiceId),
      });

  const result: AlgaPayTenantSyncResult = await engine.runTenantSync(tenantId);

  if (result.skipped) {
    return {
      tenantId,
      skipped: true,
      reason: 'no_connections',
      connectionsProcessed: 0,
      connectionsFailed: 0,
    };
  }

  if (result.connectionsFailed > 0) {
    logger.warn('AlgaPay sync cycle completed with connection errors', {
      tenantId,
      connectionsProcessed: result.connectionsProcessed,
      connectionsFailed: result.connectionsFailed,
      errorCodes: result.results
        .filter((r) => r.errorCode)
        .map((r) => sanitizeSyncErrorCode(r.errorCode!)),
    });
  }

  return {
    tenantId,
    skipped: false,
    connectionsProcessed: result.connectionsProcessed,
    connectionsFailed: result.connectionsFailed,
  };
}

/** Recover accepted credit work even when its connection has since disconnected. */
export const tenantsWithAlgaPaySyncWork: TenantSelector = async (db) => {
  const [connected, held] = await Promise.all([
    db.unscoped<{ tenant: string; status: string }>(
      'algapay_connections',
      'maintenance fanout discovers tenants with a non-disconnected AlgaPay connection',
    ).where('status', '!=', 'disconnected').distinct('tenant'),
    db.unscoped<{ tenant: string; status: string }>(
      'algapay_command_outbox',
      'maintenance fanout discovers tenants with an AlgaPay publication held for credit resolution',
    ).where('status', 'held_for_credit').distinct('tenant'),
  ]);
  return [...new Set([...connected, ...held].map(({ tenant }) => tenant))].map((tenant) => ({ tenant }));
};
