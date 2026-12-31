/**
 * Runs queued tax provider operations for one tenant: claims the ones that are
 * due and next in line for their invoice, hands each to its registered handler
 * and records the outcome. No transaction or row lock is held while a handler
 * runs. Any number of these may run at once.
 */
import type { TenantDb } from '@alga-psa/db';
import type { Knex } from 'knex';
import {
  cancelSupersededTaxCalculations,
  claimTaxProviderOperation,
  countRunningTaxProviderOperations,
  listClaimableTaxProviderOperations,
  renewTaxProviderOperationClaim,
  requeueAbandonedTaxProviderOperations,
  TAX_PROVIDER_OPERATION_STATUS,
  transitionTaxProviderOperation,
  type TaxProviderOperation,
  type TaxProviderOperationType,
} from '../../repositories/taxProviderOperationRepository';
import { classifyTaxProviderFailure, isTaxProviderError } from './errors';
import { getTaxProviderOperationHandler } from './operationHandlers';

export const TAX_PROVIDER_WORKER_DEFAULTS = {
  /** Operations of one tenant running at once. */
  concurrency: 4,
  /** A run starts nothing new for a tenant after this long. */
  claimBudgetMs: 30_000,
  /** A run stops waiting after this long; anything still going finishes on its own. */
  drainTimeoutMs: 90_000,
  /** How often a running operation is marked alive. */
  heartbeatMs: 30_000,
  /** Silence after which a running operation is taken to be abandoned. */
  staleAfterMs: 5 * 60_000,
} as const;

export type TaxProviderWorkerOptions = Partial<Record<keyof typeof TAX_PROVIDER_WORKER_DEFAULTS, number>>;

export const TAX_PROVIDER_RETRY_BASE_MS = 30_000;
export const TAX_PROVIDER_RETRY_CAP_MS = 15 * 60_000;

/**
 * 30s, 1m, 2m, 4m, 8m, then every 15m for as long as it takes: an outage never
 * turns into giving up. The provider's own `retryAfterMs` is a floor.
 */
export function taxProviderRetryDelayMs(attempts: number, retryAfterMs?: number): number {
  const backoff = Math.min(TAX_PROVIDER_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), TAX_PROVIDER_RETRY_CAP_MS);
  return Number.isFinite(retryAfterMs) ? Math.max(backoff, retryAfterMs!) : backoff;
}

const OPERATION_TYPES: readonly TaxProviderOperationType[] = ['calculate', 'commit', 'reopen', 'void', 'refund'];

/** Operations without a handler yet stay queued, untouched. */
const handledOperations = () => OPERATION_TYPES.filter((type) => getTaxProviderOperationHandler(type));

export interface TaxProviderWorkerRun {
  claimed: number;
  succeeded: number;
  retrying: number;
  needsAttention: number;
}

export async function runTaxProviderOperations(
  knex: Knex,
  tenant: string,
  options: TaxProviderWorkerOptions = {},
): Promise<TaxProviderWorkerRun> {
  const settings = { ...TAX_PROVIDER_WORKER_DEFAULTS, ...options };
  const run: TaxProviderWorkerRun = { claimed: 0, succeeded: 0, retrying: 0, needsAttention: 0 };
  const operations = handledOperations();

  const abandoned = await requeueAbandonedTaxProviderOperations(knex, tenant, settings.staleAfterMs);
  for (const operation of abandoned) {
    console.warn(`[taxProviderWorker] Reclaimed abandoned ${operation.operation} ${operation.operationId}`);
  }

  const startedAt = Date.now();
  const inFlight = new Set<Promise<void>>();
  for (;;) {
    if (Date.now() - startedAt < settings.claimBudgetMs && operations.length) {
      await cancelSupersededTaxCalculations(knex, tenant);
      // Counted in the database, so work left over from an earlier run still takes its place.
      const free = settings.concurrency - await countRunningTaxProviderOperations(knex, tenant);
      const due = free > 0
        ? await listClaimableTaxProviderOperations(knex, tenant, { operations, limit: free })
        : [];
      for (const candidate of due) {
        const claimed = await claimTaxProviderOperation(knex, tenant, candidate);
        if (!claimed) continue;
        run.claimed += 1;
        const running: Promise<void> = runClaimed(knex, tenant, claimed, settings.heartbeatMs, run)
          .finally(() => inFlight.delete(running));
        inFlight.add(running);
      }
    }
    if (!inFlight.size) break;
    const left = startedAt + settings.drainTimeoutMs - Date.now();
    if (left <= 0) break;
    // Whenever one finishes, its invoice's next operation may be ready.
    await firstWithin(inFlight, left);
  }
  return run;
}

