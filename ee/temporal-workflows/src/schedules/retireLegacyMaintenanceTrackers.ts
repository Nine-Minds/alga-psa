import { ScheduleNotFoundError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import { tenantDb } from '@alga-psa/db';
import {
  LEGACY_PER_TENANT_SCHEDULE_PREFIXES,
  LEGACY_MAINTENANCE_TRACKER_RETIREMENT_REASON,
} from '@alga-psa/types';
import type { Knex } from 'knex';

const legacyJobNames = LEGACY_PER_TENANT_SCHEDULE_PREFIXES.map((prefix) => prefix.slice(0, -1));
const tenantIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const deletionTable = 'legacy_maintenance_schedule_deletions';
const TEMPORAL_DEADLINE_MS = 10_000;

export const LEGACY_TRACKER_RETIREMENT_ENABLED = 'ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS';

export function isLegacyMaintenanceSchedule(scheduleId: string): boolean {
  const [jobName, tenant, extra] = scheduleId.split(':');
  return extra === undefined && Boolean(tenant && tenantIdPattern.test(tenant))
    && legacyJobNames.includes(jobName);
}

interface Deletion {
  namespace_id: string;
  schedule_id: string;
  observed_at: Date;
  deleted_at: Date | null;
}

async function describeNamespace(client: Client) {
  return client.connection.workflowService.describeNamespace({ namespace: client.options.namespace });
}

export async function deleteLegacyMaintenanceSchedules(
  knex: Knex,
  client: Client,
  namespaceId: string,
  warn: (scheduleId: string, error: unknown) => void,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const failures = new Set<string>();
  const schedules = client.schedule.list()[Symbol.asyncIterator]();
  for (;;) {
    signal?.throwIfAborted();
    const next = await client.withDeadline(Date.now() + TEMPORAL_DEADLINE_MS, () => schedules.next());
    if (next.done) return failures;
    const { scheduleId } = next.value;
    if (!isLegacyMaintenanceSchedule(scheduleId)) continue;
    try {
      await client.withDeadline(Date.now() + TEMPORAL_DEADLINE_MS, async () => {
        const handle = client.schedule.getHandle(scheduleId);
        const observedAt = new Date();
        // A list result can be stale. Persist a direct observation before
        // issuing Delete so an interrupted RPC can be checked against history.
        await handle.describe();
        await knex<Deletion>(deletionTable)
          .insert({ namespace_id: namespaceId, schedule_id: scheduleId, observed_at: observedAt })
          .onConflict(['namespace_id', 'schedule_id'])
          .merge({ observed_at: observedAt, deleted_at: null })
          // A later live observation supersedes an earlier receipt for the
          // same ID. Preserve receipts from concurrent deletions.
          .where(`${deletionTable}.deleted_at`, '<', observedAt);
        signal?.throwIfAborted();
        await handle.delete();
        await knex<Deletion>(deletionTable)
          .where({ namespace_id: namespaceId, schedule_id: scheduleId })
          .where('observed_at', '<=', observedAt)
          .whereNull('deleted_at')
          .update({ deleted_at: new Date() });
      });
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) continue;
      failures.add(scheduleId);
      warn(scheduleId, error);
    }
  }
}

interface Tracker {
  tenant: string;
  job_id: string;
  type: string;
  status: string;
  updated_at: Date;
  metadata: {
    workflowId?: unknown;
    serverExecution?: { status?: unknown };
  };
  updated_at_text: string | null;
  external_id: string | null;
}

function eligibleTrackers(query: Knex.QueryBuilder<Tracker, Tracker[]>) {
  return query
    .where('runner_type', 'temporal')
    .whereNull('external_run_id')
    .whereIn('type', legacyJobNames)
    .whereIn('status', ['queued', 'pending'])
    .whereRaw("metadata->'recurring' = 'true'::jsonb")
    .whereRaw("metadata->>'singletonKey' = type || ':' || tenant::text")
    .whereRaw("metadata->'retiredLegacyMaintenanceTracker' IS NULL")
    .where((externalId) => externalId
      .whereRaw("external_id = metadata->>'singletonKey'")
      .orWhere((pending) => pending.where('status', 'pending').whereNull('external_id')));
}

