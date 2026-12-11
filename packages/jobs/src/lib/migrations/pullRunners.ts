/**
 * Which processes can run a pull right now, and the public address each one's
 * traffic leaves from (FR34).
 *
 * The addresses the operator has to allow at their source are the *runner's*,
 * not the web server's: in Enterprise those are different machines, and a
 * dialog that showed the web pod's address would have the customer allow the
 * wrong thing. So each runner records its own address here and the dialog reads
 * what is alive.
 *
 * Not tenant data — one deployment's egress is the same for every tenant — so
 * the table has no tenant column and is never joined to a distributed one.
 */
import type { Knex } from 'knex';

export const MIGRATION_PULL_RUNNERS_TABLE = 'migration_pull_runners';

/** A runner that has not heartbeated for this long is no longer counted. */
export const PULL_RUNNER_STALE_MS = 10 * 60 * 1000;

export interface PullRunnerRegistration {
  runnerId: string;
  /** `temporal-worker` in Enterprise, `server` in Community. */
  runnerKind: 'temporal-worker' | 'server';
  /** What the echo endpoint said, or null while it has not answered. */
  address: string | null;
}

/**
 * Record (or refresh) this process's address. Idempotent on the runner id, so a
 * restart under the same name replaces the old row rather than adding one.
 */
export async function recordPullRunner(knex: Knex, registration: PullRunnerRegistration): Promise<void> {
  await knex(MIGRATION_PULL_RUNNERS_TABLE)
    .insert({
      runner_id: registration.runnerId,
      runner_kind: registration.runnerKind,
      address: registration.address,
      updated_at: knex.fn.now(),
    })
    .onConflict('runner_id')
    .merge(['runner_kind', 'address', 'updated_at']);
}

/** Drop this process's row, so a stopped runner stops being advertised. */
export async function removePullRunner(knex: Knex, runnerId: string): Promise<void> {
  await knex(MIGRATION_PULL_RUNNERS_TABLE).where({ runner_id: runnerId }).delete();
}

/**
 * The addresses of the runners alive now, de-duplicated and sorted (FR34a).
 * Current, not promised: a redeployment can move a pull to another address,
 * which is why the dialog says so and a refused pull names the one it used.
 */
export async function livePullRunnerAddresses(knex: Knex): Promise<string[]> {
  const rows = await knex(MIGRATION_PULL_RUNNERS_TABLE)
    .where('updated_at', '>', new Date(Date.now() - PULL_RUNNER_STALE_MS))
    .whereNotNull('address')
    .select('address');
  return [...new Set(rows.map((row: { address: string }) => String(row.address)))].sort();
}
