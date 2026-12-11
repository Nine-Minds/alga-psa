import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it } from 'vitest';
import { AmpPackageBuilder, AmpSqliteReader, sampleManifest, validateAmpPackage } from '@alga-psa/migration-sdk';
import { convertSpreadsheets } from '../src/csv/convert';

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'amp-diagnostics-mc3-'));
  directories.push(path);
  return path;
}
afterEach(async () => {
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

async function worker(task: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const thread = new Worker(new URL('../worker/conversionWorker.mjs', import.meta.url), {
      execArgv: ['--import', new URL('../worker/registerSourceLoader.mjs', import.meta.url).href],
      workerData: { task },
    });
    thread.once('error', reject);
    thread.once('message', resolve);
  });
}

it('keeps the true conversion count across the package and worker sample limits', async () => {
  const dir = await directory();
  const inputPath = join(dir, 'organizations.csv');
  const outputPath = join(dir, 'out.amp');
  // First row is imported; the other 1,200 have duplicate source identities.
  await writeFile(inputPath, 'source_record_id,name\n' + '1,Organization\n'.repeat(1201));
  const result = await convertSpreadsheets({ outputPath, namespace: 'counts', sourceSystem: 'csv',
    files: [{ entityType: 'organizations', path: inputPath, mapping: { source_record_id: 'source_record_id', name: 'name' } }],
  }, dir);
  expect(result.valid).toBe(true);
  expect(result.diagnostics).toHaveLength(500);
  expect(result.diagnosticCount).toBe(1200);
  const reader = new AmpSqliteReader(outputPath);
  try {
    expect(reader.allRows('package_diagnostics').find(row => row.code === 'CSV_DIAGNOSTICS_TRUNCATED')?.message)
      .toBe('701 further diagnostic(s) were truncated from this table.');
  } finally { reader.close(); }
  const message = await worker({ kind: 'spreadsheet', inputPath, outputPath, workDir: dir,
    namespace: 'counts', sourceSystem: 'csv', entityType: 'organizations' });
  expect(message.ok, JSON.stringify(message)).toBe(true);
  expect(message.result.conversionDiagnostics).toHaveLength(200);
  expect(message.result.conversionDiagnosticCount).toBe(1200);
}, 30_000);

it('counts value findings and SQL reference findings beyond the retained prefix', async () => {
  const dir = await directory();
  const packagePath = join(dir, 'invalid.amp');
  const builder = new AmpPackageBuilder(packagePath).begin(sampleManifest());
  try {
    builder.appendRows('organizations', Array.from({ length: 600 }, (_, i) => ({
      package_record_id: `org-${i}`, source_record_id: `${i}`, external_identifier_namespace: 'counts', name: '',
    })));
    builder.appendRows('contacts', Array.from({ length: 1200 }, (_, i) => ({
      package_record_id: `contact-${i}`, source_record_id: `${i}`, external_identifier_namespace: 'counts',
      first_name: 'Contact', organization_package_record_id: 'missing',
    })));
    builder.finalize();
  } finally { builder.abort(); }
  const validation = validateAmpPackage(packagePath);
  expect(validation.valid).toBe(false);
  expect(validation.diagnostics).toHaveLength(500);
  expect(validation.diagnosticCount).toBe(1800);
  const message = await worker({ kind: 'validate', packagePath });
  expect(message.ok).toBe(true);
  expect(message.result.validation.diagnostics).toHaveLength(200);
  expect(message.result.validation.diagnosticCount).toBe(1800);
}, 30_000);

it('preserves SQL reference totals when a connector throws its validation result', async () => {
  const dir = await directory();
  await cp(new URL('../fixtures/connectwise', import.meta.url), dir, { recursive: true });
  await writeFile(join(dir, 'ticket_notes.csv'),
    'SR_Detail_RecID,SR_Service_RecID,Contact_RecID,Detail_Notes,Internal_Flag,Date_Created_UTC\n' +
    Array.from({ length: 1200 }, (_, i) => `${i},missing,,Note,N,1/5/2026 9:35\n`).join(''));
  const message = await worker({ kind: 'connector', connector: 'connectwise-psa-csv', inputDir: dir,
    outputPath: join(dir, 'out.amp'), namespace: 'counts' });
  expect(message.ok).toBe(false);
  expect(message.failure.code, JSON.stringify(message.failure)).toBe('package_rejected');
  expect(message.failure.diagnostics).toHaveLength(200);
  expect(message.failure.diagnosticCount).toBe(1200);
}, 30_000);