// Visibility is asynchronous. Require the legacy scheduler to have been gone
// longer than a late scheduler start (up to one hour in Temporal 1.24), the
// one-hour execution timeout used by the legacy runner, and its bookkeeping
// activity timeout. The grace period is measured from scheduler closure, never
// from the age of a tracker row.
const DRAIN_GRACE_SECONDS = 3 * 60 * 60;
const terminalWorkflowStatuses = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TERMINATED', 'TIMED_OUT']);

async function schedulerHasDrained(
  client: Client, scheduleId: string, deletion?: Deletion, rememberClosure?: (closeTime: Date) => Promise<void>,
): Promise<boolean> {
  try {
    // Temporal implements schedules as system workflows. Describe reads their
    // execution state directly even when the Schedule API returns not found.
    const scheduler = await client.workflow.getHandle(`temporal-sys-scheduler:${scheduleId}`).describe();
    if (!terminalWorkflowStatuses.has(scheduler.status.name) || !scheduler.closeTime) return false;
    if (deletion && scheduler.closeTime < deletion.observed_at) {
      throw new Error('Scheduler closure predates the recorded live schedule observation');
    }
    await rememberClosure?.(scheduler.closeTime);
    return Date.now() - scheduler.closeTime.getTime() >= DRAIN_GRACE_SECONDS * 1000;
  } catch (error) {
    if (!(error instanceof WorkflowNotFoundError)) throw error;

    // With normal namespace retention, a scheduler history missing from the
    // same namespace has never existed or its close is older than retention.
    // Applying the migration requires verification of namespace continuity.
    const { config, namespaceInfo } = await describeNamespace(client);
    const retention = Number(config?.workflowExecutionRetentionTtl?.seconds ?? 0);
    if (deletion) {
      // An acknowledged delete puts an upper bound on closure time. Require
      // enough time for that history to have expired under normal retention.
      if (namespaceInfo?.id !== deletion.namespace_id || !deletion.deleted_at
        || Date.now() - deletion.deleted_at.getTime() < retention * 1000) {
        throw new Error('Scheduler history is missing without an expired deletion receipt');
      }
    }
    return retention > DRAIN_GRACE_SECONDS;
  }
}

async function verifySchedule(
  client: Client, scheduleId: string, deletion?: Deletion, rememberClosure?: (closeTime: Date) => Promise<void>,
): Promise<'present' | 'undrained' | 'absent'> {
  try {
    await client.schedule.getHandle(scheduleId).describe();
    return 'present';
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
  }

  if (!await schedulerHasDrained(client, scheduleId, deletion, rememberClosure)) return 'undrained';

  // This attribute links even executions that have not run their first activity
  // and therefore have not yet written a workflow ID into the tracker.
  const query = `TemporalScheduledById = '${scheduleId}' AND ExecutionStatus = 'Running'`;
  for await (const _execution of client.workflow.list({ query })) {
    return 'undrained';
  }
  return 'absent';
}

async function trackerHasDrained(client: Client, tracker: Tracker): Promise<boolean> {
  const { serverExecution, workflowId } = tracker.metadata;
  if (serverExecution && serverExecution.status !== 'completed' && serverExecution.status !== 'failed') {
    return false;
  }
  if (workflowId === undefined) return true;
  if (typeof workflowId !== 'string' || !workflowId) return false;
  try {
    const execution = await client.workflow.getHandle(workflowId).describe();
    return terminalWorkflowStatuses.has(execution.status.name);
  } catch (error) {
    // The exact run may have aged out; the schedule checks above already
    // account for retention and executions without a recorded workflow ID.
    if (error instanceof WorkflowNotFoundError) return true;
    throw error;
  }
}

