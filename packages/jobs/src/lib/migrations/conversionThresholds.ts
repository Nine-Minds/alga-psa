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

/**
 * Largest source selection a conversion may be asked to convert, in bytes.
 *
 * Conversion holds every mapped row in memory until the package is written, so
 * the ceiling above is also a size limit, and the operator has to be told it
 * before uploading rather than after: the benchmark's ConnectWise shape costs
 * about 8.75 MB of heap per MB of source (433.9 MB of heap for 47.3 MB over six
 * files) above a ~20 MB floor, which puts the 768 MB ceiling at roughly 85 MB
 * of that source. 64 MiB is that with a margin for denser rows — a narrower CSV
 * carries more rows, and therefore more heap, per byte — and still above the
 * 57 MB export behind the 2026-12-08 incident, which is the shape this whole
 * change exists to import.
 *
 * It bounds the sources a connector or the spreadsheet converter reads, not an
 * uploaded `.amp` package: a package is not converted, and its own size is
 * bounded by the storage upload limit. Streaming conversion (C08) is what
 * raises this number; until then, advertising the 500 MiB storage limit for a
 * ConnectWise export would promise an import that fails with `memory_limit`
 * after the bytes are already uploaded.
 */
export const MAX_CONVERTIBLE_SOURCE_BYTES = 64 * 1024 * 1024;
