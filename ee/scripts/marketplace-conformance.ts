#!/usr/bin/env tsx
/**
 * Runnable marketplace adapter conformance CLI (plan pl-1c2265e9, slice S19,
 * feature F037, test T019).
 *
 * Provisions an isolated ephemeral PostgreSQL database, runs merged CE+EE
 * migrations from a temporary directory under `server/`, seeds two isolated
 * tenants, executes both S2 (`runMarketplaceReaderConformance`) and S3
 * (`runMarketplaceCoverageTemporalConformance`) conformance suites, prints a
 * check-by-check report (or `--json`), and cleans up the ephemeral DB and
 * temporary migration directory in `finally`.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import knex, { type Knex } from 'knex';
import { tenantDb } from '@alga-psa/db/tenantDb';
import type {
  MarketplaceConformanceCheckResult,
  MarketplaceProviderRegistration,
  MarketplaceReaderKind,
} from '@ee/lib/integrations/marketplace';

export type ConformanceMode = 'procurement' | 'consumption' | 'combined' | 'all';
export type ConcreteConformanceMode = Exclude<ConformanceMode, 'all'>;

export const VALID_CONFORMANCE_MODES: readonly ConformanceMode[] = Object.freeze([
  'procurement',
  'consumption',
  'combined',
  'all',
]);

export const CONCRETE_CONFORMANCE_MODES: readonly ConcreteConformanceMode[] = Object.freeze([
  'procurement',
  'consumption',
  'combined',
]);

export interface ConformanceCliOptions {
  readonly help: boolean;
  readonly mode: ConformanceMode;
  readonly adapterPath: string | null;
  readonly exportName: string | null;
  readonly json: boolean;
  readonly pageSize: number;
}

export interface ConformanceTarget {
  readonly modeLabel: string;
  readonly provider: MarketplaceProviderRegistration;
}

export interface ConformanceSuiteRunSummary {
  readonly mode: string;
  readonly providerKey: string;
  readonly readerKinds: readonly MarketplaceReaderKind[];
  readonly passed: boolean;
  readonly readerChecks: readonly MarketplaceConformanceCheckResult[];
  readonly coverageTemporalChecks: readonly MarketplaceConformanceCheckResult[];
}

export interface ConformanceCliJsonReport {
  readonly passed: boolean;
  readonly mode: ConformanceMode;
  readonly adapter: string | null;
  readonly defaultRegistryClean: boolean;
  readonly durationMs: number;
  readonly targets: readonly ConformanceSuiteRunSummary[];
  readonly error?: string;
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

export class ConformanceCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConformanceCliUsageError';
  }
}

export function formatConformanceCliHelp(): string {
  return [
    'Alga PSA Marketplace Adapter Conformance Runner',
    '',
    'Runs S2 (reader runner, pagination, checkpoints, failure classification,',
    'credential scoping, tenant isolation) and S3 (authoritative coverage,',
    'removal eligibility, temporal reads, staleness) conformance suites against',
    'an isolated ephemeral PostgreSQL database with merged CE+EE migrations.',
    '',
    'Usage:',
    '  npm run marketplace:conformance -- [options]',
    '',
    'Options:',
    '  --help, -h               Show this help text and exit 0',
    '  --mode <mode>            Mode to validate: procurement | consumption | combined | all (default: all)',
    '  --adapter <modulePath>   Path to a custom adapter module (.ts/.js/.mjs) exporting a',
    '                           MarketplaceProviderRegistration, factory () => registration,',
    '                           or mode map { procurement?, consumption?, combined? }',
    '  --export <name>          Specific named export to load from --adapter module',
    '  --page-size <n>          Bounded pageSize passed to conformance runs (default: 2)',
    '  --json                   Emit machine-readable JSON summary to stdout',
    '',
    'Database environment variables:',
    '  DB_HOST                  PostgreSQL host (default: 127.0.0.1)',
    '  DB_PORT                  PostgreSQL port (default: 5432)',
    '  DB_USER_ADMIN            Admin role used to create/drop ephemeral DB (default: postgres)',
    '  DB_PASSWORD_ADMIN        Admin password (or path to secret file; falls back to secrets/postgres_password)',
    '',
    'Examples:',
    '  npm run marketplace:conformance -- --mode all',
    '  npm run marketplace:conformance -- --adapter ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts --mode all',
    '  npm run marketplace:conformance -- --adapter ee/docs/examples/marketplace-adapter/independentFixtureAdapter.ts --mode procurement --json',
    '  npm run marketplace:conformance -- --adapter path/to/myAdapter.ts --export createMyProvider',
    '',
    'Exit codes:',
    '  0  All conformance checks passed',
    '  1  One or more conformance checks failed, or CLI/adapter input was invalid',
  ].join('\n');
}

export function parseConformanceCliArgs(argv: readonly string[]): ConformanceCliOptions {
  let help = false;
  let mode: ConformanceMode = 'all';
  let adapterPath: string | null = null;
  let exportName: string | null = null;
  let json = false;
  let pageSize = 2;

  const readOptionValue = (index: number, flag: string, inlineValue?: string): { value: string; nextIndex: number } => {
    if (inlineValue !== undefined) {
      if (inlineValue.trim().length === 0) {
        throw new ConformanceCliUsageError(`Option "${flag}" requires a non-empty value.`);
      }
      return { value: inlineValue, nextIndex: index };
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new ConformanceCliUsageError(`Option "${flag}" requires a value.`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--') {
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      help = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--mode' || raw.startsWith('--mode=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const { value, nextIndex } = readOptionValue(i, '--mode', inline);
      i = nextIndex;
      const normalized = value.trim().toLowerCase() as ConformanceMode;
      if (!VALID_CONFORMANCE_MODES.includes(normalized)) {
        throw new ConformanceCliUsageError(
          `Invalid --mode "${value}". Expected one of: ${VALID_CONFORMANCE_MODES.join(', ')}.`
        );
      }
      mode = normalized;
      continue;
    }
    if (raw === '--adapter' || raw.startsWith('--adapter=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const { value, nextIndex } = readOptionValue(i, '--adapter', inline);
      i = nextIndex;
      adapterPath = value.trim();
      continue;
    }
    if (raw === '--export' || raw.startsWith('--export=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const { value, nextIndex } = readOptionValue(i, '--export', inline);
      i = nextIndex;
      exportName = value.trim();
      continue;
    }
    if (raw === '--page-size' || raw.startsWith('--page-size=')) {
      const inline = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : undefined;
      const { value, nextIndex } = readOptionValue(i, '--page-size', inline);
      i = nextIndex;
      const parsed = Number.parseInt(value, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500 || String(parsed) !== value.trim()) {
        throw new ConformanceCliUsageError(
          `Invalid --page-size "${value}". Expected an integer between 1 and 500.`
        );
      }
      pageSize = parsed;
      continue;
    }

    throw new ConformanceCliUsageError(`Unknown argument "${raw}". Run with --help for usage.`);
  }

  if (exportName !== null && adapterPath === null) {
    throw new ConformanceCliUsageError('Option "--export" can only be used together with "--adapter".');
  }

  return {
    help,
    mode,
    adapterPath,
    exportName,
    json,
    pageSize,
  };
}

function isProviderRegistration(value: unknown): value is MarketplaceProviderRegistration {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.providerKey === 'string' &&
    typeof candidate.contractVersion === 'string' &&
    Array.isArray(candidate.readerKinds) &&
    Array.isArray(candidate.streams) &&
    Array.isArray(candidate.measures) &&
    typeof candidate.readers === 'object' &&
    candidate.readers !== null
  );
}

function inferModeFromRegistration(registration: MarketplaceProviderRegistration): ConcreteConformanceMode {
  const hasProcurement = registration.readerKinds.includes('procurement');
  const hasConsumption = registration.readerKinds.includes('consumption');
  if (hasProcurement && hasConsumption) {
    return 'combined';
  }
  if (hasProcurement) {
    return 'procurement';
  }
  return 'consumption';
}

function unwrapRegistrationOrFactory(
  candidate: unknown,
  label: string
): MarketplaceProviderRegistration {
  const resolved = typeof candidate === 'function' ? (candidate as () => unknown)() : candidate;
  if (!isProviderRegistration(resolved)) {
    throw new ConformanceCliUsageError(
      `Adapter export "${label}" did not resolve to a valid MarketplaceProviderRegistration.`
    );
  }
  return resolved;
}

function isModeMap(value: unknown): value is Partial<Record<ConcreteConformanceMode, unknown>> {
  if (!value || typeof value !== 'object' || isProviderRegistration(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return CONCRETE_CONFORMANCE_MODES.some((key) => record[key] !== undefined);
}

export function resolveRegistrationsFromModule(
  mod: Record<string, unknown>,
  options: {
    readonly mode: ConformanceMode;
    readonly exportName: string | null;
    readonly sourceLabel: string;
  }
): readonly ConformanceTarget[] {
  const { mode, exportName, sourceLabel } = options;

  let rootValue: unknown;
  let rootLabel = sourceLabel;

  if (exportName !== null) {
    if (!(exportName in mod)) {
      const available = Object.keys(mod).sort().join(', ') || '(none)';
      throw new ConformanceCliUsageError(
        `Export "${exportName}" was not found in "${sourceLabel}". Available exports: ${available}.`
      );
    }
    rootValue = mod[exportName];
    rootLabel = `${sourceLabel}#${exportName}`;
  } else if (mod.default !== undefined) {
    rootValue = mod.default;
    rootLabel = `${sourceLabel}#default`;
  } else if (isModeMap(mod)) {
    rootValue = mod;
  } else if (mod.provider !== undefined) {
    rootValue = mod.provider;
    rootLabel = `${sourceLabel}#provider`;
  } else if (mod.registration !== undefined) {
    rootValue = mod.registration;
    rootLabel = `${sourceLabel}#registration`;
  } else {
    const available = Object.keys(mod).sort().join(', ') || '(none)';
    throw new ConformanceCliUsageError(
      `Could not find a MarketplaceProviderRegistration, factory, or mode map in "${sourceLabel}". ` +
        `Export a default registration/factory/mode map or pass --export <name>. Available exports: ${available}.`
    );
  }

  // If the selected root is a factory function, invoke it once to see whether it returns
  // a registration or a mode map.
  const evaluated = typeof rootValue === 'function' ? (rootValue as () => unknown)() : rootValue;

  if (isProviderRegistration(evaluated)) {
    const inferredMode = inferModeFromRegistration(evaluated);
    if (mode !== 'all' && inferredMode !== mode) {
      throw new ConformanceCliUsageError(
        `Adapter "${rootLabel}" implements readerKinds=[${evaluated.readerKinds.join(', ')}] ` +
          `(${inferredMode}), which does not match requested --mode ${mode}.`
      );
    }
    return [{ modeLabel: inferredMode, provider: evaluated }];
  }

  if (isModeMap(evaluated)) {
    if (mode === 'all') {
      const targets: ConformanceTarget[] = [];
      for (const concreteMode of CONCRETE_CONFORMANCE_MODES) {
        const entry = evaluated[concreteMode];
        if (entry !== undefined) {
          targets.push({
            modeLabel: concreteMode,
            provider: unwrapRegistrationOrFactory(entry, `${rootLabel}.${concreteMode}`),
          });
        }
      }
      if (targets.length === 0) {
        throw new ConformanceCliUsageError(
          `Adapter mode map "${rootLabel}" contains no runnable modes.`
        );
      }
      return targets;
    }

    const entry = evaluated[mode];
    if (entry === undefined) {
      const availableModes = CONCRETE_CONFORMANCE_MODES.filter((k) => evaluated[k] !== undefined);
      throw new ConformanceCliUsageError(
        `Adapter "${rootLabel}" does not provide mode "${mode}". Available modes: ${availableModes.join(', ') || '(none)'}.`
      );
    }
    return [
      {
        modeLabel: mode,
        provider: unwrapRegistrationOrFactory(entry, `${rootLabel}.${mode}`),
      },
    ];
  }

  throw new ConformanceCliUsageError(
    `Export "${rootLabel}" must be a MarketplaceProviderRegistration, factory () => registration, ` +
      `or mode map { procurement?, consumption?, combined? }.`
  );
}

export function resolveAdapterFilePath(
  adapterPath: string,
  cwd: string = process.cwd(),
  repoRoot: string = REPO_ROOT
): string {
  const fromCwd = path.resolve(cwd, adapterPath);
  if (fs.existsSync(fromCwd) && fs.statSync(fromCwd).isFile()) {
    return fromCwd;
  }
  const fromRepoRoot = path.resolve(repoRoot, adapterPath);
  if (fs.existsSync(fromRepoRoot) && fs.statSync(fromRepoRoot).isFile()) {
    return fromRepoRoot;
  }
  throw new ConformanceCliUsageError(
    `Adapter module not found at "${adapterPath}" (checked "${fromCwd}" and "${fromRepoRoot}").`
  );
}

export async function loadAdapterTargets(
  options: Pick<ConformanceCliOptions, 'adapterPath' | 'exportName' | 'mode'>,
  cwd: string = process.cwd(),
  repoRoot: string = REPO_ROOT
): Promise<readonly ConformanceTarget[]> {
  if (options.adapterPath === null) {
    const marketplace = await import('@ee/lib/integrations/marketplace');
    const builtInMap: Record<ConcreteConformanceMode, () => MarketplaceProviderRegistration> = {
      procurement: () => marketplace.createProcurementFixtureProvider(),
      consumption: () => marketplace.createConsumptionFixtureProvider(),
      combined: () => marketplace.createCombinedFixtureProvider(),
    };
    const selectedModes: readonly ConcreteConformanceMode[] =
      options.mode === 'all' ? CONCRETE_CONFORMANCE_MODES : [options.mode];
    return selectedModes.map((m) => ({ modeLabel: m, provider: builtInMap[m]() }));
  }

  const resolvedFile = resolveAdapterFilePath(options.adapterPath, cwd, repoRoot);
  // Pass the absolute filesystem path directly (not a file:// URL) so vite-node
  // and Vitest transform TypeScript and `@ee/*` aliases inside external adapters.
  const imported = (await import(/* @vite-ignore */ resolvedFile)) as Record<string, unknown>;
  return resolveRegistrationsFromModule(imported, {
    mode: options.mode,
    exportName: options.exportName,
    sourceLabel: options.adapterPath,
  });
}

