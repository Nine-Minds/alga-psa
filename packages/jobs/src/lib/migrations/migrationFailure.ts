/**
 * Why preparing a migration job failed, in machine-readable form.
 *
 * A failed `migration_prepare` is not an opaque error string: the job row keeps
 * one of these codes in `failure_code`, the browser turns it into translated
 * copy (`importExport.migration.failures.*`), and the validator findings behind
 * a refusal live in `failure_diagnostics` so a rejected job stays explainable
 * long after the operator closed the dialog.
 */

export const MIGRATION_FAILURE_CODES = [
  /** The thread needed more heap than the job's ceiling allows. */
  'memory_limit',
  /** The thread was still converting after the backstop timeout. */
  'conversion_timeout',
  /** The connector or spreadsheet converter raised something else. */
  'conversion_failed',
  /** This host has no conversion worker file to run; nothing was attempted. */
  'conversion_worker_unavailable',
  /** The preparation job could not be scheduled, so nothing will convert it. */
  'scheduling_failed',
  /** The host converting this job stopped reporting and nothing came back for it. */
  'preparation_abandoned',
  /** The produced package does not conform; findings are persisted. */
  'package_rejected',
  /** The produced package is larger than storage accepts. */
  'package_too_large',
  /** A source file could not be read. */
  'source_unreadable',
  /** A source file is no longer in storage. */
  'source_missing',
  /** No column of the uploaded spreadsheet matched a known header. */
  'spreadsheet_unrecognized',
  /** An AMP 1.x bare-SQLite package, which has no conversion path. */
  'unsupported_format',
  /** The package is valid but carries no record any entity could import. */
  'no_importable_records',
  /** The stored package no longer hashes to what validation ran against. */
  'checksum_mismatch',
  /** Staging the validated package into Postgres failed. */
  'staging_failed',
] as const;

export type MigrationFailureCode = (typeof MIGRATION_FAILURE_CODES)[number];

export function isMigrationFailureCode(value: unknown): value is MigrationFailureCode {
  return typeof value === 'string' && (MIGRATION_FAILURE_CODES as readonly string[]).includes(value);
}

/** Most validator findings persisted on a job; the operator reads a list, not a log. */
export const MAX_PERSISTED_FAILURE_DIAGNOSTICS = 200;
