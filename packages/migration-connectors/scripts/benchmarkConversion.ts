/**
 * Migration conversion benchmark.
 *
 * Generates a synthetic ConnectWise-shaped CSV export at a chosen row count and
 * measures, per stage, the three numbers that decide where conversion may run:
 * wall time, event-loop delay (`perf_hooks.monitorEventLoopDelay`) and peak RSS.
 *
 * Every stage runs in its own child process, so `process.resourceUsage().maxRSS`
 * is that stage's own peak rather than a running high-water mark of the whole
 * script. The parent only generates the input and prints the table.
 *
 * Stages:
 *   generate         write the synthetic export
 *   convert-inline   connector conversion on the main thread (what a web request does today)
 *   convert-worker   the same conversion inside a worker_thread with resourceLimits
 *   convert-stream   streaming conversion (reported unavailable until it exists)
 *   validate         validateAmpPackage over the produced package
 *   stage-read       the package-reading half of MigrationStager (no database writes)
 *
 * Run it under the production worker's limits — see the command in
 * ee/docs/plans/2026-12-08-migration-import-background-conversion/SCRATCHPAD.md.
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance, monitorEventLoopDelay, type EventLoopUtilization } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { AmpSqliteReader, validateAmpPackage } from '@alga-psa/migration-sdk';
import { AMP_ENTITY_TABLES } from '@alga-psa/migration-spec';
import { connectwisePsaCsvConnector } from '../src/connectwise/index';

/** Row counts of the 2026-12-08 incident export (57 MB, six files). */
export const INCIDENT_PROFILE: RowProfile = {
  companies: 1_200,
  sites: 1_500,
  contacts: 3_000,
  tickets: 21_000,
  notes: 46_000,
  configurations: 4_000,
};

export interface RowProfile {
  companies: number;
  sites: number;
  contacts: number;
  tickets: number;
  notes: number;
  configurations: number;
}

export type StageName =
  | 'generate'
  | 'convert-inline'
  | 'convert-worker'
  | 'convert-stream'
  | 'validate'
  | 'stage-read';

const STAGES: StageName[] = [
  'generate',
  'convert-inline',
  'convert-worker',
  'convert-stream',
  'validate',
  'stage-read',
];

/** What one stage cost. `status` is 'ok', 'unavailable' or the failure message. */
export interface StageMeasurement {
  stage: StageName;
  status: string;
  wallMs: number;
  loopDelayMaxMs: number;
  loopDelayP99Ms: number;
  loopDelayMeanMs: number;
  /**
   * Fraction of the stage the event loop spent working rather than idle. The
   * delay histogram's max underreports a long run of short synchronous blocks
   * (each `node:sqlite` write is well under its resolution); a utilization near
   * 1 means nothing else on this thread got a turn, health checks included.
   */
  loopUtilization: number;
  peakRssMb: number;
  heapUsedMb: number;
  notes?: string;
}

/** The number MigrationStager's batches are built in; mirrored so stage-read measures the same shape. */
const STAGING_BATCH_SIZE = 500;
const NAMESPACE = 'benchmark:connectwise';

/**
 * The TypeScript loader this process runs under, for the per-stage children.
 * They re-run this script, which is TypeScript; the conversion thread does not
 * need it, because it starts the plain `.mjs` entry that ships for production
 * and registers its own resolver.
 */
function typeScriptLoader(): string {
  const imported = process.execArgv.indexOf('--import');
  const loader = imported === -1 ? undefined : process.execArgv[imported + 1];
  return loader?.includes('tsx') ? loader : 'tsx';
}

// ---------------------------------------------------------------------------
// Measurement

