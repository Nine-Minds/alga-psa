import { AMP_CLI_EXIT_CODES } from '@alga-psa/migration-spec';
import {
  AmpSqliteReader,
  buildSamplePackage,
  validateAmpPackage,
} from '@alga-psa/migration-sdk';
import {
  MSPMANAGER_DEFAULT_BASE_URL,
  mspManagerAuthFromEnv,
  promptMspManagerAuth,
  pullMspManagerFeeds,
} from './mspmanagerPull';
import {
  promptSnipeItToken,
  pullSnipeItFeedsCli,
  snipeItTokenFromEnv,
} from './snipeitPull';

const USAGE = `alga-migrate — Alga Migration Package (AMP) tooling

Usage:
  alga-migrate validate <package.amp>        Validate a package; exit 0 when valid, 2 when not.
  alga-migrate inspect <package.amp>         Print manifest, tables, and row counts as JSON.
  alga-migrate csv <convert-config.json>     Convert CSV/XLSX files into an AMP package.
  alga-migrate package check <package.amp>   Validate and summarize a package.
  alga-migrate package sample <out.amp>      Write the canonical AMP sample package.
  alga-migrate mspmanager pull <out-dir>     Download N-able MSP Manager feeds into a directory.
  alga-migrate snipeit pull <out-dir>        Download Snipe-IT API feeds into a directory.

mspmanager pull options:
  --base-url <url>   OData service root (default ${MSPMANAGER_DEFAULT_BASE_URL}).
  --page-size <n>    Records per request: 10, 20 or 30 (default 30).

snipeit pull options:
  --base-url <url>   Snipe-IT instance URL (required, e.g. https://snipeit.example.com).
  --page-size <n>    Records per request: 1..500 (default 500).

  Snipe-IT credentials come from SNIPEIT_API_TOKEN or a masked prompt. They are
  never written to disk, to the dump directory, or to this output. Every request
  is a read-only GET.

  Credentials come from MSPMANAGER_API_KEY, or MSPMANAGER_USERNAME with
  MSPMANAGER_PASSWORD, and are prompted for when neither is set. They are never
  written to disk, to the dump directory, or to this output. Every request is a
  read-only GET.

Exit codes: 0 ok, 2 invalid package, 3 I/O or conversion failure, 64 usage error.

The CLI never connects to a database and cannot mutate an Alga tenant.`;

