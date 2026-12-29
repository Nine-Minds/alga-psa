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
import { setFlagsFromString } from 'node:v8';
import type { Worker } from 'node:worker_threads';
import type { AmpAttachmentInput, AmpDiagnostic, AmpStagedPackage, AmpValidationResult } from '@alga-psa/migration-sdk';
import { CONVERSION_WORKER_MEMORY_LIMIT_MB } from './conversionThresholds';
import type { MigrationFailureCode } from './migrationFailure';

/**
 * `Worker` comes from the runtime, not from an import, and that is load-bearing.
 *
 * A bundler that can see `new Worker(entry)` with `entry` computed at runtime
 * has to assume any module in its graph could be that entry. Turbopack — what
 * `next dev` compiles with — answers by requiring every file in the repo to be
 * an evaluatable worker entry, and gives up on the first `CHANGELOG.md`,
 * `.woff2` or `.module.css` it reaches ("Unknown module type"). Because this
 * module is reachable from `server/src/instrumentation.ts` through the job
 * handler registry, that failure landed on the instrumentation compile and the
 * dev server answered 500 on every route, `/api/health` included.
 *
 * The thread entry is a file located on disk at runtime (see the module
 * comment), so the spawn has no business inside a bundle either:
 * `process.getBuiltinModule` hands over `node:worker_threads` with no import
 * for a bundler to follow. Node has it from 22.3; this repo requires >= 22.
 */
const workerThreads = process.getBuiltinModule('node:worker_threads') as
  | typeof import('node:worker_threads')
  | undefined;

/**
 * Backstop for a thread that is making no progress. Deliberately far above any
 * real conversion: the benchmark's 2-CPU container converts 0.125 MB of source
 * per second, so the largest convertible selection the job path accepts
 * (the former 64 MiB source bound) needs about nine minutes, and a
 * 500 MiB `.amp` package — which is validated, not converted — a few minutes
 * more. Three hours is both with room to spare; a job that hits it reports
 * `conversion_timeout` rather than occupying a thread.
 */
export const CONVERSION_TIMEOUT_MS = 3 * 60 * 60 * 1000;

const WORKER_ENTRY_RELATIVE = 'packages/migration-connectors/worker/conversionWorker.mjs';
const SOURCE_LOADER_RELATIVE = 'packages/migration-connectors/worker/registerSourceLoader.mjs';

/**
 * Keeping the thread's memory ceiling in effect.
 *
 * `resourceLimits.maxOldGenerationSizeMb` is a *constraint* on the worker's
 * isolate, and V8 takes the process-global `--max-old-space-size` over any
 * constraint. On a host started with that flag — `Dockerfile.dev` sets 4096,
 * `server/package.json`'s test script 4096, the CI server-unit lane 8192 — a
 * thread asked for 768 MB is handed the host's heap instead, and a runaway
 * conversion grows until the container is OOM-killed: measured on
 * `node:22-bookworm` under `--memory=2g`, exit 137, which is the incident this
 * whole change exists to move off the web pods. The flag cannot be set per
 * thread either: `execArgv` refuses it with `ERR_WORKER_INVALID_EXEC_ARGV`.
 *
 * What does work is taking the flag out of effect while the thread's isolate is
 * created and putting it back once the thread runs. V8 reads the flag when it
 * configures a heap, so the host's own heap — configured at its startup — keeps
 * the size the operator asked for, while the new isolate falls back to its
 * constraint (verified on Node 22.23 and 25.8: ceiling 16 MB honoured with
 * `--max-old-space-size=4096` in `NODE_OPTIONS`, host limit unchanged). The
 * window is the few milliseconds between `new Worker()` and `online`; another
 * isolate created inside it would get default heap sizing, so it is closed at
 * the first opportunity and opened only on a host that carries the flag at all.
 *
 * The thread checks the result for itself (`workerData.heapCeilingMb`), so if a
 * future Node stops honouring this, a conversion is refused with the memory
 * reason instead of quietly running with no ceiling.
 *
 * The host's `--max-old-space-size` in MB, from the command line or NODE_OPTIONS.
 */
export function hostHeapFlagMb(): number | null {
  // The command line wins over the environment when both state it.
  for (const source of [process.execArgv.join(' '), process.env.NODE_OPTIONS ?? '']) {
    const stated = [...source.matchAll(/--max[-_]old[-_]space[-_]size[=\s]+(\d+)/g)].pop();
    if (stated) return Number(stated[1]);
  }
  return null;
}

/**
 * Read once, at load: this is the flag V8 is *running* with. A later change to
 * `process.env.NODE_OPTIONS` — something processes do for the children they
 * spawn — changes nothing in this isolate, so suspending on it would put a flag
 * into effect that the host never had, and void the ceiling of every other
 * thread the host starts.
 */
const startupHeapFlagMb = hostHeapFlagMb();

let heapFlagHolders = 0;
let suspendedHeapFlagMb: number | null = null;

/** Suspend the host's heap flag for one thread start; the result restores it. */
function suspendHostHeapFlag(flagMb: number | null): () => void {
  if (flagMb === null) return () => {};
  if (heapFlagHolders++ === 0) {
    suspendedHeapFlagMb = flagMb;
    setFlagsFromString('--max-old-space-size=0');
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (--heapFlagHolders === 0 && suspendedHeapFlagMb !== null) {
      setFlagsFromString(`--max-old-space-size=${suspendedHeapFlagMb}`);
      suspendedHeapFlagMb = null;
    }
  };
}