function megabytes(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

async function measure(stage: StageName, run: () => Promise<string>): Promise<StageMeasurement> {
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  // Loop utilization is only accounted per loop iteration, so the stage is
  // bracketed by two turns. Without them a wholly synchronous stage (validate,
  // stage-read) finishes inside one iteration and reports 0 — idle — when in
  // fact it let nothing else run at all.
  await turn();
  const utilizationBefore: EventLoopUtilization = performance.eventLoopUtilization();
  const started = performance.now();
  let status: string;
  try {
    status = await run();
  } catch (error) {
    status = `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const wallMs = performance.now() - started;
  await turn();
  const utilization = performance.eventLoopUtilization(utilizationBefore).utilization;
  histogram.disable();
  return {
    stage,
    status,
    wallMs: Math.round(wallMs),
    loopDelayMaxMs: Math.round(histogram.max / 1e6),
    loopDelayP99Ms: Math.round(histogram.percentile(99) / 1e6),
    loopDelayMeanMs: Math.round((histogram.mean / 1e6) * 10) / 10,
    loopUtilization: Math.round(utilization * 1000) / 1000,
    // maxRSS is reported in kibibytes, and is this process's own peak because
    // every stage runs in its own child.
    peakRssMb: Math.round((process.resourceUsage().maxRSS / 1024) * 10) / 10,
    heapUsedMb: megabytes(process.memoryUsage().heapUsed),
  };
}

// ---------------------------------------------------------------------------
// Input generation

function csvRow(values: Array<string | number>): string {
  return `${values
    .map((value) => {
      const text = String(value);
      return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    })
    .join(',')}\n`;
}

/** Writes one file row by row so generating a large set never holds it in memory. */
async function writeCsv(
  path: string,
  headers: string[],
  count: number,
  row: (index: number) => Array<string | number>,
): Promise<void> {
  const out = createWriteStream(path, { mode: 0o600 });
  const write = (chunk: string) =>
    out.write(chunk) ? Promise.resolve() : new Promise<void>((resolve) => out.once('drain', resolve));
  await write(csvRow(headers));
  for (let index = 0; index < count; index += 1) {
    await write(csvRow(row(index)));
  }
  await new Promise<void>((resolve, reject) => {
    out.once('error', reject);
    out.end(resolve);
  });
}

function prose(words: number, seed: number): string {
  const vocabulary = [
    'workstation', 'reboot', 'printer', 'mailbox', 'latency', 'backup', 'licence', 'patch',
    'switch', 'firewall', 'password', 'migration', 'invoice', 'onsite', 'escalated', 'renewal',
  ];
  const parts: string[] = [];
  for (let index = 0; index < words; index += 1) {
    parts.push(vocabulary[(seed + index * 7) % vocabulary.length]);
  }
  return parts.join(' ');
}

/** The six documented ConnectWise export files, with the headers the connector maps. */
export async function generateConnectWiseExport(directory: string, profile: RowProfile): Promise<void> {
  await mkdir(directory, { recursive: true });
  const company = (index: number) => 1 + (index % Math.max(1, profile.companies));
  const contact = (index: number) => 1 + (index % Math.max(1, profile.contacts));

  await writeCsv(
    join(directory, 'companies.csv'),
    ['Company_RecID', 'Company_Name', 'Website_URL', 'PhoneNbr'],
    profile.companies,
    (index) => [index + 1, `Company ${index + 1}`, `https://example-${index + 1}.test`, `555-01${index % 100}`],
  );
  await writeCsv(
    join(directory, 'sites.csv'),
    ['Site_RecID', 'Company_RecID', 'Site_Name', 'Address_Line1', 'Address_Line2', 'City', 'State_ID', 'Zip', 'Country'],
    profile.sites,
    (index) => [
      index + 1, company(index), `Site ${index + 1}`, `${index + 1} Example Street`, 'Suite 100',
      'Springfield', 'IL', `6270${index % 10}`, 'US',
    ],
  );
  await writeCsv(
    join(directory, 'contacts.csv'),
    ['Contact_RecID', 'Company_RecID', 'First_Name', 'Last_Name', 'Email', 'Phone', 'Title'],
    profile.contacts,
    (index) => [
      index + 1, company(index), `First${index + 1}`, `Last${index + 1}`,
      `person${index + 1}@example-${company(index)}.test`, `555-02${index % 100}`, 'Technician',
    ],
  );
  await writeCsv(
    join(directory, 'service_tickets.csv'),
    [
      'SR_Service_RecID', 'Company_RecID', 'Contact_RecID', 'Summary', 'Detail_Description',
      'Status_Description', 'Urgency', 'SR_Board_Name', 'Date_Entered_UTC', 'Last_Update_UTC', 'Date_Closed_UTC',
    ],
    profile.tickets,
    (index) => [
      index + 1, company(index), contact(index), `Ticket ${index + 1} ${prose(4, index)}`,
      prose(60, index), index % 3 === 0 ? 'Closed' : 'In Progress', index % 4 === 0 ? 'High' : 'Medium',
      'Service Board', '3/14/2026 9:15', '3/15/2026 11:20', index % 3 === 0 ? '3/16/2026 8:00' : '',
    ],
  );
  await writeCsv(
    join(directory, 'ticket_notes.csv'),
    ['SR_Detail_RecID', 'SR_Service_RecID', 'Contact_RecID', 'Detail_Notes', 'Internal_Flag', 'Date_Created_UTC'],
    profile.notes,
    (index) => [
      index + 1, 1 + (index % Math.max(1, profile.tickets)), contact(index), prose(90, index),
      index % 2 === 0 ? 'True' : 'False', '3/14/2026 10:05',
    ],
  );
  await writeCsv(
    join(directory, 'configurations.csv'),
    ['Config_RecID', 'Company_RecID', 'Config_Name', 'Config_Type', 'Serial_Nbr', 'Manufacturer_Name', 'Model_Nbr', 'Purchase_Date'],
    profile.configurations,
    (index) => [
      index + 1, company(index), `Device ${index + 1}`, index % 2 === 0 ? 'Workstation' : 'Server',
      `SN-${100000 + index}`, 'Acme', `Model-${index % 50}`, '1/9/2024',
    ],
  );
}

// ---------------------------------------------------------------------------
// Stages

async function convertInline(inputDir: string, outputPath: string): Promise<string> {
  const result = await connectwisePsaCsvConnector.produce({ inputDir, outputPath, namespace: NAMESPACE });
  return `ok (${Object.values(result.rowCounts).reduce((sum, count) => sum + count, 0)} rows)`;
}

async function convertInWorker(inputDir: string, outputPath: string, memoryMb: number): Promise<string> {
  // The production thread, not a benchmark-only copy: `migration_prepare`
  // starts this same entry with this same loader, so what is measured here is
  // what runs in the Temporal worker and in a CE pg-boss host.
  const workerPath = fileURLToPath(new URL('../worker/conversionWorker.mjs', import.meta.url));
  const loader = new URL('../worker/registerSourceLoader.mjs', import.meta.url).href;
  const message = await new Promise<{ ok: boolean; result?: { validation?: { rowCounts?: Record<string, number> } }; failure?: { code: string; message: string } }>((resolve, reject) => {
    const worker = new Worker(workerPath, {
      workerData: { task: { kind: 'connector', connector: 'connectwise-psa-csv', inputDir, outputPath, namespace: NAMESPACE } },
      execArgv: ['--import', loader],
      // The memory ceiling under test: an input too large for it must fail the
      // job rather than take the host process down.
      resourceLimits: { maxOldGenerationSizeMb: memoryMb },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 1) reject(new Error(`worker exited ${code} (memory ceiling ${memoryMb} MB)`));
    });
  });
  if (!message.ok) throw new Error(`${message.failure?.code}: ${message.failure?.message}`);
  const rows = Object.values(message.result?.validation?.rowCounts ?? {}).reduce((sum, count) => sum + (count ?? 0), 0);
  return `ok (worker, ceiling ${memoryMb} MB, ${rows} rows)`;
}