export function resolveAdminPassword(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string = REPO_ROOT
): string {
  const envPassword = env.DB_PASSWORD_ADMIN;
  if (envPassword && envPassword.trim().length > 0) {
    const trimmed = envPassword.trim();
    const looksLikePath = trimmed.startsWith('/') || trimmed.endsWith('.txt');
    if (!looksLikePath) {
      return trimmed;
    }
    const candidates = [
      trimmed,
      path.join(repoRoot, 'secrets', path.basename(trimmed)),
    ];
    for (const candidate of candidates) {
      try {
        const value = fs.readFileSync(candidate, 'utf8').trim();
        if (value.length > 0) {
          return value;
        }
      } catch {
        // Fall through to next candidate.
      }
    }
    return trimmed;
  }

  const secretPath = path.join(repoRoot, 'secrets/postgres_password');
  try {
    const fileValue = fs.readFileSync(secretPath, 'utf8').trim();
    if (fileValue.length > 0) {
      return fileValue;
    }
  } catch {
    // Fall through to default local password.
  }

  return 'postpass123';
}

function buildMergedCeEeMigrationsDir(repoRoot: string = REPO_ROOT): string {
  // Place temporary merged migrations under `server/` (not `/tmp`) so historical
  // migrations resolve `pg-boss` and relative helper utilities cleanly.
  const tempDir = fs.mkdtempSync(
    path.join(repoRoot, 'server/.ee-marketplace-conformance-migrations-')
  );
  const ceDir = path.join(repoRoot, 'server/migrations');
  const eeDir = path.join(repoRoot, 'ee/server/migrations');

  fs.cpSync(ceDir, tempDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== '__tests__',
  });
  for (const entry of fs.readdirSync(eeDir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const src = path.join(eeDir, entry.name);
    const dst = path.join(tempDir, entry.name);
    fs.cpSync(src, dst, { recursive: true, force: true });
  }
  return tempDir;
}