function usageError(message: string): never {
  process.stderr.write(`${message}\n\n${USAGE}\n`);
  process.exit(AMP_CLI_EXIT_CODES.usage);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function runValidate(file: string): never {
  const result = validateAmpPackage(file);
  printJson(result);
  process.exit(result.valid ? AMP_CLI_EXIT_CODES.ok : AMP_CLI_EXIT_CODES.invalidPackage);
}

function runInspect(file: string): never {
  let reader: AmpSqliteReader;
  try {
    reader = new AmpSqliteReader(file);
  } catch (error) {
    process.stderr.write(`Cannot open package: ${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.ioError);
  }
  try {
    const tables = reader.tableNames();
    const manifests = reader.manifestRows();
    const rowCounts: Record<string, number> = {};
    for (const table of tables) {
      try {
        rowCounts[table] = reader.rowCount(table as Parameters<typeof reader.rowCount>[0]);
      } catch {
        // Non-allowlisted tables are reported by name only; validate flags them.
      }
    }
    printJson({
      manifest: manifests[0] ?? null,
      manifestRowCount: manifests.length,
      tables,
      rowCounts,
    });
    process.exit(AMP_CLI_EXIT_CODES.ok);
  } finally {
    reader.close();
  }
}

async function runCsv(configPath: string): Promise<never> {
  interface CsvConnectorModule {
    convertSpreadsheetsToAmp: (configPath: string) => Promise<unknown>;
  }
  let convertModule: CsvConnectorModule;
  const csvConnectorSpecifier = '@alga-psa/migration-connectors/csv';
  try {
    convertModule = (await import(csvConnectorSpecifier)) as CsvConnectorModule;
  } catch (error) {
    process.stderr.write(
      `CSV conversion requires @alga-psa/migration-connectors: ${(error as Error).message}\n`
    );
    process.exit(AMP_CLI_EXIT_CODES.ioError);
  }
  try {
    const result = await convertModule.convertSpreadsheetsToAmp(configPath);
    printJson(result);
    process.exit(AMP_CLI_EXIT_CODES.ok);
  } catch (error) {
    process.stderr.write(`Conversion failed: ${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.ioError);
  }
}

function runPackageCheck(file: string): never {
  const result = validateAmpPackage(file);
  printJson({
    valid: result.valid,
    packageId: result.manifest?.package_id ?? null,
    formatVersion: result.manifest?.format_version ?? null,
    producer: result.manifest
      ? `${result.manifest.producer_name}@${result.manifest.producer_version}`
      : null,
    sourceSystem: result.manifest?.source_system ?? null,
    rowCounts: result.rowCounts,
    diagnosticCount: result.diagnostics.length,
    diagnostics: result.diagnostics,
  });
  process.exit(result.valid ? AMP_CLI_EXIT_CODES.ok : AMP_CLI_EXIT_CODES.invalidPackage);
}

function runPackageSample(outFile: string): never {
  try {
    const manifest = buildSamplePackage(outFile);
    printJson({ written: outFile, manifest });
    process.exit(AMP_CLI_EXIT_CODES.ok);
  } catch (error) {
    process.stderr.write(`Could not write sample package: ${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.ioError);
  }
}

/**
 * Download the MSP Manager feeds the `mspmanager-odata` connector reads. The
 * credential is resolved here and passed straight to the request header; it is
 * never printed, and nothing but the records is written to `outDir`.
 */
async function runMspManagerPull(outDir: string, flags: string[]): Promise<never> {
  let baseUrl: string | undefined;
  let pageSize: number | undefined;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    const value = flags[index + 1];
    if (flag === '--base-url') {
      if (!value) usageError('--base-url requires a URL.');
      baseUrl = value;
      index += 1;
    } else if (flag === '--page-size') {
      if (!value || !/^\d+$/.test(value)) usageError('--page-size requires a whole number.');
      pageSize = Number(value);
      index += 1;
    } else {
      usageError(`Unknown mspmanager pull option "${flag}".`);
    }
  }

  let auth;
  try {
    auth = mspManagerAuthFromEnv() ?? (await promptMspManagerAuth());
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.usage);
  }

  try {
    const result = await pullMspManagerFeeds({
      outDir,
      baseUrl,
      pageSize,
      auth,
      log: (message) => process.stderr.write(`${message}\n`),
    });
    printJson(result);
    process.exit(AMP_CLI_EXIT_CODES.ok);
  } catch (error) {
    process.stderr.write(`MSP Manager pull failed: ${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.ioError);
  }
}

async function runSnipeItPull(outDir: string, flags: string[]): Promise<never> {
  let baseUrl: string | undefined;
  let pageSize: number | undefined;
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    const value = flags[index + 1];
    if (flag === '--base-url') {
      if (!value) usageError('--base-url requires a URL.');
      baseUrl = value;
      index += 1;
    } else if (flag === '--page-size') {
      if (!value || !/^\d+$/.test(value)) usageError('--page-size requires a whole number.');
      pageSize = Number(value);
      index += 1;
    } else {
      usageError(`Unknown snipeit pull option "${flag}".`);
    }
  }
  if (!baseUrl) {
    usageError('snipeit pull requires --base-url <url>.');
  }

  let apiToken: string;
  try {
    apiToken = snipeItTokenFromEnv() ?? (await promptSnipeItToken());
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.usage);
  }

  try {
    const result = await pullSnipeItFeedsCli({
      outDir,
      baseUrl,
      apiToken,
      pageSize,
      log: (message) => process.stderr.write(`${message}\n`),
    });
    printJson(result);
    process.exit(AMP_CLI_EXIT_CODES.ok);
  } catch (error) {
    process.stderr.write(`Snipe-IT pull failed: ${(error as Error).message}\n`);
    process.exit(AMP_CLI_EXIT_CODES.ioError);
  }
}

export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'validate': {
      const [file] = rest;
      if (!file) usageError('validate requires a package file.');
      runValidate(file);
      break;
    }
    case 'inspect': {
      const [file] = rest;
      if (!file) usageError('inspect requires a package file.');
      runInspect(file);
      break;
    }
    case 'csv': {
      const [configPath] = rest;
      if (!configPath) usageError('csv requires a conversion config file.');
      await runCsv(configPath);
      break;
    }
    case 'package': {
      const [subcommand, file] = rest;
      if (subcommand === 'check') {
        if (!file) usageError('package check requires a package file.');
        runPackageCheck(file);
      } else if (subcommand === 'sample') {
        if (!file) usageError('package sample requires an output file.');
        runPackageSample(file);
      } else {
        usageError(`Unknown package subcommand "${subcommand ?? ''}".`);
      }
      break;
    }
    case 'mspmanager': {
      const [subcommand, outDir, ...flags] = rest;
      if (subcommand !== 'pull') {
        usageError(`Unknown mspmanager subcommand "${subcommand ?? ''}".`);
      }
      if (!outDir) usageError('mspmanager pull requires an output directory.');
      await runMspManagerPull(outDir, flags);
      break;
    }
    case 'snipeit': {
      const [subcommand, outDir, ...flags] = rest;
      if (subcommand !== 'pull') {
        usageError(`Unknown snipeit subcommand "${subcommand ?? ''}".`);
      }
      if (!outDir) usageError('snipeit pull requires an output directory.');
      await runSnipeItPull(outDir, flags);
      break;
    }
    case '--help':
    case '-h':
    case 'help': {
      process.stdout.write(`${USAGE}\n`);
      process.exit(AMP_CLI_EXIT_CODES.ok);
      break;
    }
    default:
      usageError(`Unknown command "${command ?? ''}".`);
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(AMP_CLI_EXIT_CODES.ioError);
});