/**
 * The largest heap a thread may report for `memoryLimitMb` before its ceiling
 * is treated as absent.
 *
 * A thread's `heap_size_limit` is its old-generation ceiling plus the young
 * generation, which the runtime sizes itself: 24 MB on the worker image's Node
 * 22.23, 192 MB on Node 25.8, both constant across ceilings from 16 to 1024 MB.
 * Half the ceiling plus 256 MB covers both with room for a future default and
 * still catches what this guards against — a 4096 or 8192 MB host flag standing
 * in for a 768 MB ceiling.
 */
export function heapCeilingAllowanceMb(memoryLimitMb: number): number {
  return Math.round(memoryLimitMb * 1.5) + 256;
}

/** Conversion work a thread can be asked to do. */
export type ConversionTask =
  | { kind: 'probe' }
  | {
      kind: 'connector';
      excludeRecordTypes?: readonly string[];
      connector: 'connectwise-psa-csv' | 'mspmanager-odata' | 'snipeit' | 'halopsa-rest';
      inputDir: string;
      outputPath: string;
      namespace: string;
      defaultCurrency?: string;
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
      /** Source column -> AMP column, as the user confirmed it. Without one the converter goes by the headers. */
      mapping?: Record<string, string>;
    }
  | { kind: 'seal'; staged: AmpStagedPackage; attachments: readonly AmpAttachmentInput[]; outputPath: string }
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
  sourceSignature?: string;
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
  /**
   * Heap the thread may report before it refuses to convert; derived from
   * `memoryLimitMb` by {@link heapCeilingAllowanceMb} unless stated.
   */
  heapCeilingAllowanceMb?: number;
  /**
   * The host heap flag to suspend while the thread starts, in MB. Defaults to
   * the one this process was started with; stating it is how a test asks for
   * the flagged host's path whatever the process running it carries.
   */
  hostHeapFlagMb?: number | null;
  timeoutMs?: number;
  /** Ends the thread; the promise rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * Run one conversion task in a thread and resolve with its result.
 *
 * Every failure arrives as a `ConversionWorkerError` with the code the job
 * records: a thread that exhausts `memoryLimitMb` is `memory_limit`, a package
 * the validator refuses is `package_rejected`, an unreadable source is its own
 * code from the connector. The host process keeps running in all of them — the
 * ceiling holds whatever heap flag the host itself was started with, and a
 * thread that finds otherwise refuses the work rather than converting unbounded.
 */
export async function runConversionTask(
  task: ConversionTask,
  options: RunConversionTaskOptions = {},
): Promise<ConversionSuccess> {
  options.signal?.throwIfAborted();
  const WorkerThread = workerThreads?.Worker;
  if (!WorkerThread) {
    throw new ConversionWorkerError('conversion_worker_unavailable',
      'This runtime does not expose node:worker_threads, so a conversion has no thread to run in');
  }
  const entry = conversionWorkerEntry();
  const loader = sourceLoader();
  const memoryLimitMb = options.memoryLimitMb ?? CONVERSION_WORKER_MEMORY_LIMIT_MB;
  const heapCeilingMb = options.heapCeilingAllowanceMb ?? heapCeilingAllowanceMb(memoryLimitMb);
  const timeoutMs = options.timeoutMs ?? CONVERSION_TIMEOUT_MS;

  return await new Promise<ConversionSuccess>((resolvePromise, rejectPromise) => {
    const releaseHeapFlag = suspendHostHeapFlag(options.hostHeapFlagMb ?? startupHeapFlagMb);
    let worker: Worker;
    try {
      worker = new WorkerThread(entry, {
        workerData: { task, heapCeilingMb },
        // The thread resolves the connector sources itself: module customization
        // hooks are not inherited across the boundary.
        execArgv: ['--import', pathToFileURL(loader).href],
        resourceLimits: { maxOldGenerationSizeMb: memoryLimitMb },
        stdout: false,
        stderr: false,
      });
    } catch (error) {
      releaseHeapFlag();
      throw error;
    }
    // By the time the thread runs JS its isolate is configured, so the host can
    // have its own flag back.
    worker.on('online', releaseHeapFlag);
    let settled = false;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      releaseHeapFlag();
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      void worker.terminate();
      outcome();
    };
    const abort = () => finish(() => rejectPromise(options.signal?.reason));
    options.signal?.addEventListener('abort', abort, { once: true });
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
    case 'ROW_WIDTH':
      return 'csv_column_count';
    case 'MALFORMED_QUOTES':
      return 'csv_unclosed_quote';
    case 'NO_HEADER':
      return 'csv_no_header';
    case 'UNREADABLE_WORKBOOK':
      return 'spreadsheet_unreadable_workbook';
    case 'NO_WORKSHEET':
      return 'spreadsheet_no_worksheet';
    case 'UNDETECTABLE_DELIMITER':
      return 'spreadsheet_undetectable_delimiter';
    case 'csv_empty':
    case 'csv_no_header':
    case 'csv_column_count':
    case 'csv_unclosed_quote':
    case 'csv_encoding':
      return code;
    // The thread's own refusal when its heap ceiling is not in effect.
    case 'memory_limit':
      return 'memory_limit';
    case 'AMP_SPREADSHEET_NO_RECOGNIZED_HEADERS':
      return 'spreadsheet_unrecognized';
    case 'ENOENT':
      return 'source_unreadable';
    default:
      return 'conversion_failed';
  }
}
