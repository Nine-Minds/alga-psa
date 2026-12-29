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
  'spreadsheet_unreadable_workbook',
  'spreadsheet_no_worksheet',
  'spreadsheet_undetectable_delimiter',
  // What is wrong with a CSV file, as `SpreadsheetReadError` of the connectors names it.
  /** Nothing in it, or nothing below the header row. */
  'csv_empty',
  /** The first row holds no column names. */
  'csv_no_header',
  /** A row has more or fewer columns than the header row; the finding says which. */
  'csv_column_count',
  /** A quotation mark is not closed correctly. */
  'csv_unclosed_quote',
  /** Text in an encoding that is not supported. */
  'csv_encoding',
  /** An AMP 1.x bare-SQLite package, which has no conversion path. */
  'unsupported_format',
  /** The package is valid but carries no record any entity could import. */
  'no_importable_records',
  /** The stored package no longer hashes to what validation ran against. */
  'checksum_mismatch',
  /** Staging the validated package into Postgres failed. */
  'staging_failed',
  /** Validated workspace upload awaiting a separate installation admission. */
  'transfer_handoff',
  // Pulling from the source system. The same twelve strings are
  // `PULL_FAILURE_CODES` in `@alga-psa/migration-sources`, which is where a
  // puller raises them; they are repeated here rather than imported because
  // this module is read by the browser, and the puller package carries an HTTP
  // client the browser has no business bundling. `pullFailureCodeParity.test.ts`
  // keeps the two lists identical.
  /** The source refused the connection's credentials. */
  'source_auth_failed',
  /** The credentials were accepted but the account cannot read the data. */
  'source_permission_missing',
  /** The source did not answer. */
  'source_unreachable',
  /** The destination is an address a pull may not connect to. */
  'source_address_refused',
  /** TLS to the source could not be established. */
  'source_tls_failed',
  /** A feed or table the pull needs is not there. */
  'source_feed_missing',
  /** The saved connection was removed before the attempt read it. */
  'source_connection_removed',
  /** Nothing was stored for the idle period, so the pull was given up on. */
  'source_pull_stalled',
  /** The pull failed for a reason of its own. */
  'source_pull_failed',
  /** What the copy stored and what the job can name no longer agree. */
  'source_pull_incomplete',
  /** The deployment's outbound proxy could not be reached. */
  'pull_proxy_unavailable',
  /** The outbound proxy refused the credentials or the destination. */
  'pull_proxy_refused',
] as const;

export type MigrationFailureCode = (typeof MIGRATION_FAILURE_CODES)[number];

export function isMigrationFailureCode(value: unknown): value is MigrationFailureCode {
  return typeof value === 'string' && (MIGRATION_FAILURE_CODES as readonly string[]).includes(value);
}

/** Recognize preparation failures separately from apply failures and records imports. */
export function isSpreadsheetPreparationFailure(job: {
  source_type?: unknown;
  state?: unknown;
  failure_code?: unknown;
  records_import?: unknown;
}): boolean {
  return job.source_type === 'generic' && job.records_import == null && job.state === 'failed'
    && isMigrationFailureCode(job.failure_code);
}

/** Most validator findings persisted on a job; the operator reads a list, not a log. */
export const MAX_PERSISTED_FAILURE_DIAGNOSTICS = 200;
