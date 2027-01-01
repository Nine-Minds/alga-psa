import { fork, type ChildProcess } from 'node:child_process';
import nodeModule from 'node:module';
import path from 'node:path';
import { ProducerUnreadable } from '../types';

export interface ProcessLimits {
  /** V8 old-generation ceiling of the child (--max-old-space-size). */
  maxOldGenerationMb: number;
  /** V8 semi-space ceiling of the child (--max-semi-space-size). */
  maxSemiSpaceMb: number;
  /** Hard wall-clock limit; the parent SIGKILLs the child when it passes. */
  timeoutMs: number;
  /** Children alive at once, process-wide; callers beyond it wait in FIFO order. */
  maxConcurrent: number;
  /** Longest a caller waits for a slot; past it the call fails as 'too_large' without forking. */
  queueWaitMs: number;
}

// Process-wide slot accounting: every child may grow to maxOldGenerationMb, so N parallel calls must not fork N children.
let live = 0;
const waiters: Array<{ max: number; grant: () => void }> = [];

/** Children currently holding a slot (for tests and diagnostics). */
export const liveChildProcesses = (): number => live;

function release(): void {
  live -= 1;
  while (waiters.length > 0 && live < waiters[0].max) {
    live += 1;
    waiters.shift()!.grant();
  }
}

/** Resolves with an idempotent release function once a slot is free; rejects 'too_large' if the wait runs out. */
function acquireSlot(limits: ProcessLimits): Promise<() => void> {
  return new Promise((resolve, reject) => {
    let released = false;
    const once = () => {
      if (released) return;
      released = true;
      release();
    };
    if (live < limits.maxConcurrent && waiters.length === 0) {
      live += 1;
      resolve(once);
      return;
    }
    const waiter = {
      max: limits.maxConcurrent,
      grant: () => {
        clearTimeout(timer);
        resolve(once);
      },
    };
    const timer = setTimeout(() => {
      const at = waiters.indexOf(waiter);
      if (at >= 0) waiters.splice(at, 1);
      reject(new ProducerUnreadable('too_large', `no conversion slot free within ${limits.queueWaitMs} ms`));
    }, limits.queueWaitMs);
    waiters.push(waiter);
  });
}

/**
 * Where the plain-CommonJS child script lives. Resolved through the package's `exports` map (so it follows the
 * workspace link in node_modules), from this module in a plain Node process and from the app root when this
 * module has been bundled by Next, where import.meta.url no longer points at a real directory.
 */
export function resolveWorkerFile(): string {
  const roots = [import.meta.url, path.join(process.cwd(), 'package.json')];
  for (const root of roots) {
    try {
      // Module object (not a named import): webpack rewrites a named createRequire().resolve to a numeric id.
      return nodeModule.createRequire(root).resolve('@alga-psa/documents/lib/attachmentContent/docxWorker.cjs');
    } catch {
      // Try the next root.
    }
  }
  throw new ProducerUnreadable('unreadable_docx', 'DOCX conversion worker file is not installed');
}

/**
 * Runs one script in a fresh Node child process with a heap ceiling and a hard deadline, and returns its single
 * result message. Why a process and not a worker thread: a heap-limit abort in a thread is best-effort and can
 * still take the whole server down; in a child it can only take the child. One child per call, SIGKILLed before this
 * returns, a minimal environment (no NODE_OPTIONS preloads, no secrets), and only `input` crosses the boundary.
 *
 * `validate` turns the child's message into the result, `{ error }` for a reported failure, or null if malformed.
 * Failure mapping (ProducerUnreadable): timeout or heap exhaustion -> 'too_large'; crash, error or malformed message -> `failReason`.
 */
// LEVERAGE: pattern sandboxed-process — the PDF render path (pdfRender.ts) is the other memory/CPU-hostile parser; a candidate for this helper.
export async function runInChildProcess<T>(
  file: string,
  input: unknown,
  limits: ProcessLimits,
  validate: (message: unknown) => T | { error: string } | null,
  failReason: string,
): Promise<T> {
  const releaseSlot = await acquireSlot(limits);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let stderrTail = '';
    let child: ChildProcess;
    try {
      child = fork(file, [], {
        execArgv: [`--max-old-space-size=${limits.maxOldGenerationMb}`, `--max-semi-space-size=${limits.maxSemiSpaceMb}`],
        env: { PATH: process.env.PATH ?? '', NODE_ENV: process.env.NODE_ENV ?? 'production' },
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } catch (error) {
      releaseSlot();
      reject(new ProducerUnreadable(failReason, `worker could not start: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const finish = (err: ProducerUnreadable | null, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      releaseSlot();
      if (err) reject(err);
      else resolve(value as T);
    };
    const timer = setTimeout(
      () => finish(new ProducerUnreadable('too_large', `conversion exceeded ${limits.timeoutMs} ms`)),
      limits.timeoutMs,
    );
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    child.once('message', (message: unknown) => {
      const out = validate(message);
      if (out === null) finish(new ProducerUnreadable(failReason, 'malformed worker result'));
      else if (typeof out === 'object' && out !== null && 'error' in out && Object.keys(out).length === 1) {
        finish(new ProducerUnreadable(failReason, (out as { error: string }).error));
      } else finish(null, out as T);
    });
    child.once('error', (error) => finish(new ProducerUnreadable(failReason, `worker failed: ${error.message}`)));
    child.once('exit', (code, signal) => {
      // An exit before any result: a heap-limit abort (SIGABRT / "out of memory" on stderr) is a resource outcome, anything else a crash.
      if (/out of memory|heap limit/i.test(stderrTail) || signal === 'SIGABRT') {
        finish(new ProducerUnreadable('too_large', 'conversion exceeded its memory limit'));
      } else {
        finish(new ProducerUnreadable(failReason, `worker exited (${signal ?? code}) without a result`));
      }
    });
    child.send({ input }, (error) => {
      if (error) finish(new ProducerUnreadable(failReason, `worker failed: ${error.message}`));
    });
  });
}
