'use server';

import { assertContractLineMutationById, hasMspBillingPermission } from '../lib/billing/contractAuthorization';
import {
  BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY,
  isBundledServiceRateNotAllowedError,
} from '@alga-psa/shared/billingClients/bundledServiceRateRule';

import type { Knex } from 'knex';
import { deleteBucketOverlayInTransaction, upsertBucketOverlayInTransaction } from '../lib/billing/bucketOverlayWrites';
import { createTenantKnex, tenantDb } from '@alga-psa/db';

import { withTransaction } from '@alga-psa/db';
import { withAuth } from '@alga-psa/auth';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

/**
 * Compat layer for the legacy per-(line, service) bucket overlay.
 *
 * Under the weighted-burn model a bucket is a line-owned POOL
 * (`contract_line_buckets` + `contract_line_bucket_services`). The old UI
 * surface (flag off) still speaks in single-service overlays, so these actions
 * reimplement the legacy shapes as "the single-member 1x member-scoped pool
 * for this (line, service)":
 *   - getBucketOverlay returns the pool's totals when exactly one member row
 *     carries this service (or the pool is a single-member catch-all);
 *   - upsertBucketOverlay ensures such a pool exists and updates its totals;
 *   - deleteBucketOverlay removes the member (and the pool when it is left
 *     empty — the old "remove overlay" semantics).
 *
 * Refusal path: upserting an overlay for a service that is already a member of
 * a MULTI-member pool would silently split the pool if we merely created a new
 * single-member pool, so it errors instead (only reachable flag-on→flag-off).
 */

// Bucket overlay input type - matches the structure used in wizard
export type BucketOverlayInput = {
  total_minutes?: number;
  overage_rate?: number;
  allow_rollover?: boolean;
  billing_period?: 'weekly' | 'monthly';
};

type BucketOverlayConfigRow = {
  total_minutes: number;
  overage_rate: number;
  allow_rollover: boolean | null;
  billing_period: 'weekly' | 'monthly';
};

export type BucketOverlayActionError = ActionMessageError | ActionPermissionError;

function bucketOverlayActionErrorFrom(error: unknown): BucketOverlayActionError | null {
  if (isBundledServiceRateNotAllowedError(error)) {
    return actionError(error.message, BUNDLED_SERVICE_RATE_NOT_ALLOWED_KEY, { service: error.serviceName });
  }

  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied') || error.message === 'user is not logged in') {
      return permissionError(error.message);
    }
    if (
      error.message.startsWith('Cannot edit bucket overlay') ||
      error.message.startsWith('Cannot upsert bucket overlay') ||
      error.message.startsWith('Cannot add a bucket pool to a Prepaid Block line')
    ) {
      return actionError(error.message);
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected bucket overlay values is invalid. Please refresh and try again.', 'msp/billing:errors.bucketOverlay.invalidValue');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required bucket overlay field: ${dbError.column}.`,
          'msp/billing:errors.bucketOverlay.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required bucket overlay field.', 'msp/billing:errors.bucketOverlay.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected bucket overlay records is no longer valid. Please refresh and try again.', 'msp/billing:errors.bucketOverlay.recordInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A bucket overlay for this service already exists.', 'msp/billing:errors.bucketOverlay.duplicate');
  }
  if (dbError?.code === '23514') {
    return actionError('One of the bucket overlay values is not allowed. Please review the form and try again.', 'msp/billing:errors.bucketOverlay.notAllowed');
  }

  return null;
}

async function withBucketOverlayActionErrors<T>(work: () => Promise<T>): Promise<T | BucketOverlayActionError> {
  try {
    return await work();
  } catch (error) {
    const expected = bucketOverlayActionErrorFrom(error);
    if (expected) return expected;
    throw error;
  }
}

interface ResolvedOverlayPool {
  bucketId: string;
  memberCount: number;
  pool: BucketOverlayConfigRow;
}

/**
 * Resolve the single-member pool that serves a legacy (line, service) overlay:
 * a member-scoped pool whose ONLY member is this service, or a catch-all pool
 * with exactly one member (the multiplier-override case). Returns null when the
 * service draws from no pool.
 */