async function hasOutstandingDeletion(knex: Knex, scheduleId: string): Promise<boolean> {
  // Tracker rows carry no namespace identity. A matching record in any
  // namespace must be resolved by the journal reconciliation path.
  return Boolean(await knex<Deletion>(deletionTable).where({ schedule_id: scheduleId }).first('schedule_id'));
}

async function finalizeTracker(
  knex: Knex, tracker: Tracker, historicalScheduleId?: string,
): Promise<'retired' | 'changed' | 'undrained'> {
  return knex.transaction(async (trx) => {
    if (historicalScheduleId) {
      // A missing row can't be locked. Serialize this final check and update
      // with journal writes, without holding the lock across Temporal calls.
      await trx.raw('LOCK TABLE ?? IN SHARE MODE', [deletionTable]);
      if (await hasOutstandingDeletion(trx, historicalScheduleId)) return 'undrained';
    }
    await trx.raw("SELECT set_config('app.current_tenant', ?, true)", [tracker.tenant]);
    const jobs = tenantDb(trx, tracker.tenant).table<Tracker>('jobs');
    const retirement = {
      reason: LEGACY_MAINTENANCE_TRACKER_RETIREMENT_REASON,
      retiredAt: new Date().toISOString(),
    };
    const rows = await eligibleTrackers(jobs)
      .where({ job_id: tracker.job_id, type: tracker.type, status: tracker.status })
      .whereRaw('external_id IS NOT DISTINCT FROM ?', [tracker.external_id])
      .whereRaw('updated_at::text IS NOT DISTINCT FROM ?', [tracker.updated_at_text])
      .whereRaw('metadata = ?::jsonb', [JSON.stringify(tracker.metadata)])
      .update({
        status: 'completed',
        external_id: null,
        updated_at: trx.fn.now(),
        metadata: trx.raw('metadata || ?::jsonb', [JSON.stringify({ retiredLegacyMaintenanceTracker: retirement })]),
      })
      .returning('job_id');
    return rows.length > 0 ? 'retired' : 'changed';
  }, { isolationLevel: 'read committed' });
}

/**
 * Reconcile across tenants after global fan-out has converged and legacy
 * writers are gone. A deletion record restricts the scan to its tenant and job.
 * The historical migration searches all tenants. The SQL update compares the observed row so
 * concurrent bookkeeping invalidates an earlier Temporal check.
 */
export async function reconcileLegacyMaintenanceTrackers(
  knex: Knex,
  client: Client,
  { apply, failedDeletions = new Set<string>(), signal, warn, deletion }: {
    apply: boolean;
    deletion?: Deletion;
    failedDeletions?: ReadonlySet<string>;
    signal?: AbortSignal;
    warn: (scheduleId: string, error: unknown) => void;
  },
) {
  const counts = { eligible: 0, retired: 0, present: 0, undrained: 0, failed: 0, changed: 0 };
  let cursor: Tracker | undefined;
  const batchSize = 100;
  for (;;) {
    signal?.throwIfAborted();
    const query = tenantDb(knex, '__legacy_maintenance_trackers__')
      .unscoped<Tracker>('jobs', 'find retired legacy Temporal schedule trackers across tenants');
    if (deletion) {
      const [type, tenant] = deletion.schedule_id.split(':');
      query.where({ tenant, type });
    }
    const trackers = await eligibleTrackers(query)
      .modify((batch) => {
        if (cursor) batch.whereRaw('(tenant, job_id) > (?, ?)', [cursor.tenant, cursor.job_id]);
      })
      .select('tenant', 'job_id', 'type', 'status', 'metadata', 'external_id', knex.raw('updated_at::text AS updated_at_text'))
      .orderBy(['tenant', 'job_id'])
      .limit(batchSize);

    for (const tracker of trackers) {
      signal?.throwIfAborted();
      const scheduleId = `${tracker.type}:${tracker.tenant}`;
      if (failedDeletions.has(scheduleId)) {
        counts.failed++;
        continue;
      }
      try {
        const historicalScheduleId = deletion ? undefined : scheduleId;
        if (historicalScheduleId && await hasOutstandingDeletion(knex, historicalScheduleId)) {
          counts.undrained++;
          continue;
        }
        let result = await client.withDeadline<'eligible' | 'present' | 'undrained'>(Date.now() + TEMPORAL_DEADLINE_MS, async () => {
          const schedule = await verifySchedule(client, scheduleId, deletion);
          if (schedule !== 'absent') return schedule;
          return await trackerHasDrained(client, tracker) ? 'eligible' : 'undrained';
        });
        if (result === 'eligible') {
          if (apply) {
            signal?.throwIfAborted();
            const outcome = await finalizeTracker(knex, tracker, historicalScheduleId);
            if (outcome === 'undrained') result = outcome;
            else counts[outcome]++;
          } else if (historicalScheduleId && await hasOutstandingDeletion(knex, historicalScheduleId)) {
            result = 'undrained';
          }
        }
        counts[result]++;
      } catch (error) {
        counts.failed++;
        warn(scheduleId, error);
      }
    }

    if (trackers.length < batchSize) return counts;
    cursor = trackers[trackers.length - 1];
  }
}

