/**
 * Job names of the migration pipeline.
 *
 * Kept in a module with no imports of its own: the Temporal worker registers
 * `migration_prepare` natively and forwards `migration_stage`, so both names
 * have to be reachable from the worker's graph without dragging a handler into
 * it.
 */

/** Converts, validates and stores a job's package off the web process. */
export const MIGRATION_PREPARE_JOB = 'migration_prepare';

/** Stages a validated package into Postgres (phase 1: on the server). */
export const MIGRATION_STAGE_JOB = 'migration_stage';

/** Applies a staged, preflighted job to the tenant. */
export const MIGRATION_APPLY_JOB = 'migration_apply';
