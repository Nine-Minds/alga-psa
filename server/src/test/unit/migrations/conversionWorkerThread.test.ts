/**
 * The conversion worker thread, for real: no mocks, a generated ConnectWise
 * export on disk, and the same entry `migration_prepare` starts.
 *
 * Three claims are checked here because they are the reason the thread exists
 * (F019, F020, NFR1, NFR3):
 *   - the host's event loop keeps answering a timer while conversion runs,
 *   - a conversion that needs more heap than its ceiling fails that job with
 *     the memory reason and leaves the host process running,
 *   - the entry is findable from the working directory a host actually has.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConversionWorkerError,
  conversionWorkerEntry,
  runConversionTask,
} from '@alga-psa/jobs/lib/migrations/conversionWorker';
import { generateConnectWiseExport } from '../../../../../packages/migration-connectors/scripts/benchmarkConversion';

/** Enough rows that conversion takes long enough to watch, and no more. */
const PROFILE = { companies: 40, sites: 60, contacts: 200, tickets: 1_200, notes: 2_400, configurations: 120 };

let directory: string;

describe('migration conversion in a worker thread', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'amp-thread-test-'));
    await generateConnectWiseExport(directory, PROFILE);
  }, 120_000);

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('finds its entry from this working directory and can load the connectors there', async () => {
    expect(conversionWorkerEntry()).toMatch(/packages\/migration-connectors\/worker\/conversionWorker\.mjs$/);
    // The probe is the load itself: extensionless TypeScript sources resolved
    // from a thread that inherits none of its parent's module hooks.
    await expect(runConversionTask({ kind: 'probe' })).resolves.toEqual({ probe: true });
  }, 60_000);

  it('converts and validates without blocking the host event loop', async () => {
    const outputPath = join(directory, 'converted.amp');
    const gaps: number[] = [];
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
    }, 50);

    let result;
    try {
      result = await runConversionTask({
        kind: 'connector',
        connector: 'connectwise-psa-csv',
        inputDir: directory,
        outputPath,
        namespace: 'test:connectwise',
      });
    } finally {
      clearInterval(timer);
    }

    expect(result.validation?.valid).toBe(true);
    const rows = Object.values(result.validation?.rowCounts ?? {}).reduce((sum, count) => sum + (count ?? 0), 0);
    expect(rows).toBeGreaterThan(PROFILE.tickets + PROFILE.notes);
    expect((await stat(outputPath)).size).toBeGreaterThan(0);
    // The converter's own notes come back from the thread with the count behind
    // the bound, so the job can persist them and say what it left out.
    expect(Array.isArray(result.conversionDiagnostics)).toBe(true);
    expect(result.conversionDiagnosticCount).toBeGreaterThanOrEqual(result.conversionDiagnostics?.length ?? 0);
    // The timer fired throughout: a host that answered a 50 ms interval inside
    // a second is a host that answers its liveness probe.
    expect(gaps.length).toBeGreaterThan(2);
    expect(Math.max(...gaps)).toBeLessThan(1_000);
  }, 180_000);

  it('fails the job with the memory reason when the ceiling is too small, and keeps running', async () => {
    const failure = await runConversionTask({
      kind: 'connector',
      connector: 'connectwise-psa-csv',
      inputDir: directory,
      outputPath: join(directory, 'too-big.amp'),
      namespace: 'test:connectwise',
    }, { memoryLimitMb: 16 }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConversionWorkerError);
    expect((failure as ConversionWorkerError).code).toBe('memory_limit');
    // The ceiling took the thread, not the process: this one still converts.
    await expect(runConversionTask({ kind: 'probe' })).resolves.toEqual({ probe: true });
  }, 180_000);
});