/** Process only schedules observed live by this cutover in this namespace. */
export async function processLegacyMaintenanceScheduleDeletions(
  knex: Knex,
  client: Client,
  { signal, warn }: { signal: AbortSignal; warn: (scheduleId: string, error: unknown) => void },
) {
  const { namespaceInfo } = await client.withDeadline(Date.now() + TEMPORAL_DEADLINE_MS, () => describeNamespace(client));
  const namespaceId = namespaceInfo?.id;
  if (!namespaceId) throw new Error('Temporal namespace identity is unavailable');

  const failedDeletions = await deleteLegacyMaintenanceSchedules(knex, client, namespaceId, warn, signal);
  const counts = { retired: 0, deferred: 0, failed: failedDeletions.size };
  let cursor = '';
  for (;;) {
    signal.throwIfAborted();
    const pending = await knex<Deletion>(deletionTable)
      .where('namespace_id', namespaceId)
      .where('schedule_id', '>', cursor)
      .orderBy('schedule_id')
      .limit(100);
    if (!pending.length) return { counts, failedDeletions };

    for (const deletion of pending) {
      signal.throwIfAborted();
      const scheduleId = deletion.schedule_id;
      cursor = scheduleId;
      if (!isLegacyMaintenanceSchedule(scheduleId) || failedDeletions.has(scheduleId)) continue;
      try {
        const record = () => knex<Deletion>(deletionTable)
          .where({ namespace_id: namespaceId, schedule_id: scheduleId, observed_at: deletion.observed_at });
        const rememberClosure = deletion.deleted_at ? undefined : async (closeTime: Date) => {
          // Store recovered deletion evidence even if executions are still draining.
          await record().whereNull('deleted_at').update({ deleted_at: closeTime });
          deletion.deleted_at = closeTime;
        };
        // Check drainage even when there are no eligible rows yet.
        const state = await client.withDeadline(Date.now() + TEMPORAL_DEADLINE_MS, () =>
          verifySchedule(client, scheduleId, deletion, rememberClosure));
        if (state !== 'absent') {
          counts.deferred++;
          continue;
        }
        const result = await reconcileLegacyMaintenanceTrackers(knex, client, { apply: true, deletion, signal, warn });
        counts.retired += result.retired;
        counts.failed += result.failed;
        if (result.present || result.undrained || result.failed || result.changed) {
          counts.deferred++;
          continue;
        }
        await record().delete();
      } catch (error) {
        counts.failed++;
        failedDeletions.add(scheduleId);
        warn(scheduleId, error);
      }
    }
  }
}
