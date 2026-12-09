/**
 * Running a conversion off the host's main thread.
 *
 * The conversion itself lives in `@alga-psa/migration-connectors`; this module
 * is only the host half: find the thread entry on disk, start it with the
 * measured memory ceiling, and turn whatever happens — a result, a refusal, an
 * exhausted heap, a thread that died without a word — into one typed answer.
 * Nothing in the connector graph is imported here, so neither the Next server
 * nor the Temporal worker loads a parser or `node:sqlite` on its main thread.
 *
 * Why the entry is located by path rather than imported: a worker entry must be
 * a file both hosts can hand to `new Worker()`, and neither can produce one for
 * itself (webpack bundles the server, `tsc` emits the worker's own tree). The
 * `.mjs` entry that ships with the connectors package is that file; both images
 * carry `packages/` (the Dockerfiles copy it), so the search below finds it from
 * either working directory, and the Temporal image fails its build if it does
 * not (`scripts/verify-conversion-worker.mjs`).
 */
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { AmpDiagnostic, AmpValidationResult } from '@alga-psa/migration-sdk';
import { CONVERSION_WORKER_MEMORY_LIMIT_MB } from './conversionThresholds';
import type { MigrationFailureCode } from './migrationFailure';

/**
 * Backstop for a thread that is making no progress. Deliberately far above any
 * real conversion: the benchmark's 2-CPU container converts 0.125 MB of source
 * per second, so the largest convertible selection the job path accepts
 * (`MAX_CONVERTIBLE_SOURCE_BYTES`, 64 MiB) needs about nine minutes, and a
 * 500 MiB `.amp` package — which is validated, not converted — a few minutes
 * more. Three hours is both with room to spare; a job that hits it reports
 * `conversion_timeout` rather than occupying a thread.
 */
export const CONVERSION_TIMEOUT_MS = 3 * 60 * 60 * 1000;

const WORKER_ENTRY_RELATIVE = 'packages/migration-connectors/worker/conversionWorker.mjs';
const SOURCE_LOADER_RELATIVE = 'packages/migration-connectors/worker/registerSourceLoader.mjs';

/** Conversion work a thread can be asked to do. */
export type ConversionTask =
  | { kind: 'probe' }
  | {
      kind: 'connector';
      connector: 'connectwise-psa-csv' | 'mspmanager-odata';
      inputDir: string;
      outputPath: string;
      namespace: string;
    }
  | {
      kind: 'spreadsheet';
      inputPath: string;
      outputPath: string;
      workDir: string;
      namespace: string;
      entityType: string;
      sourceSystem: string;
      defaultCurrency?: string;
    }
  | { kind: 'validate'; packagePath: string };

/** The validation result as it crosses the thread boundary (findings bounded). */
export interface ConversionValidation {
  valid: boolean;
  diagnostics: AmpDiagnostic[];
  /** Findings before bounding, so a truncated list can say so. */
  diagnosticCount: number;
  manifest: AmpValidationResult['manifest'] | null;
  rowCounts: AmpValidationResult['rowCounts'];
}

/**
 * What the converter noticed about the source while it read it: a row it had to
 * skip, a reference it could not resolve, a column it carried as a custom
 * field. Not a refusal — the package is valid — but the operator has to see it
 * before applying, so it travels with the conversion result and is persisted.
 */
export interface ConversionNote {
  code: string;
  message: string;
  severity?: string;
  entityType?: string;
  sourceRow?: number;
  params?: Record<string, string | number>;
}

export interface ConversionSuccess {
  validation?: ConversionValidation;
  conversionDiagnostics?: ConversionNote[];
  /** Notes before bounding, so a truncated list can say how many it left out. */
  conversionDiagnosticCount?: number;
  probe?: true;
}

/** A conversion that did not produce a package, named by what went wrong. */
export class ConversionWorkerError extends Error {
  readonly code: MigrationFailureCode;
  readonly diagnostics: AmpDiagnostic[];
  /** Findings before bounding, so a persisted list can say what it left out. */
  readonly diagnosticCount: number;

  constructor(
    code: MigrationFailureCode,
    message: string,
    diagnostics: AmpDiagnostic[] = [],
    diagnosticCount = diagnostics.length,
  ) {
    super(message);
    this.code = code;
    this.diagnostics = diagnostics;
    this.diagnosticCount = diagnosticCount;
    this.name = 'ConversionWorkerError';
  }
}

/** Candidate roots for `packages/…`, covering both images and local checkouts. */
function searchRoots(): string[] {
  const cwd = process.cwd();
  return [
    cwd,
    // /app/server (the Next server) and /app/ee/temporal-workflows (the worker).
    resolve(cwd, '..'),
    resolve(cwd, '../..'),
    resolve(cwd, '../../..'),
  ];
}

