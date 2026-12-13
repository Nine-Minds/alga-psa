/**
 * Measured thresholds for migration conversion.
 *
 * These are not guesses. They come from
 * `packages/migration-connectors/scripts/benchmarkConversion.ts`, run in the
 * Temporal worker image's Node (22.23) under the production worker's limits
 * (2 CPU, 2 GiB). The runs, the command and the arithmetic behind each number
 * are recorded in
 * `ee/docs/plans/2026-12-08-migration-import-background-conversion/SCRATCHPAD.md`.
 *
 * Re-measure before changing any of them.
 */

/**
 * Memory ceiling for the conversion worker thread
 * (`resourceLimits.maxOldGenerationSizeMb`).
 *
 * The legacy collecting converter exhausted this ceiling on the 198,833,519-byte
 * source used in the C08 verification. Streaming the same source peaked at
 * 42,136,648 bytes of sampled heap and 297,033,728 bytes RSS under 2 CPU / 2 GiB.
 * Keep the ceiling as containment for malformed input and the whole-file
 * XLSX/OData JSON paths. CSV uses bounded batches and disk-backed indexes;
 * its supported row count is no longer derived from legacy heap per row.
 * Conversion concurrency defaults to one per worker process.
 */
export const CONVERSION_WORKER_MEMORY_LIMIT_MB = 768;
