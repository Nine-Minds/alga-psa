/** Migration pipeline job names, shared by CE and EE registration. */
/** Converts, validates, stores and stages a package off the web process. */
export const MIGRATION_PREPARE_JOB = 'migration_prepare';

/** Applies a staged, preflighted job to the tenant. */
export const MIGRATION_APPLY_JOB = 'migration_apply';

/**
 * Copies a source system's records into the job's source files: `check` first,
 * then the pull the operator starts. In Enterprise it runs natively in the
 * Temporal worker and is never forwarded to a web pod (FR23).
 */
export const MIGRATION_PULL_JOB = 'migration_pull';