function locate(relative: string, override: string | undefined): string {
  if (override) {
    const absolute = isAbsolute(override) ? override : resolve(process.cwd(), override);
    if (!existsSync(absolute)) {
      throw new ConversionWorkerError('conversion_worker_unavailable',
        `Configured conversion worker file ${absolute} does not exist`);
    }
    return absolute;
  }
  for (const root of searchRoots()) {
    for (const candidate of [join(root, relative), join(root, 'node_modules/@alga-psa/', relative.replace('packages/', ''))]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new ConversionWorkerError('conversion_worker_unavailable',
    `Could not find ${relative} from ${process.cwd()}; migration conversion has no worker thread to run in`);
}

/** Absolute path of the thread entry. Throws when this host has no copy of it. */
export function conversionWorkerEntry(): string {
  return locate(WORKER_ENTRY_RELATIVE, process.env.MIGRATION_CONVERSION_WORKER_ENTRY);
}

function sourceLoader(): string {
  return locate(SOURCE_LOADER_RELATIVE, process.env.MIGRATION_CONVERSION_WORKER_LOADER);
}

export interface RunConversionTaskOptions {
  /** `resourceLimits.maxOldGenerationSizeMb`; the measured ceiling by default. */
  memoryLimitMb?: number;
  timeoutMs?: number;
}

/**
 * Run one conversion task in a thread and resolve with its result.
 *
 * Every failure arrives as a `ConversionWorkerError` with the code the job
 * records: a thread that exhausts `memoryLimitMb` is `memory_limit`, a package
 * the validator refuses is `package_rejected`, an unreadable source is its own
 * code from the connector. The host process keeps running in all of them.
 */
export async function runConversionTask(
  task: ConversionTask,
  options: RunConversionTaskOptions = {},
): Promise<ConversionSuccess> {
  const entry = conversionWorkerEntry();
  const loader = sourceLoader();
  const memoryLimitMb = options.memoryLimitMb ?? CONVERSION_WORKER_MEMORY_LIMIT_MB;
  const timeoutMs = options.timeoutMs ?? CONVERSION_TIMEOUT_MS;

  return await new Promise<ConversionSuccess>((resolvePromise, rejectPromise) => {
    const worker = new Worker(entry, {
      workerData: { task },
      // The thread resolves the connector sources itself: module customization
      // hooks are not inherited across the boundary.
      execArgv: ['--import', pathToFileURL(loader).href],
      resourceLimits: { maxOldGenerationSizeMb: memoryLimitMb },
      stdout: false,
      stderr: false,
    });
    let settled = false;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      outcome();
    };
    const timer = setTimeout(() => {
      finish(() => rejectPromise(new ConversionWorkerError('conversion_timeout',
        `Conversion did not finish within ${Math.round(timeoutMs / 60000)} minutes`)));
    }, timeoutMs);
    timer.unref?.();

    worker.on('message', (message: { ok?: boolean; result?: ConversionSuccess; failure?: { code?: string; message?: string; diagnostics?: AmpDiagnostic[]; diagnosticCount?: number } }) => {
      finish(() => {
        if (message?.ok && message.result) return resolvePromise(message.result);
        const failure = message?.failure ?? {};
        const diagnostics = failure.diagnostics ?? [];
        rejectPromise(new ConversionWorkerError(
          failureCode(failure.code),
          failure.message ?? 'Conversion failed without a reason',
          diagnostics,
          failure.diagnosticCount ?? diagnostics.length,
        ));
      });
    });
    worker.on('error', (error: NodeJS.ErrnoException) => {
      finish(() => rejectPromise(
        error?.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new ConversionWorkerError('memory_limit',
              `Conversion needed more than the ${memoryLimitMb} MB this job may use`)
          : new ConversionWorkerError('conversion_failed', error?.message ?? 'Conversion thread failed'),
      ));
    });
    worker.on('exit', (code) => {
      finish(() => rejectPromise(new ConversionWorkerError('conversion_failed',
        `Conversion thread exited with code ${code} before reporting a result`)));
    });
  });
}

/** Codes the thread may report, mapped onto the job's failure vocabulary. */
function failureCode(code: string | undefined): MigrationFailureCode {
  switch (code) {
    case 'package_rejected':
      return 'package_rejected';
    case 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS':
      return 'spreadsheet_unrecognized';
    case 'ENOENT':
      return 'source_unreadable';
    default:
      return 'conversion_failed';
  }
}
