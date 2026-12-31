import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { BaseJobData } from '../interfaces';

/**
 * Single tenant-authorized marketplace reader ingestion job handler (EE-only,
 * dark release posture — plan pl-1c2265e9, slice S2, features F005, F006).
 *
 * No recurring schedule is registered automatically. Runs only when explicitly
 * invoked for a configured tenant connection & source. Delegates all domain
 * work through `@enterprise/lib/integrations/marketplace`, which resolves to
 * an inert `edition_unavailable` stub in Community Edition builds.
 */

export const MARKETPLACE_READER_INGEST_JOB = 'marketplace-reader-ingest';

export interface MarketplaceReaderIngestJobData extends BaseJobData {
  tenantId: string;
  connectionId: string;
  sourceId: string;
  pageSize?: number;
  maxPages?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  leaseTtlMs?: number;
  workerId?: string;
}

export interface MarketplaceReaderIngestJobDeps {
  conn?: Knex;
  registry?: import('@enterprise/lib/integrations/marketplace').MarketplaceProviderRegistry;
  resolveSecret?: import('@enterprise/lib/integrations/marketplace').MarketplaceSecretResolver;
  runReader?: typeof import('@enterprise/lib/integrations/marketplace').runMarketplaceReader;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

function isEnterpriseEdition(): boolean {
  const edition = (process.env.EDITION ?? '').toLowerCase();
  const publicEdition = (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase();
  return edition === 'enterprise' || edition === 'ee' || publicEdition === 'enterprise';
}

export async function marketplaceReaderIngestHandler(
  jobId: string,
  data: MarketplaceReaderIngestJobData,
  deps: MarketplaceReaderIngestJobDeps = {}
): Promise<import('@enterprise/lib/integrations/marketplace').MarketplaceReaderRunResult | null> {
  if (!isEnterpriseEdition()) {
    logger.info('[MarketplaceReaderIngest] Skipping in non-enterprise edition', {
      jobId,
      tenantId: data?.tenantId,
    });
    return null;
  }

  const { tenantId, connectionId, sourceId } = data ?? {};
  if (!tenantId || !connectionId || !sourceId) {
    throw new Error(
      `Invalid payload for ${MARKETPLACE_READER_INGEST_JOB}: tenantId, connectionId, and sourceId are required.`
    );
  }

  const runReader =
    deps.runReader ?? (await import('@enterprise/lib/integrations/marketplace')).runMarketplaceReader;
  if (typeof runReader !== 'function') {
    logger.warn('[MarketplaceReaderIngest] runMarketplaceReader unavailable in this edition', {
      jobId,
      tenantId,
    });
    return null;
  }

  return runWithTenant(tenantId, async () => {
    const conn = deps.conn ?? (await createTenantKnex(tenantId)).knex;
    const result = await runReader({
      conn,
      tenant: tenantId,
      connectionId,
      sourceId,
      jobId,
      pageSize: data.pageSize,
      maxPages: data.maxPages,
      maxRetries: data.maxRetries,
      retryBaseDelayMs: data.retryBaseDelayMs,
      leaseTtlMs: data.leaseTtlMs,
      workerId: data.workerId ?? `job:${jobId}`,
      registry: deps.registry,
      resolveSecret: deps.resolveSecret,
      sleep: deps.sleep,
      now: deps.now,
    });

    logger.info('[MarketplaceReaderIngest] run finished', {
      jobId,
      runId: result.runId,
      tenantId,
      connectionId,
      sourceId,
      status: result.status,
      pagesProcessed: result.pagesProcessed,
      recordsAccepted: result.recordsAccepted,
      recordsDeduplicated: result.recordsDeduplicated,
      recordsRejected: result.recordsRejected,
      failureCode: result.failureCode,
    });

    return result;
  });
}
