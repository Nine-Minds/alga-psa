import { ScheduleNotFoundError, WorkflowNotFoundError, type Client } from '@temporalio/client';
import { tenantDb } from '@alga-psa/db';
import {
  LEGACY_PER_TENANT_SCHEDULE_PREFIXES,
  LEGACY_MAINTENANCE_TRACKER_RETIREMENT_REASON,
} from '@alga-psa/types';
import type { Knex } from 'knex';

const legacyJobNames = LEGACY_PER_TENANT_SCHEDULE_PREFIXES.map((prefix) => prefix.slice(0, -1));
const tenantIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const LEGACY_TRACKER_RETIREMENT_ENABLED = 'ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS';

export function isLegacyMaintenanceSchedule(scheduleId: string): boolean {
  const [jobName, tenant, extra] = scheduleId.split(':');
  return extra === undefined && Boolean(tenant && tenantIdPattern.test(tenant))
    && legacyJobNames.includes(jobName);
}

export async function deleteLegacyMaintenanceSchedules(
  client: Client,
  warn: (scheduleId: string, error: unknown) => void,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const failures = new Set<string>();
  for await (const { scheduleId } of client.schedule.list()) {
    signal?.throwIfAborted();
    if (!isLegacyMaintenanceSchedule(scheduleId)) continue;
    try {
      await client.withDeadline(Date.now() + 10_000, () => client.schedule.getHandle(scheduleId).delete());
    } catch (error) {
      if (error instanceof ScheduleNotFoundError) continue;
      failures.add(scheduleId);
      warn(scheduleId, error);
    }
  }
  return failures;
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

async function schedulerHasDrained(client: Client, scheduleId: string): Promise<boolean> {
  try {
    // Temporal implements schedules as system workflows. Describe reads their
    // execution state directly even when the Schedule API returns not found.
    const scheduler = await client.workflow.getHandle(`temporal-sys-scheduler:${scheduleId}`).describe();
    return terminalWorkflowStatuses.has(scheduler.status.name)
      && !!scheduler.closeTime
      && Date.now() - scheduler.closeTime.getTime() >= DRAIN_GRACE_SECONDS * 1000;
  } catch (error) {
    if (!(error instanceof WorkflowNotFoundError)) throw error;

    // With normal namespace retention, a scheduler history missing from the
    // same namespace has never existed or its close is older than retention.
    // Applying the migration requires verification of namespace continuity.
    const { config } = await client.connection.workflowService.describeNamespace({ namespace: client.options.namespace });
    return Number(config?.workflowExecutionRetentionTtl?.seconds ?? 0) > DRAIN_GRACE_SECONDS;
  }
}

async function verifySchedule(client: Client, scheduleId: string): Promise<'present' | 'undrained' | 'absent'> {
  try {
    await client.schedule.getHandle(scheduleId).describe();
    return 'present';
  } catch (error) {
    if (!(error instanceof ScheduleNotFoundError)) throw error;
  }

  if (!await schedulerHasDrained(client, scheduleId)) return 'undrained';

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

async function finalizeTracker(knex: Knex, tracker: Tracker): Promise<boolean> {
  return knex.transaction(async (trx) => {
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
    return rows.length > 0;
  });
}

/**
 * Reconcile across tenants after global fan-out has converged and legacy
 * writers are gone. This path also finds trackers whose schedules were
 * deleted by a prior startup. The SQL update compares the observed row so
 * concurrent bookkeeping invalidates an earlier Temporal check.
 */
export async function reconcileLegacyMaintenanceTrackers(
  knex: Knex,
  client: Client,
  { apply, failedDeletions = new Set<string>(), signal, warn }: {
    apply: boolean;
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
        const result = await client.withDeadline(Date.now() + 10_000, async () => {
          const schedule = await verifySchedule(client, scheduleId);
          if (schedule !== 'absent') return schedule;
          return await trackerHasDrained(client, tracker) ? 'eligible' : 'undrained';
        });
        counts[result]++;
        if (result === 'eligible' && apply) {
          signal?.throwIfAborted();
          const changed = await finalizeTracker(knex, tracker);
          if (changed) counts.retired++;
          else counts.changed++;
        }
      } catch (error) {
        counts.failed++;
        warn(scheduleId, error);
      }
    }

    if (trackers.length < batchSize) return counts;
    cursor = trackers[trackers.length - 1];
  }
}