async function seedIsolatedTenant(conn: Knex, label: string): Promise<string> {
  const tenantId = randomUUID();
  const now = new Date().toISOString();
  const shortId = tenantId.slice(0, 8);
  await tenantDb(conn, tenantId).table('tenants').insert({
    tenant: tenantId,
    client_name: label,
    phone_number: '555-0100',
    email: `conformance-${shortId}@example.invalid`,
    created_at: now,
    updated_at: now,
    payment_platform_id: `conformance-platform-${shortId}`,
    payment_method_id: `conformance-method-${shortId}`,
    auth_service_id: `conformance-auth-${shortId}`,
    plan: 'pro',
    product_code: 'psa',
  });
  return tenantId;
}

export function formatConformanceReportText(report: ConformanceCliJsonReport): string {
  const lines: string[] = [];
  lines.push('Marketplace Adapter Conformance Report');
  lines.push(`  Adapter: ${report.adapter ?? '(built-in fixtures)'}`);
  lines.push(`  Mode:    ${report.mode}`);
  lines.push(
    `  Default registry clean: ${report.defaultRegistryClean ? 'PASS (0 registered providers)' : 'FAIL (mutated on import)'}`
  );
  lines.push('');

  for (const target of report.targets) {
    const headerStatus = target.passed ? 'PASS' : 'FAIL';
    lines.push(
      `[${headerStatus}] ${target.providerKey} (mode=${target.mode}, readerKinds=${target.readerKinds.join(',')})`
    );
    lines.push('  S2 Reader Conformance:');
    for (const check of target.readerChecks) {
      lines.push(`    [${check.passed ? 'PASS' : 'FAIL'}] ${check.name} — ${check.details}`);
    }
    lines.push('  S3 Coverage & Temporal Conformance:');
    for (const check of target.coverageTemporalChecks) {
      lines.push(`    [${check.passed ? 'PASS' : 'FAIL'}] ${check.name} — ${check.details}`);
    }
    lines.push('');
  }

  const totalChecks = report.targets.reduce(
    (sum, t) => sum + t.readerChecks.length + t.coverageTemporalChecks.length,
    0
  );
  const passedChecks = report.targets.reduce(
    (sum, t) =>
      sum +
      t.readerChecks.filter((c) => c.passed).length +
      t.coverageTemporalChecks.filter((c) => c.passed).length,
    0
  );

  lines.push(
    `Summary: ${report.passed ? 'PASSED' : 'FAILED'} (${passedChecks}/${totalChecks} checks passed across ${report.targets.length} target(s) in ${report.durationMs}ms)`
  );
  return lines.join('\n');
}

