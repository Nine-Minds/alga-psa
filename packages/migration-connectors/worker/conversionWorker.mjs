/**
 * Worker-thread entry for migration conversion and validation.
 *
 * Conversion holds the event loop of whatever thread runs it for its whole
 * duration — the benchmark in this package measures a loop utilization of 1.000
 * while it runs — and its memory grows with the input. Both belong off the
 * host's main thread: this file is what the host starts, with
 * `resourceLimits.maxOldGenerationSizeMb` as the memory ceiling, so a too-large
 * input kills the thread instead of the process. That ceiling is checked here
 * before any conversion begins — see `run()`.
 *
 * Plain `.mjs`, not TypeScript, and deliberately so: the host may be a compiled
 * Temporal worker or a webpack-bundled Next server, and neither can hand a
 * thread a module entry of its own. This file is resolved on disk, imports the
 * connector sources through the loader registered in `execArgv`, and reports
 * back with a message rather than by throwing across the thread boundary.
 *
 * Protocol — `workerData.task`:
 *   { kind: 'probe' }                              load the connectors and say so
 *   { kind: 'connector', connector, inputDir, outputPath, namespace }
 *   { kind: 'spreadsheet', inputPath, outputPath, workDir, namespace, entityType,
 *     sourceSystem, defaultCurrency, mapping }   mapping: what the user confirmed; else the headers decide
 *   { kind: 'seal', staged, attachments, outputPath }  an Alga export whose rows are written
 *   { kind: 'validate', packagePath }              an already-built .amp package
 *
 * One message is posted, always: `{ ok: true, result }` or
 * `{ ok: false, failure: { code, message, diagnostics } }`.
 */
import { basename } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { parentPort, workerData } from 'node:worker_threads';

/** Most validator findings carried back to the host (and persisted on the job). */
const MAX_DIAGNOSTICS = 200;

const parseDiagnosticCodes = {
  ROW_WIDTH: 'csv_column_count',
  MALFORMED_QUOTES: 'csv_unclosed_quote',
  NO_HEADER: 'csv_no_header',
  UNREADABLE_WORKBOOK: 'spreadsheet_unreadable_workbook',
  NO_WORKSHEET: 'spreadsheet_no_worksheet',
  UNDETECTABLE_DELIMITER: 'spreadsheet_undetectable_delimiter',
};

const bounded = (diagnostics) => (Array.isArray(diagnostics) ? diagnostics.slice(0, MAX_DIAGNOSTICS) : []);

/**
 * The converter's own notes, bounded, with the count behind the bound: the job
 * persists this list and the detail view says how many were left out.
 */
function notes(diagnostics, diagnosticCount) {
  return {
    conversionDiagnostics: bounded(diagnostics),
    conversionDiagnosticCount: diagnosticCount ?? (Array.isArray(diagnostics) ? diagnostics.length : 0),
  };
}

/** The validation result, trimmed to what staging and the operator need. */
function reportValidation(validation) {
  return {
    valid: validation.valid,
    diagnostics: bounded(validation.diagnostics),
    diagnosticCount: validation.diagnosticCount ?? validation.diagnostics?.length ?? 0,
    manifest: validation.manifest ?? null,
    rowCounts: validation.rowCounts ?? {},
  };
}

async function runConnector(task) {
  const connectors = await import('@alga-psa/migration-connectors');
  const connector = task.connector === 'connectwise-psa-csv'
    ? connectors.connectwisePsaCsvConnector
    : task.connector === 'mspmanager-odata'
      ? connectors.mspManagerODataConnector
      : task.connector === 'snipeit'
        ? connectors.snipeItConnector
        : task.connector === 'halopsa-rest'
          ? connectors.haloPsaConnector
          : null;
  if (!connector) throw new Error(`No connector named ${String(task.connector)}`);
  const produced = await connector.produce({
    inputDir: task.inputDir,
    excludeRecordTypes: task.excludeRecordTypes,
    outputPath: task.outputPath,
    namespace: task.namespace,
    ...(task.defaultCurrency ? { defaultCurrency: task.defaultCurrency } : {}),
  });
  return notes(produced.diagnostics, produced.diagnosticCount);
}

async function runSpreadsheet(task) {
  const { convertSpreadsheets, inferSpreadsheetMapping } = await import('@alga-psa/migration-connectors/csv');
  const mapping = task.mapping ?? await inferSpreadsheetMapping(task.inputPath, task.entityType);
  if (Object.keys(mapping).length === 0) {
    const error = new Error('No recognized headers in the uploaded spreadsheet');
    error.code = 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS';
    throw error;
  }
  const { AMP_ENTITY_TABLES, conversionDiagnosticCopy } = await import('@alga-psa/migration-spec');
  const reasons = new Map();
  const keepSkipReason = (note) => {
    if (note.severity !== 'warning' || reasons.size === 5) return;
    const copy = conversionDiagnosticCopy(note.code, note.params);
    const prefix = note.sourceRow === undefined ? '' : `${note.params?.feed} row ${note.sourceRow}: `;
    const message = prefix && note.message.startsWith(prefix) ? note.message.slice(prefix.length) : note.message;
    const { feed: _feed, ...context } = note.params ?? {};
    const key = copy
      ? JSON.stringify([copy.key, Object.entries(copy.params).map(([field, value]) => [field, String(value)])])
      : JSON.stringify([note.code, message]);
    if (!reasons.has(key)) {
      reasons.set(key, { code: note.code, severity: 'warning', message, params: copy?.params ?? context });
    }
  };
  const conversion = await convertSpreadsheets({
    outputPath: task.outputPath,
    namespace: task.namespace,
    sourceSystem: task.sourceSystem,
    ...(task.defaultCurrency ? { defaultCurrency: task.defaultCurrency } : {}),
    files: [{ entityType: task.entityType, path: task.inputPath, mapping }],
  }, task.workDir, keepSkipReason);
  // The public notes on a successful conversion retain their original sample
  // and count. An empty package instead needs the distinct reasons from the
  // whole input, including findings after the package diagnostic sample.
  if (conversion.valid && !AMP_ENTITY_TABLES.some(entity => (conversion.rowCounts[entity] ?? 0) > 0)) {
    return notes([...reasons.values()]);
  }
  return { ...notes(conversion.diagnostics, conversion.diagnosticCount), sourceSignature: conversion.sourceSignature };
}