async function firstWithin(work: Iterable<Promise<void>>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  try {
    await Promise.race([...work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Never rejects: an outcome that cannot be recorded is left to be reclaimed. */
async function runClaimed(
  knex: Knex,
  tenant: string,
  operation: TaxProviderOperation,
  heartbeatMs: number,
  run: TaxProviderWorkerRun,
): Promise<void> {
  const { operationId, attempts } = operation;
  const label = `${operation.operation} ${operationId} (invoice ${operation.invoiceId}, attempt ${attempts})`;
  const heartbeat = setInterval(() => {
    renewTaxProviderOperationClaim(knex, tenant, operationId, attempts).catch((error) => {
      console.warn(`[taxProviderWorker] Heartbeat failed for ${label}`, error);
    });
  }, heartbeatMs);

  let failure: { error: unknown } | null = null;
  try {
    const handler = getTaxProviderOperationHandler(operation.operation);
    if (!handler) throw new Error(`No handler for ${operation.operation}`);
    await handler({ knex, tenant, operation });
  } catch (error) {
    failure = { error };
  } finally {
    clearInterval(heartbeat);
  }

  try {
    const from = TAX_PROVIDER_OPERATION_STATUS.running;
    if (!failure) {
      const done = await transitionTaxProviderOperation(knex, tenant, operationId, {
        from, to: 'succeeded', attempts, lastError: null,
      });
      if (done) run.succeeded += 1;
      else console.warn(`[taxProviderWorker] ${label} was reclaimed; its success is not recorded`);
      return;
    }

    const { error } = failure;
    const lastError = error instanceof Error ? error.message : String(error);
    // An unknown outcome is settled by running the same operation again.
    const stop = classifyTaxProviderFailure(error) === 'needs_attention';
    const recorded = await transitionTaxProviderOperation(knex, tenant, operationId, stop
      ? { from, to: 'needs_attention', attempts, lastError }
      : {
        from,
        to: 'pending',
        attempts,
        lastError,
        retryDelayMs: taxProviderRetryDelayMs(attempts, isTaxProviderError(error) ? error.retryAfterMs : undefined),
      });
    console.warn(`[taxProviderWorker] ${label} failed${recorded ? '' : ' after being reclaimed'}: ${lastError}`);
    if (recorded) run[stop ? 'needsAttention' : 'retrying'] += 1;
  } catch (error) {
    console.error(`[taxProviderWorker] Could not record the outcome of ${label}`, error);
  }
}

/**
 * The tenants a run would have something to do for. With no queued rows this is
 * empty. A stopped calculation does not count as blocking here, because a newer
 * one may replace it.
 */
export async function tenantsWithDueTaxProviderOperations(
  db: TenantDb,
  options: Pick<TaxProviderWorkerOptions, 'staleAfterMs'> = {},
): Promise<Array<{ tenant: string }>> {
  const staleAfterMs = options.staleAfterMs ?? TAX_PROVIDER_WORKER_DEFAULTS.staleAfterMs;
  const reason = 'maintenance fanout narrows the tax provider worker to tenants with queued work';

  const due: Array<{ tenant: string }> = await db
    .unscoped<{ tenant: string }>('tax_provider_operations as op', reason)
    .where('op.status', TAX_PROVIDER_OPERATION_STATUS.pending)
    .whereIn('op.operation', handledOperations())
    .whereRaw('op.next_attempt_at <= now()')
    .whereNotExists(
      db.unscoped('tax_provider_operations as earlier', reason)
        .select('earlier.operation_id')
        .whereRaw('earlier.tenant = op.tenant')
        .whereRaw('earlier.invoice_id = op.invoice_id')
        .whereRaw('earlier.sequence_number < op.sequence_number')
        .whereNotIn('earlier.status', [
          TAX_PROVIDER_OPERATION_STATUS.succeeded,
          TAX_PROVIDER_OPERATION_STATUS.cancelled,
        ])
        .whereRaw("NOT (earlier.status = 'needs_attention' AND earlier.operation = 'calculate')"),
    )
    .distinct('op.tenant');

  const abandoned: Array<{ tenant: string }> = await db
    .unscoped('tax_provider_operations', reason)
    .where({ status: TAX_PROVIDER_OPERATION_STATUS.running })
    .whereRaw("updated_at < now() - ? * interval '1 millisecond'", [staleAfterMs])
    .distinct('tenant');

  return [...new Map([...due, ...abandoned].map((row) => [row.tenant, row])).values()];
}
