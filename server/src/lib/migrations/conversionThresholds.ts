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
 * Largest source upload the web process may still convert inside the request.
 *
 * Conversion occupies the event loop for its whole duration — the benchmark
 * measures a loop utilization of 1.000 while it runs — so the bound is a time
 * budget, not a memory one, and the budget is the liveness probe's 10 s
 * timeout. Measured rates: 0.13 MB of source per second in the benchmark's
 * 2-CPU container, and 0.48 MB/s on the 8-CPU web pod that the 2026-12-08
 * incident blocked (57 MB in about 120 s). 1 MiB is 2.2 s at the pod's rate and
 * 7.9 s at the container's, so even the slower measurement stays inside one
 * probe timeout; the 3.6x gap between the two rates is the margin.
 *
 * This is the stopgap of FR24: it exists only until the upload goes through the
 * chunked session API and conversion happens in `migration_prepare`, and it is
 * removed with the body-carrying routes.
 */
export const MAX_IN_REQUEST_CONVERSION_BYTES = 1024 * 1024;

/**
 * Memory ceiling for the conversion worker thread
 * (`resourceLimits.maxOldGenerationSizeMb`).
 *
 * The benchmark's conversion holds every mapped row in memory, costing about
 * 5 KB of heap per source row above a ~20 MB floor, so the 67,000-row incident
 * export needs roughly 350 MB. 768 MB therefore carries about twice that shape
 * — some 140,000 rows — while leaving the worker pod's 2 GiB limit room for the
 * host thread, SQLite's page cache and a second concurrent job. A conversion
 * that needs more fails its migration job with the memory reason rather than
 * taking the host process down with it. Streaming conversion is what raises
 * this row count, not a larger ceiling.
 */
export const CONVERSION_WORKER_MEMORY_LIMIT_MB = 768;
