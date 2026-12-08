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
 * The benchmark's conversion holds every mapped row in memory, costing about
 * 5.4 KB of heap per source row above a ~20 MB floor: the incident export's
 * 76,700 rows measured 434 MB. 768 MB therefore carries about twice that shape
 * — some 140,000 rows — while leaving the worker pod's 2 GiB limit room for the
 * host thread, SQLite's page cache and a second concurrent job. A conversion
 * that needs more fails its migration job with the memory reason rather than
 * taking the host process down with it. Streaming conversion is what raises
 * this row count, not a larger ceiling.
 */
export const CONVERSION_WORKER_MEMORY_LIMIT_MB = 768;