export async function executeConformanceCli(
  argv: readonly string[],
  io: {
    readonly stdout?: (text: string) => void;
    readonly stderr?: (text: string) => void;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Promise<number> {
  const writeStdout = io.stdout ?? ((text: string) => process.stdout.write(`${text}\n`));
  const writeStderr = io.stderr ?? ((text: string) => process.stderr.write(`${text}\n`));
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const startedAtMs = Date.now();

  let options: ConformanceCliOptions;
  try {
    options = parseConformanceCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(`Error: ${message}`);
    writeStderr('Run with --help for usage.');
    return 1;
  }

  if (options.help) {
    writeStdout(formatConformanceCliHelp());
    return 0;
  }

  // Keep stdout clean for machine-readable `--json` output by routing incidental
  // console.log/info/warn lines (such as Knex/migration notices) to stderr while running.
  const originalConsoleLog = console.log;
  const originalConsoleInfo = console.info;
  if (options.json) {
    const routeToStderr = (...args: unknown[]) => {
      writeStderr(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
    };
    console.log = routeToStderr;
    console.info = routeToStderr;
  }

  try {
    const marketplace = await import('@ee/lib/integrations/marketplace');

    let targets: readonly ConformanceTarget[];
    try {
      targets = await loadAdapterTargets(options, cwd, REPO_ROOT);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.json) {
        const failureReport: ConformanceCliJsonReport = {
          passed: false,
          mode: options.mode,
          adapter: options.adapterPath,
          defaultRegistryClean: marketplace.defaultMarketplaceProviderRegistry.listProviders().length === 0,
          durationMs: Date.now() - startedAtMs,
          targets: [],
          error: message,
        };
        writeStdout(JSON.stringify(failureReport, null, 2));
      } else {
        writeStderr(`Error loading adapter: ${message}`);
      }
      return 1;
    }

    const defaultRegistryClean =
      marketplace.defaultMarketplaceProviderRegistry.listProviders().length === 0;

    const dbHost = env.DB_HOST || '127.0.0.1';
    const dbPort = Number.parseInt(env.DB_PORT || env.TEST_DB_PORT || '5432', 10);
    const adminUser = env.DB_USER_ADMIN || 'postgres';
    const adminPassword = resolveAdminPassword(env, REPO_ROOT);
    const databaseName = `marketplace_conformance_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

    let mergedMigrationsDir: string | null = null;
    let adminConn: Knex | null = null;
    let dbConn: Knex | null = null;
    let databaseCreated = false;

    try {
      mergedMigrationsDir = buildMergedCeEeMigrationsDir(REPO_ROOT);
      adminConn = knex({
        client: 'pg',
        connection: {
          host: dbHost,
          port: dbPort,
          user: adminUser,
          password: adminPassword,
          database: 'postgres',
        },
        pool: { min: 0, max: 2 },
      });

      await adminConn.raw('CREATE DATABASE ??', [databaseName]);
      databaseCreated = true;

      dbConn = knex({
        client: 'pg',
        connection: {
          host: dbHost,
          port: dbPort,
          user: adminUser,
          password: adminPassword,
          database: databaseName,
        },
        migrations: {
          directory: mergedMigrationsDir,
        },
        pool: { min: 0, max: 5 },
      });

      const migrationLogs: string[] = [];
      const prevConsoleLog = console.log;
      const prevConsoleInfo = console.info;
      const prevConsoleWarn = console.warn;
      const captureLog = (...args: unknown[]) => {
        migrationLogs.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
      };
      console.log = captureLog;
      console.info = captureLog;
      console.warn = captureLog;
      try {
        await dbConn.migrate.latest();
      } catch (migrationError) {
        if (migrationLogs.length > 0 && !options.json) {
          writeStderr(migrationLogs.slice(-30).join('\n'));
        }
        throw migrationError;
      } finally {
        console.log = prevConsoleLog;
        console.info = prevConsoleInfo;
        console.warn = prevConsoleWarn;
      }

      const tenantA = await seedIsolatedTenant(dbConn, 'Conformance Tenant A');
      const tenantB = await seedIsolatedTenant(dbConn, 'Conformance Tenant B');

      const summaries: ConformanceSuiteRunSummary[] = [];
      for (const target of targets) {
        const readerReport = await marketplace.runMarketplaceReaderConformance({
          conn: dbConn,
          tenantA,
          tenantB,
          provider: target.provider,
          pageSize: options.pageSize,
          throwOnFailure: false,
        });

        const coverageReport = await marketplace.runMarketplaceCoverageTemporalConformance({
          conn: dbConn,
          tenant: tenantA,
          provider: target.provider,
          pageSize: options.pageSize,
          throwOnFailure: false,
        });

        summaries.push({
          mode: target.modeLabel,
          providerKey: target.provider.providerKey,
          readerKinds: target.provider.readerKinds,
          passed: readerReport.passed && coverageReport.passed,
          readerChecks: readerReport.checks,
          coverageTemporalChecks: coverageReport.checks,
        });
      }

      const allPassed = defaultRegistryClean && summaries.every((s) => s.passed);
      const report: ConformanceCliJsonReport = {
        passed: allPassed,
        mode: options.mode,
        adapter: options.adapterPath,
        defaultRegistryClean,
        durationMs: Date.now() - startedAtMs,
        targets: summaries,
      };

      if (options.json) {
        writeStdout(JSON.stringify(report, null, 2));
      } else {
        writeStdout(formatConformanceReportText(report));
      }

      return allPassed ? 0 : 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (options.json) {
        const failureReport: ConformanceCliJsonReport = {
          passed: false,
          mode: options.mode,
          adapter: options.adapterPath,
          defaultRegistryClean,
          durationMs: Date.now() - startedAtMs,
          targets: [],
          error: message,
        };
        writeStdout(JSON.stringify(failureReport, null, 2));
      } else {
        writeStderr(`Conformance runner error: ${message}`);
      }
      return 1;
    } finally {
      if (dbConn) {
        await dbConn.destroy().catch(() => undefined);
      }
      if (databaseCreated && adminConn) {
        try {
          await adminConn.raw(
            'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()',
            [databaseName]
          );
          await adminConn.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
        } catch {
          // Best-effort teardown so cleanup errors don't mask conformance results.
        }
      }
      if (adminConn) {
        await adminConn.destroy().catch(() => undefined);
      }
      if (mergedMigrationsDir && fs.existsSync(mergedMigrationsDir)) {
        fs.rmSync(mergedMigrationsDir, { recursive: true, force: true });
      }
    }
  } finally {
    console.log = originalConsoleLog;
    console.info = originalConsoleInfo;
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href ||
    path.basename(process.argv[1]).startsWith('vite-node'));

if (invokedDirectly) {
  executeConformanceCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error) => {
      process.stderr.write(
        `Fatal conformance runner error: ${error instanceof Error ? error.message : String(error)}\n`
      );
      process.exit(1);
    });
}
