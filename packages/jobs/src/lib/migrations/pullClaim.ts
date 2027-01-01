/**
 * How a `migration_pull` attempt proves it is alive, and when the job is given
 * up on.
 *
 * The pull's sibling of `preparationClaim.ts`, and here for the same reason:
 * the maintenance sweep runs in the web server and must read these windows
 * without loading the handler, which reaches object storage and the puller
 * registry.
 *
 * There is deliberately no takeover window — `migration_pull` does not reclaim
 * a live `pulling` row, because a legitimate retry starts seconds after the
 * attempt it replaces and a window wide enough to exclude it would make that
 * retry a silent no-op. What is needed instead is the other end: a runner that
 * died between the claim and the answer leaves the row `pulling`, which the job
 * page polls forever, so an unstamped row is failed with its cause and the
 * operator's **Try again** resumes it from the checkpoint.
 */

/** How often a live pull attempt stamps the claim it holds. */
export const PULL_HEARTBEAT_MS = 30 * 1000;

/**
 * Unstamped for this long and nothing is coming back for the pull at all: it is
 * failed rather than left copying forever. Thirty heartbeats — a live attempt
 * stamps that many inside the window — so a slow or deferred attempt is never
 * overtaken, and the same length as the idle period, which a connected attempt
 * always reaches first and reports more precisely.
 */
export const PULL_ABANDONED_MS = 30 * PULL_HEARTBEAT_MS;