async function convertStreaming(inputDir: string, outputPath: string): Promise<string> {
  const connectors = (await import('../src/csv/index')) as Record<string, unknown>;
  const streaming = connectors.convertSpreadsheetsStreaming;
  if (typeof streaming !== 'function') {
    return 'unavailable: streaming conversion is not implemented yet (commit group C08)';
  }
  await (streaming as (input: { inputDir: string; outputPath: string; namespace: string }) => Promise<unknown>)({
    inputDir,
    outputPath,
    namespace: NAMESPACE,
  });
  return 'ok (streaming)';
}

function validatePackage(packagePath: string): string {
  const validation = validateAmpPackage(packagePath);
  const rows = Object.values(validation.rowCounts).reduce((sum, count) => sum + (count ?? 0), 0);
  return `${validation.valid ? 'ok' : 'invalid'} (${rows} rows, ${validation.diagnostics.length} diagnostic(s))`;
}

/**
 * The CPU and memory half of staging: read every allowlisted table in the same
 * batches MigrationStager uses and build the same per-row payload. Database
 * writes are deliberately excluded — this measures what the package costs the
 * host process, not what Postgres costs.
 */
function stageRead(packagePath: string): string {
  const reader = new AmpSqliteReader(packagePath);
  try {
    const present = reader.tableNames();
    let rows = 0;
    let bytes = 0;
    for (const entityType of AMP_ENTITY_TABLES) {
      if (!present.includes(entityType)) continue;
      let batch: string[] = [];
      for (const row of reader.readRows(entityType, STAGING_BATCH_SIZE)) {
        batch.push(JSON.stringify(row));
        rows += 1;
        if (batch.length >= STAGING_BATCH_SIZE) {
          bytes += batch.reduce((sum, payload) => sum + payload.length, 0);
          batch = [];
        }
      }
      bytes += batch.reduce((sum, payload) => sum + payload.length, 0);
    }
    return `ok (${rows} rows, ${megabytes(bytes)} MB of payload JSON)`;
  } finally {
    reader.close();
  }
}

// ---------------------------------------------------------------------------
// CLI

interface Options {
  profile: RowProfile;
  stages: StageName[];
  directory: string;
  memoryMb: number;
  json: boolean;
  keep: boolean;
  stage?: StageName;
}

