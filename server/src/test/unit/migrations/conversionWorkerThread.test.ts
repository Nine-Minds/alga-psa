/**
 * The conversion worker thread, for real: no mocks, a generated ConnectWise
 * export on disk, and the same entry `migration_prepare` starts.
 *
 * Six claims are checked here because they are the reason the thread exists
 * (F019, F020, NFR1, NFR3):
 *   - the spawn stays out of a bundler's module graph, so compiling the host
 *     does not treat every file in the repository as a candidate entry,
 *   - the host's event loop keeps answering a timer while conversion runs,
 *   - a conversion that needs more heap than its ceiling fails that job with
 *     the memory reason and leaves the host process running,
 *   - it does so on a host carrying `--max-old-space-size`, which V8 would
 *     otherwise take over the thread's `resourceLimits`,
 *   - a thread that finds no ceiling in effect refuses the work,
 *   - the entry is findable from the working directory a host actually has.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { Worker } from 'node:worker_threads';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConversionWorkerError,
  conversionWorkerEntry,
  hostHeapFlagMb,
  runConversionTask,
} from '@alga-psa/jobs/lib/migrations/conversionWorker';
import { inferSpreadsheetMappingFromHeaders } from '@alga-psa/migration-connectors/csv';
import { MAX_SPREADSHEET_INSPECT_BYTES } from '@/lib/migrations/spreadsheetInspection';
import { AmpSqliteReader } from '@alga-psa/migration-sdk';
import type { AmpEntityType } from '@alga-psa/migration-spec';
import { generateConnectWiseExport } from '../../../../../packages/migration-connectors/scripts/benchmarkConversion';

/** Enough rows that conversion takes long enough to watch, and no more. */
const PROFILE = { companies: 40, sites: 60, contacts: 200, tickets: 1_200, notes: 2_400, configurations: 120 };

let directory: string;

/** The heap a plain thread is given when it asks for `ceilingMb`. */
async function threadHeapLimitMb(ceilingMb: number): Promise<number> {
  return await new Promise<number>((resolvePromise, rejectPromise) => {
    const worker = new Worker(
      'const v8=require("v8");const{parentPort}=require("worker_threads");'
        + 'parentPort.postMessage(v8.getHeapStatistics().heap_size_limit/1048576);',
      { eval: true, resourceLimits: { maxOldGenerationSizeMb: ceilingMb } },
    );
    worker.on('message', (limit: number) => {
      void worker.terminate();
      resolvePromise(limit);
    });
    worker.on('error', rejectPromise);
  });
}

