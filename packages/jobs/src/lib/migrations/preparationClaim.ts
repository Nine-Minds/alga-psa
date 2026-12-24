/**
 * How a `migration_prepare` attempt proves it is alive, and when it is given up.
 *
 * `converting` has to stay claimable — a job whose host died mid-conversion is
 * restartable from its stored sources — but a live attempt must not be
 * converted a second time beside itself, so an attempt stamps `updated_at`
 * while it runs and only an unstamped claim may be taken over. These are the
 * windows of that bargain, kept apart from the handler so the maintenance sweep
 * can read them without loading the conversion graph.
 */

/** How often a live attempt stamps the claim it holds. */
export const PREPARE_HEARTBEAT_MS = 60 * 1000;

/** Unstamped for this long: the attempt is gone, and another may take it over. */
export const PREPARE_CLAIM_STALE_MS = 5 * 60 * 1000;

/**
 * Unstamped for this long: nothing is coming back for the job at all, so it is
 * failed rather than left converting forever. Three times the takeover window —
 * a live attempt stamps fifteen times inside it — so this never overtakes an
 * attempt that is merely slow.
 */
export const PREPARE_ABANDONED_MS = 3 * PREPARE_CLAIM_STALE_MS;