function parseOptions(argv: string[]): Options {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) flags.add(key);
    else {
      values.set(key, next);
      index += 1;
    }
  }
  const scale = Number(values.get('scale') ?? '1');
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('--scale must be a positive number');
  const count = (key: keyof RowProfile) => {
    const raw = values.get(key);
    if (raw === undefined) return Math.max(1, Math.round(INCIDENT_PROFILE[key] * scale));
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`--${key} must be a non-negative integer`);
    return parsed;
  };
  const requested = values.get('stages');
  const stages = requested ? requested.split(',').map((name) => name.trim() as StageName) : STAGES;
  for (const stage of stages) {
    if (!STAGES.includes(stage)) throw new Error(`Unknown stage "${stage}"; expected ${STAGES.join(', ')}`);
  }
  return {
    profile: {
      companies: count('companies'),
      sites: count('sites'),
      contacts: count('contacts'),
      tickets: count('tickets'),
      notes: count('notes'),
      configurations: count('configurations'),
    },
    stages,
    directory: values.get('dir') ?? join(tmpdir(), `amp-benchmark-${process.pid}`),
    memoryMb: Number(values.get('memory-mb') ?? '768'),
    json: flags.has('json'),
    keep: flags.has('keep'),
    stage: values.get('stage') as StageName | undefined,
  };
}

/** One stage, in its own process, so maxRSS belongs to it alone. */
async function runOneStage(options: Options, stage: StageName): Promise<StageMeasurement> {
  const inputDir = join(options.directory, 'source');
  const outputPath = join(options.directory, 'converted.amp');
  switch (stage) {
    case 'generate':
      return measure(stage, async () => {
        await generateConnectWiseExport(inputDir, options.profile);
        const names = ['companies.csv', 'sites.csv', 'contacts.csv', 'service_tickets.csv', 'ticket_notes.csv', 'configurations.csv'];
        const sizes = await Promise.all(names.map((name) => stat(join(inputDir, name))));
        return `ok (${megabytes(sizes.reduce((sum, file) => sum + file.size, 0))} MB over ${names.length} files)`;
      });
    case 'convert-inline':
      return measure(stage, () => convertInline(inputDir, outputPath));
    case 'convert-worker':
      return measure(stage, () => convertInWorker(inputDir, join(options.directory, 'converted-worker.amp'), options.memoryMb));
    case 'convert-stream':
      return measure(stage, () => convertStreaming(inputDir, join(options.directory, 'converted-stream.amp')));
    case 'validate':
      return measure(stage, async () => validatePackage(outputPath));
    case 'stage-read':
      return measure(stage, async () => stageRead(outputPath));
  }
}

function spawnStage(options: Options, stage: StageName): Promise<StageMeasurement> {
  const argv = [
    // A child gets the TypeScript loader explicitly: it is spawned from a test
    // runner as often as from the CLI, and neither passes it on. Reuse the
    // parent's loader rather than resolving one from the repository, whose copy
    // may be built for another platform than the image this runs in.
    '--import', typeScriptLoader(),
    fileURLToPath(import.meta.url),
    '--stage', stage,
    '--dir', options.directory,
    '--memory-mb', String(options.memoryMb),
    '--json',
    '--keep',
    ...Object.entries(options.profile).flatMap(([key, value]) => [`--${key}`, String(value)]),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.once('error', reject);
    child.once('close', (code) => {
      const line = out.split('\n').filter((text) => text.trim().startsWith('{')).pop();
      if (!line) {
        reject(new Error(`Stage ${stage} produced no measurement (exit ${code}): ${out.slice(-500)}`));
        return;
      }
      resolve(JSON.parse(line) as StageMeasurement);
    });
  });
}

function printTable(options: Options, measurements: StageMeasurement[]): void {
  const rows = [
    ['stage', 'wall ms', 'loop max ms', 'loop p99 ms', 'loop util', 'peak RSS MB', 'heap MB', 'status'],
    ...measurements.map((item) => [
      item.stage,
      String(item.wallMs),
      String(item.loopDelayMaxMs),
      String(item.loopDelayP99Ms),
      String(item.loopUtilization),
      String(item.peakRssMb),
      String(item.heapUsedMb),
      item.status,
    ]),
  ];
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  console.log(`\nprofile: ${JSON.stringify(options.profile)}`);
  console.log(`node ${process.version} on ${process.platform}/${process.arch}, worker ceiling ${options.memoryMb} MB\n`);
  for (const row of rows) {
    console.log(row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd());
  }
  console.log('');
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<StageMeasurement[]> {
  const options = parseOptions(argv);

  // Child invocation: run exactly one stage and print its measurement as JSON.
  if (options.stage) {
    const measurement = await runOneStage(options, options.stage);
    console.log(JSON.stringify(measurement));
    return [measurement];
  }

  await mkdir(options.directory, { recursive: true });
  const measurements: StageMeasurement[] = [];
  try {
    for (const stage of options.stages) {
      measurements.push(await spawnStage(options, stage));
    }
  } finally {
    if (!options.keep) await rm(options.directory, { recursive: true, force: true });
  }
  if (options.json) console.log(JSON.stringify({ profile: options.profile, node: process.version, measurements }, null, 2));
  else printTable(options, measurements);
  return measurements;
}

const invokedDirectly = process.argv[1] !== undefined
  && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