async function run() {
  const task = workerData?.task ?? {};
  // The ceiling belongs to V8, not to us, and a process-global
  // `--max-old-space-size` on the host overrides the `resourceLimits` this
  // thread was started with. The host suspends that flag while this isolate is
  // created; here is where that is checked, because a conversion with no
  // ceiling grows until the container is OOM-killed and takes every other job
  // on the host with it. `heapCeilingMb` is what the host allows (see
  // `heapCeilingAllowanceMb`); above it the work is refused, not attempted.
  const heapCeilingMb = workerData?.heapCeilingMb;
  const heapLimitMb = getHeapStatistics().heap_size_limit / (1024 * 1024);
  if (typeof heapCeilingMb === 'number' && heapLimitMb > heapCeilingMb) {
    parentPort?.postMessage({
      ok: false,
      failure: {
        code: 'memory_limit',
        message: `Conversion refused: this thread may grow to ${Math.round(heapLimitMb)} MB,`
          + ` past the ${heapCeilingMb} MB its memory ceiling allows. A --max-old-space-size`
          + ' flag on the host is overriding the ceiling; remove it from the process running'
          + ' migration jobs.',
        diagnostics: [],
        diagnosticCount: 0,
      },
    });
    return;
  }
  let peakHeapBytes = 0;
  const sampleMemory = () => { peakHeapBytes = Math.max(peakHeapBytes, process.memoryUsage().heapUsed); };
  const memoryTimer = setInterval(sampleMemory, 10);
  memoryTimer.unref();
  try {
    if (task.kind === 'probe') {
      // Loading the package is the whole point of the probe: it proves this
      // host can reach the connector sources from a thread.
      await import('@alga-psa/migration-connectors');
      parentPort?.postMessage({ ok: true, result: { probe: true } });
      return;
    }

    let conversionDiagnostics = [];
    let conversionDiagnosticCount = 0;
    let sourceSignature;
    let packagePath = task.packagePath;
    if (task.kind === 'connector') {
      ({ conversionDiagnostics, conversionDiagnosticCount } = await runConnector(task));
      packagePath = task.outputPath;
    } else if (task.kind === 'spreadsheet') {
      ({ conversionDiagnostics, conversionDiagnosticCount, sourceSignature } = await runSpreadsheet(task));
      packagePath = task.outputPath;
    } else if (task.kind === 'seal') {
      // Hashing, compressing attachments and packing hold the loop as long as a
      // conversion does, so an export's package is finished here as well.
      const { AmpPackageBuilder } = await import('@alga-psa/migration-sdk');
      AmpPackageBuilder.attach(task.outputPath, task.staged).finalize(task.attachments);
      packagePath = task.outputPath;
    } else if (task.kind !== 'validate') {
      throw new Error(`Unknown conversion task ${String(task.kind)}`);
    }

    // Validation runs here too, not back on the host thread: at 88 µs per row
    // it is enough on its own to miss a liveness probe. A connector validates
    // its own output before returning, so for a converted package this is a
    // second pass whose result — unlike the connector's — travels with the job
    // and is what staging trusts.
    const { validateAmpPackage } = await import('@alga-psa/migration-sdk');
    const validation = validateAmpPackage(packagePath);
    sampleMemory();
    parentPort?.postMessage({
      ok: true,
      result: { processMemory: { peakSampledHeapBytes: peakHeapBytes, heapLimitMb }, validation: reportValidation(validation), conversionDiagnostics, conversionDiagnosticCount, sourceSignature },
    });
  } catch (error) {
    parentPort?.postMessage({
      ok: false,
      failure: {
        // An AMP validation failure raised by a connector carries the
        // validator's findings; everything else is named by its own code.
        code: error?.name === 'AmpConnectorValidationError'
          ? 'package_rejected'
          : typeof error?.code === 'string' ? error.code
            : error?.message === 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS' ? error.message : 'conversion_failed',
        message: error instanceof Error ? error.message : String(error),
        diagnostics: error?.name === 'SpreadsheetParseError'
          ? [{ severity: 'error', code: parseDiagnosticCodes[error.code] ?? error.code, message: error.message, ...error.params,
              ...(task.inputPath ? { file: basename(task.inputPath) } : {}), found: error.params.actual }]
          : bounded(error?.diagnostics),
        // The count behind the bound: a refusal is persisted as findings, and
        // a truncated list has to be able to say how many it left out.
        diagnosticCount: error?.name === 'SpreadsheetParseError' ? 1 : error?.diagnosticCount ?? (Array.isArray(error?.diagnostics) ? error.diagnostics.length : 0),
      },
    });
  } finally { clearInterval(memoryTimer); }
}

void run();
