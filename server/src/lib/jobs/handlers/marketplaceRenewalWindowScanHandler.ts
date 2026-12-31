import logger from '@alga-psa/core/logger';
import { createTenantKnex, runWithTenant } from '@alga-psa/db';
import type { Knex } from 'knex';
import type { BaseJobData } from '../interfaces';

/**
 * Scheduled marketplace subscription renewal-window scan handler (EE-only —
 * plan pl-1c2265e9, slice S15, features F030, F031).
 *
 * One global Temporal maintenance schedule
 * (`maintenance-fanout:marketplace-renewal-window-scan`, every 15 minutes)
 * fans this handler out strictly to active tenants that have active
 * `marketplace_renewal_window_rules` or pending `renewal_window` occurrences.
 *
 * Delegates all domain work through `@enterprise/lib/integrations/marketplace`,
 * which resolves to an inert stub in Community Edition builds.
 */

export const MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB =
  'marketplace-renewal-window-scan';

export interface MarketplaceRenewalWindowScanJobData extends BaseJobData {
  tenantId: string;
  now?: string;
  externalIdentityIds?: string[];
  deliver?: boolean;
}

export interface MarketplaceRenewalWindowScanJobDeps {
  conn?: Knex;
  evaluateAndDeliver?: typeof import('@enterprise/lib/integrations/marketplace').evaluateAndDeliverRenewalWindowsForTenant;
  now?: () => Date;
}

function isEnterpriseEdition(): boolean {
  const edition = (process.env.EDITION ?? '').toLowerCase();
  const publicEdition = (process.env.NEXT_PUBLIC_EDITION ?? '').toLowerCase();
  return (
    edition === 'enterprise' ||
    edition === 'ee' ||
    publicEdition === 'enterprise'
  );
}

export async function marketplaceRenewalWindowScanHandler(
  data: MarketplaceRenewalWindowScanJobData,
  deps: MarketplaceRenewalWindowScanJobDeps = {}
): Promise<
  | import('@enterprise/lib/integrations/marketplace').EvaluateAndDeliverRenewalWindowsResult
  | null
> {
  if (!isEnterpriseEdition()) {
    logger.info(
      '[MarketplaceRenewalWindowScan] Skipping in non-enterprise edition',
      { tenantId: data?.tenantId }
    );
    return null;
  }

  const tenantId = data?.tenantId;
  if (!tenantId) {
    throw new Error(
      `Invalid payload for ${MARKETPLACE_RENEWAL_WINDOW_SCAN_JOB}: tenantId is required.`
    );
  }

  const evaluateAndDeliver =
    deps.evaluateAndDeliver ??
    (await import('@enterprise/lib/integrations/marketplace'))
      .evaluateAndDeliverRenewalWindowsForTenant;

  if (typeof evaluateAndDeliver !== 'function') {
    logger.warn(
      '[MarketplaceRenewalWindowScan] evaluateAndDeliverRenewalWindowsForTenant unavailable in this edition',
      { tenantId }
    );
    return null;
  }

  return runWithTenant(tenantId, async () => {
    const conn = deps.conn ?? (await createTenantKnex(tenantId)).knex;
    const now = data.now ? new Date(data.now) : deps.now ? deps.now() : new Date();
    const result = await evaluateAndDeliver(conn, tenantId, {
      now,
      externalIdentityIds: data.externalIdentityIds,
      deliver: data.deliver ?? true,
    });

    logger.info('[MarketplaceRenewalWindowScan] scan finished', {
      tenantId,
      evaluatedSubscriptions: result.evaluatedSubscriptions,
      createdOccurrences: result.createdOccurrences.length,
      stagedPending: result.stagedPending.length,
      invalidatedOccurrences: result.invalidatedOccurrences.length,
      dueOccurrences: result.dueOccurrences.length,
      deliveredOccurrences: result.deliveredOccurrences.length,
      skippedExpired: result.skippedExpired,
      failedDeliveries: result.failedDeliveries.length,
    });

    return result;
  });
}