async function resolveSingleMemberOverlayPool(
  trx: Knex.Transaction,
  tenant: string,
  contractLineId: string,
  serviceId: string,
): Promise<ResolvedOverlayPool | null> {
  const db = tenantDb(trx, tenant);

  const member = await db.table('contract_line_bucket_services')
    .where({ tenant, contract_line_id: contractLineId, service_id: serviceId })
    .first<{ bucket_id: string }>('bucket_id');

  if (member?.bucket_id) {
    const memberCountRow = await db.table('contract_line_bucket_services')
      .where({ tenant, bucket_id: member.bucket_id })
      .count<{ count: string }>('* as count')
      .first();
    const memberCount = Number(memberCountRow?.count ?? 0);
    const pool = await db.table('contract_line_buckets')
      .where({ tenant, bucket_id: member.bucket_id })
      .select('total_minutes', 'overage_rate', 'allow_rollover', 'billing_period')
      .first<BucketOverlayConfigRow | undefined>();
    if (!pool) {
      return null;
    }
    return { bucketId: member.bucket_id, memberCount, pool };
  }

  // Line catch-all pool with exactly one member: that member is the service.
  const catchAll = await db.table('contract_line_buckets')
    .where({ tenant, contract_line_id: contractLineId, covers_all_services: true })
    .select('bucket_id', 'total_minutes', 'overage_rate', 'allow_rollover', 'billing_period')
    .first<BucketOverlayConfigRow & { bucket_id: string } | undefined>();

  if (!catchAll) {
    return null;
  }

  const members = await db.table('contract_line_bucket_services')
    .where({ tenant, bucket_id: catchAll.bucket_id })
    .select('service_id');
  if (members.length === 1 && members[0].service_id === serviceId) {
    return {
      bucketId: catchAll.bucket_id,
      memberCount: 1,
      pool: {
        total_minutes: catchAll.total_minutes,
        overage_rate: catchAll.overage_rate,
        allow_rollover: catchAll.allow_rollover,
        billing_period: catchAll.billing_period,
      },
    };
  }

  return null;
}

/**
 * Upsert a bucket overlay configuration for a service on a contract line.
 * Reimplemented as "the single-member 1x member-scoped pool for this
 * (line, service)": creates the pool when none exists, updates its totals
 * when it does. Refuses when the service is already a member of a
 * multi-member pool (would split the pool).
 *
 * @param contractLineId - The contract line ID
 * @param serviceId - The service ID
 * @param overlay - The bucket overlay configuration
 * @param quantity - Optional quantity for the service
 * @param customRate - Optional custom rate for the service
 */
export const upsertBucketOverlay = withAuth(async (
  user,
  { tenant },
  contractLineId: string,
  serviceId: string,
  overlay: BucketOverlayInput,
  quantity?: number | null,
  customRate?: number | null
): Promise<void | BucketOverlayActionError> => {
  return withBucketOverlayActionErrors(async () => {
  const { knex } = await createTenantKnex();

  await withTransaction(knex, async (trx) => {
    await upsertBucketOverlayInTransaction(
      trx,
      tenant,
      user,
      contractLineId,
      serviceId,
      overlay,
      quantity,
      customRate
    );
  });
  });
});

/**
 * Delete a bucket overlay configuration for a service on a contract line.
 * Removes the service from its pool; a pool left with no members is deleted
 * (the old "remove overlay" semantics).
 *
 * @param contractLineId - The contract line ID
 * @param serviceId - The service ID
 */
export const deleteBucketOverlay = withAuth(async (
  user,
  { tenant },
  contractLineId: string,
  serviceId: string
): Promise<void | BucketOverlayActionError> => {
  return withBucketOverlayActionErrors(async () => {
  const { knex } = await createTenantKnex();

  await withTransaction(knex, async (trx) => {
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'delete', trx)) {
      throw new Error('Permission denied: Cannot delete bucket overlays');
    }

    await assertContractLineMutationById(trx, user, tenant, contractLineId, 'delete', 'live');
    await deleteBucketOverlayInTransaction(trx, tenant, contractLineId, serviceId);
  });
  });
});

/**
 * Get bucket overlay configuration for a service on a contract line.
 * Returns null if no bucket overlay exists.
 *
 * @param contractLineId - The contract line ID
 * @param serviceId - The service ID
 * @returns The bucket overlay configuration or null
 */
export const getBucketOverlay = withAuth(async (
  user,
  { tenant },
  contractLineId: string,
  serviceId: string
): Promise<BucketOverlayInput | null | BucketOverlayActionError> => {
  return withBucketOverlayActionErrors(async () => {
  const { knex } = await createTenantKnex();

  return await withTransaction(knex, async (trx) => {
    if (!await hasMspBillingPermission(user, tenant, 'billing', 'read', trx)) {
      throw new Error('Permission denied: Cannot read bucket overlays');
    }

    const resolved = await resolveSingleMemberOverlayPool(trx, tenant, contractLineId, serviceId);
    if (!resolved) {
      return null;
    }

    const { pool } = resolved;
    return {
      total_minutes: pool.total_minutes,
      overage_rate: pool.overage_rate,
      allow_rollover: pool.allow_rollover ?? false,
      billing_period: pool.billing_period as 'weekly' | 'monthly',
    };
  });
  });
});