describe('migration conversion in a worker thread', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'amp-thread-test-'));
    await generateConnectWiseExport(directory, PROFILE);
  }, 120_000);

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('takes its Worker from the runtime, so no bundler adopts the repo as worker entries', async () => {
    // Turbopack (`next dev`) answers `new Worker(<runtime path>)` by requiring
    // every module in its graph to be an evaluatable worker entry, and gives up
    // on the first CHANGELOG.md or .woff2 it reaches. This module is reachable
    // from server/src/instrumentation.ts through the handler registry, so that
    // failure landed on the instrumentation compile and the dev server answered
    // 500 on every route, /api/health included.
    const source = await readFile(
      join(import.meta.dirname, '../../../../../packages/jobs/src/lib/migrations/conversionWorker.ts'),
      'utf8',
    );
    expect(source).toMatch(/import type \{ Worker \} from 'node:worker_threads'/);
    expect(source).not.toMatch(/^import \{[^}]*\bWorker\b[^}]*\} from 'node:worker_threads'/m);
    expect(source).toContain("process.getBuiltinModule('node:worker_threads')");
  });

  it('says which row of a CSV file has the wrong number of columns', async () => {
    const inputPath = join(directory, 'clients.csv');
    await writeFile(inputPath, Buffer.from('Name;Stadt\nMüller GmbH;Köln\nGroß AG\n', 'latin1'));
    const error: unknown = await runConversionTask({
      kind: 'spreadsheet', inputPath, outputPath: join(directory, 'clients.amp'), workDir: directory,
      namespace: 'csv-test', entityType: 'organizations', sourceSystem: 'csv-upload',
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConversionWorkerError);
    expect(error).toMatchObject({
      code: 'csv_column_count',
      diagnostics: [{ code: 'csv_column_count', file: 'clients.csv', row: 3, found: 1, expected: 2 }],
    });
  }, 60_000);

  it('transports spreadsheet row findings across the worker boundary', async () => {
    const inputPath = join(directory, 'bounded-contacts.csv');
    await writeFile(inputPath, 'First Name,Last Name,Email\nAnna,Weber\n');
    await expect(runConversionTask({
      kind: 'spreadsheet', inputPath, outputPath: join(directory, 'bounded-contacts.amp'),
      workDir: directory, namespace: 'bounded', entityType: 'contacts', sourceSystem: 'csv-upload',
    })).rejects.toMatchObject({
      message: 'CSV row 2 has 2 columns; expected 3.',
      code: 'csv_column_count',
      diagnostics: [{ code: 'csv_column_count', row: 2, expected: 3, found: 2 }],
      diagnosticCount: 1,
    });
  }, 60_000);

  it('classifies a late ragged row when the file exceeds the inspection limit', async () => {
    const inputPath = join(directory, 'over-inspection-limit.csv');
    const padding = Buffer.from(' '.repeat(1022) + '\r\n');
    const rows = MAX_SPREADSHEET_INSPECT_BYTES / padding.length;
    await writeFile(inputPath, (async function* () {
      yield 'Name;Email\r\nAda;ada@example.com\r\n';
      for (let row = 0; row < rows; row++) yield padding;
      yield 'Missing email\r\n';
    })());
    expect((await stat(inputPath)).size).toBeGreaterThan(MAX_SPREADSHEET_INSPECT_BYTES);
    await expect(runConversionTask({
      kind: 'spreadsheet', inputPath, outputPath: join(directory, 'over-inspection-limit.amp'),
      workDir: directory, namespace: 'bounded', entityType: 'contacts', sourceSystem: 'csv-upload',
      mapping: { Name: 'full_name', Email: 'email' },
    })).rejects.toMatchObject({
      code: 'csv_column_count',
      diagnostics: [{ code: 'csv_column_count', row: rows + 3, expected: 2, found: 1 }],
    });
  }, 60_000);

  it.each([
    ['broken.xlsx', 'not a workbook', 'spreadsheet_unreadable_workbook'],
    ['empty.xlsx', null, 'spreadsheet_no_worksheet'],
    ['unsupported.csv', 'Name\x1fEmail\nAda\x1fada@example.com\n', 'spreadsheet_undetectable_delimiter'],
    ['separator-only.csv', ';;\n;;\n', 'csv_no_header'],
    ['malformed-unicode.csv', Buffer.concat([Buffer.from('\uFEFFName;Email\nAda;ada@example.com\n'), Buffer.from([0xc3])]), 'csv_encoding'],
  ] as const)('classifies %s during background preparation', async (name, content, code) => {
    const inputPath = join(directory, name);
    if (content === null) await new ExcelJS.Workbook().xlsx.writeFile(inputPath);
    else await writeFile(inputPath, content);
    await expect(runConversionTask({
      kind: 'spreadsheet', inputPath, outputPath: join(directory, `${name}.amp`), workDir: directory,
      namespace: 'spreadsheet-format', entityType: 'contacts', sourceSystem: 'csv-upload',
    })).rejects.toMatchObject({
      code, diagnosticCount: 1,
      diagnostics: [{ code, file: name }],
    });
  }, 60_000);

  describe('column mapping of a spreadsheet', () => {
    /** Runs one spreadsheet through the thread and reads back what it wrote. */
    async function convertRows(name: string, contents: string, entityType: string, mapping?: Record<string, string>) {
      const workDir = directory;
      // The notes name the source file, so two runs to compare read it from one path.
      const inputPath = join(workDir, name);
      const outputPath = join(await mkdtemp(join(workDir, 'mapping-')), 'out.amp');
      await writeFile(inputPath, Buffer.from(contents, 'latin1'));
      const result = await runConversionTask({
        kind: 'spreadsheet', inputPath, outputPath, workDir, namespace: 'mapping-test', entityType,
        sourceSystem: 'csv-upload', defaultCurrency: 'EUR', ...(mapping ? { mapping } : {}),
      });
      expect(result.validation?.valid).toBe(true);
      const reader = new AmpSqliteReader(outputPath);
      try {
        return {
          rows: reader.allRows(entityType as AmpEntityType),
          extraFields: reader.allRows('custom_field_values'),
          rowCounts: result.validation?.rowCounts,
          notes: result.conversionDiagnostics,
          noteCount: result.conversionDiagnosticCount,
        };
      } finally {
        reader.close();
      }
    }

    it('uses the mapping the user confirmed when no column name is known', async () => {
      const file = 'Spalte 1;Spalte 2;Spalte 3\nRouter;12,50;EUR\n';
      await expect(convertRows('preise.csv', file, 'products')).rejects.toMatchObject({ code: 'spreadsheet_unrecognized' });

      const mapping = { 'Spalte 1': 'name', 'Spalte 2': 'price_minor', 'Spalte 3': 'price_currency' };
      const { rows } = await convertRows('preise.csv', file, 'products', mapping);
      expect(rows).toEqual([expect.objectContaining({ name: 'Router', price_minor: 1250, price_currency: 'EUR' })]);
    }, 60_000);

    it.each([
      {
        entityType: 'products',
        // The last row has no name and the third an unusable price, so that notes are compared too.
        file: 'SKU,Name,Price,Cost,Currency\nR-1,Router,12.50,9.99,EUR\nR-2,Switch,1250.00,,USD\nR-3,Lamp,on request,1,EUR\nR-4,,5,1,EUR\n',
        names: ['Router', 'Switch', 'Lamp'],
      },
      {
        entityType: 'contacts',
        file: 'First Name,Last Name,Email,Phone,Company\nAnna,Weber,anna@example.com,123,Adler\nBen,Koch,,456,Adler\n',
        names: ['Anna'],
      },
    ] as const)('gives the same $entityType with the proposed mapping as with none', async ({ entityType, file, names }) => {
      const mapping = inferSpreadsheetMappingFromHeaders(file.split('\n')[0].split(','), entityType);
      expect(Object.keys(mapping)).toEqual(file.split('\n')[0].split(','));

      const byHeaders = await convertRows('known.csv', file, entityType);
      const byMapping = await convertRows('known.csv', file, entityType, mapping);
      expect(byMapping).toEqual(byHeaders);
      expect(byHeaders.rows.map((row) => row.name ?? row.first_name)).toEqual(names);
      expect(byHeaders.noteCount).toBeGreaterThan(0);
    }, 60_000);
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

  it('holds the ceiling on a host started with --max-old-space-size', async () => {
    // V8 takes the process-global `--max-old-space-size` over a thread's
    // `resourceLimits`, and `server/package.json`'s test script (4096), the CI
    // unit shard (8192) and `Dockerfile.dev` (4096) all set it — so the flag is
    // put into effect here rather than hoped for from the environment, and the
    // claim is the same wherever this suite runs. Without the suspension in
    // `runConversionTask` the conversion below *succeeds* at a 16 MB ceiling
    // and nothing bounds a runaway import.
    const hostHeapLimitBefore = getHeapStatistics().heap_size_limit;
    setFlagsFromString('--max-old-space-size=4096');
    let failure: unknown;
    let unboundedThreadHeapMb = 0;
    try {
      // The hazard itself: a plain thread asked for 16 MB gets the host's heap.
      unboundedThreadHeapMb = await threadHeapLimitMb(16);
      failure = await runConversionTask({
        kind: 'connector',
        connector: 'connectwise-psa-csv',
        inputDir: directory,
        outputPath: join(directory, 'flagged-host.amp'),
        namespace: 'test:connectwise',
      }, { memoryLimitMb: 16, hostHeapFlagMb: 4096 }).catch((error: unknown) => error);
    } finally {
      // Back to whatever this process really started with.
      setFlagsFromString(`--max-old-space-size=${hostHeapFlagMb() ?? 0}`);
    }

    expect(unboundedThreadHeapMb).toBeGreaterThan(4_000);
    expect(failure).toBeInstanceOf(ConversionWorkerError);
    expect((failure as ConversionWorkerError).code).toBe('memory_limit');
    // V8 stopped it at the ceiling, which is the point: the thread's own check
    // below is only the backstop, and a job failing through that one instead
    // would mean no import can run on a flagged host at all.
    expect((failure as ConversionWorkerError).message).toMatch(/needed more than the 16 MB/);
    // Suspending the flag is for the thread alone: the host keeps the heap the
    // operator asked for, and keeps converting.
    expect(getHeapStatistics().heap_size_limit).toBe(hostHeapLimitBefore);
    await expect(runConversionTask({ kind: 'probe' })).resolves.toEqual({ probe: true });
  }, 180_000);

  it('refuses the work when the thread finds no ceiling in effect', async () => {
    // Backstop for the mechanism above: a ceiling the thread cannot see — here
    // forced by allowing it less heap than any isolate has — fails the job with
    // the memory reason before a row is read, instead of converting unbounded
    // until the host is OOM-killed.
    const failure = await runConversionTask(
      { kind: 'probe' },
      { memoryLimitMb: 64, heapCeilingAllowanceMb: 8 },
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConversionWorkerError);
    expect((failure as ConversionWorkerError).code).toBe('memory_limit');
    expect((failure as ConversionWorkerError).message).toMatch(/--max-old-space-size/);
  }, 60_000);

  it('converts a HaloPSA directory in the worker thread', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'amp-thread-halopsa-'));
    try {
      const result = await runConversionTask({
        kind: 'connector', connector: 'halopsa-rest', namespace: 'test:halopsa-worker', defaultCurrency: 'USD',
        inputDir: join(__dirname, '../../../../../packages/migration-connectors/fixtures/halopsa'),
        outputPath: join(directory, 'halopsa.amp'),
      });
      expect(result.validation?.valid).toBe(true);
      expect(result.validation?.manifest?.source_system).toBe('halopsa');
      expect(result.validation?.rowCounts).toMatchObject({ organizations: 2, tickets: 3, time_entries: 3, contracts: 2 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it('converts a Snipe-IT feed directory in the worker thread with defaultCurrency', async () => {
    const snipeDir = await mkdtemp(join(tmpdir(), 'amp-thread-snipeit-'));
    try {
      await writeFile(join(snipeDir, 'companies.json'), JSON.stringify({ rows: [{ id: 1, name: 'Acme Co' }] }));
      await writeFile(join(snipeDir, 'hardware.json'), JSON.stringify({
        rows: [
          {
            id: 10,
            name: 'Worker Laptop',
            asset_tag: 'TAG-W10',
            serial: 'SN-W10',
            company: { id: 1, name: 'Acme Co' },
            category: { id: 2, name: 'Laptop' },
            purchase_cost: '750.00',
          },
        ],
      }));
      const outputPath = join(snipeDir, 'snipeit.amp');
      const result = await runConversionTask({
        kind: 'connector',
        connector: 'snipeit',
        inputDir: snipeDir,
        outputPath,
        namespace: 'test:snipeit-worker',
        defaultCurrency: 'EUR',
      });
      expect(result.validation?.valid).toBe(true);
      expect(result.validation?.manifest?.source_system).toBe('snipe-it');
      expect(result.validation?.rowCounts?.assets).toBe(1);
      expect((await stat(outputPath)).size).toBeGreaterThan(0);
    } finally {
      await rm(snipeDir, { recursive: true, force: true });
    }
  }, 60_000);
});
