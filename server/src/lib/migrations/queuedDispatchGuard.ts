/**
 * Staleness guard for recovering an orphaned queued migration apply reservation.
 *
 * `executeMigrationJob` commits `state = 'queued'` with `job_id = null` before
 * awaiting `runner.scheduleJob`. While that call is in flight, concurrent Apply
 * attempts and recovery polls must treat the reservation as live rather than
 * reclaiming it. Only an uncancelled `queued` reservation without a `job_id`
 * whose `queued_at` is strictly older than this threshold may be recovered.
 */
export const ORPHANED_QUEUED_DISPATCH_STALE_MS = 60 * 1000;

export function isOrphanedQueuedJob(
  job: {
    state?: unknown;
    job_id?: unknown;
    cancel_requested_at?: unknown;
    queued_at?: unknown;
  },
  nowMs: number = Date.now(),
): boolean {
  if (String(job.state) !== 'queued') return false;
  if (job.job_id) return false;
  if (job.cancel_requested_at) return false;
  if (!job.queued_at) return false;
  const queuedAtMs = new Date(job.queued_at as string | Date).getTime();
  if (!Number.isFinite(queuedAtMs)) return false;
  return nowMs - queuedAtMs > ORPHANED_QUEUED_DISPATCH_STALE_MS;
}
