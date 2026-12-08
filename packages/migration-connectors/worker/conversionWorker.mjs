/**
 * Worker-thread entry for migration conversion and validation.
 *
 * Conversion holds the event loop of whatever thread runs it for its whole
 * duration — the benchmark in this package measures a loop utilization of 1.000
 * while it runs — and its memory grows with the input. Both belong off the
 * host's main thread: this file is what the host starts, with
 * `resourceLimits.maxOldGenerationSizeMb` as the memory ceiling, so a too-large
 * input kills the thread instead of the process.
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
 *     sourceSystem, defaultCurrency }
 *   { kind: 'validate', packagePath }              an already-built .amp package
 *
 * One message is posted, always: `{ ok: true, result }` or
 * `{ ok: false, failure: { code, message, diagnostics } }`.
 */
import { parentPort, workerData } from 'node:worker_threads';

/** Most validator findings carried back to the host (and persisted on the job). */
const MAX_DIAGNOSTICS = 200;

const bounded = (diagnostics) => (Array.isArray(diagnostics) ? diagnostics.slice(0, MAX_DIAGNOSTICS) : []);

/**
 * The converter's own notes, bounded, with the count behind the bound: the job
 * persists this list and the detail view says how many were left out.
 */
function notes(diagnostics) {
  return {
    conversionDiagnostics: bounded(diagnostics),
    conversionDiagnosticCount: Array.isArray(diagnostics) ? diagnostics.length : 0,
  };
}

/** The validation result, trimmed to what staging and the operator need. */
function reportValidation(validation) {
  return {
    valid: validation.valid,
    diagnostics: bounded(validation.diagnostics),
    diagnosticCount: validation.diagnostics?.length ?? 0,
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
      : null;
  if (!connector) throw new Error(`No connector named ${String(task.connector)}`);
  const produced = await connector.produce({
    inputDir: task.inputDir,
    outputPath: task.outputPath,
    namespace: task.namespace,
  });
  return notes(produced.diagnostics);
}

async function runSpreadsheet(task) {
  const { convertSpreadsheets, inferSpreadsheetMapping } = await import('@alga-psa/migration-connectors/csv');
  const mapping = await inferSpreadsheetMapping(task.inputPath, task.entityType);
  if (Object.keys(mapping).length === 0) {
    const error = new Error('No recognized headers in the uploaded spreadsheet');
    error.code = 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS';
    throw error;
  }
  const conversion = await convertSpreadsheets({
    outputPath: task.outputPath,
    namespace: task.namespace,
    sourceSystem: task.sourceSystem,
    ...(task.defaultCurrency ? { defaultCurrency: task.defaultCurrency } : {}),
    files: [{ entityType: task.entityType, path: task.inputPath, mapping }],
  }, task.workDir);
  return notes(conversion.diagnostics);
}

async function run() {
  const task = workerData?.task ?? {};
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
    let packagePath = task.packagePath;
    if (task.kind === 'connector') {
      ({ conversionDiagnostics, conversionDiagnosticCount } = await runConnector(task));
      packagePath = task.outputPath;
    } else if (task.kind === 'spreadsheet') {
      ({ conversionDiagnostics, conversionDiagnosticCount } = await runSpreadsheet(task));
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
    parentPort?.postMessage({
      ok: true,
      result: { validation: reportValidation(validation), conversionDiagnostics, conversionDiagnosticCount },
    });
  } catch (error) {
    parentPort?.postMessage({
      ok: false,
      failure: {
        // An AMP validation failure raised by a connector carries the
        // validator's findings; everything else is named by its own code.
        code: error?.name === 'AmpConnectorValidationError'
          ? 'package_rejected'
          : typeof error?.code === 'string' ? error.code : 'conversion_failed',
        message: error instanceof Error ? error.message : String(error),
        diagnostics: bounded(error?.diagnostics),
        // The count behind the bound: a refusal is persisted as findings, and
        // a truncated list has to be able to say how many it left out.
        diagnosticCount: Array.isArray(error?.diagnostics) ? error.diagnostics.length : 0,
      },
    });
  }
}

void run();
