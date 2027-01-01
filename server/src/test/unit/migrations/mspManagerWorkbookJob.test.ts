/**
 * One MSP Manager workbook, through the background path.
 *
 * The Excel route out of N-able produces a single `.xlsx` holding every feed as
 * a worksheet, and the deleted `/api/migrations/spreadsheet` route accepted it
 * by storing that file under a fixed name. The job path has to accept the same
 * selection, so this covers both halves of it without a route: the file-set rule
 * that lets one non-feed workbook stand for eight feeds and names it
 * `workbook.xlsx`, and the conversion thread finding that workbook in the
 * directory the prepare job downloads into.
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MSP_MANAGER_REQUIRED_FEEDS,
  MSP_MANAGER_WORKBOOK_FILE,
  MspManagerUploadError,
  validateMspManagerFiles,
} from '@alga-psa/jobs/lib/migrations/mspManagerUpload';
import { ConversionWorkerError, runConversionTask } from '@alga-psa/jobs/lib/migrations/conversionWorker';

const FIXTURES = resolve(__dirname, '../../../../../packages/migration-connectors/fixtures/mspmanager');

/** The feeds as one workbook with generically named worksheets, as Excel saves them. */
async function writeWorkbook(directory: string, options: { omit?: string[] } = {}): Promise<void> {
  await mkdir(directory, { recursive: true });
  const workbook = new ExcelJS.Workbook();
  for (const [index, feed] of MSP_MANAGER_REQUIRED_FEEDS.entries()) {
    if (options.omit?.includes(feed)) continue;
    const payload = JSON.parse(await readFile(join(FIXTURES, `${feed}.json`), 'utf8')) as { value: Array<Record<string, unknown>> };
    const headers = [...new Set(payload.value.flatMap((row) => Object.keys(row)))];
    const sheet = workbook.addWorksheet(`Sheet${index + 1}`);
    sheet.addRow(headers);
    for (const row of payload.value) {
      sheet.addRow(headers.map((header) => {
        const value = row[header];
        return value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
      }));
    }
  }
  // The name the prepare job writes, not the uploaded one: an uploaded name
  // never becomes a path.
  await workbook.xlsx.writeFile(join(directory, MSP_MANAGER_WORKBOOK_FILE));
}

let workDir: string;

describe('one MSP Manager workbook as a migration job', () => {
  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'amp-workbook-job-'));
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('accepts a lone workbook of any name and stores it under the fixed one', () => {
    expect(validateMspManagerFiles([{ name: 'MSPManager-Export.xlsx', size: 4096 }]))
      .toEqual([{ name: MSP_MANAGER_WORKBOOK_FILE, size: 4096 }]);
    // Still one selection, still a workbook: the extension is what makes it one.
    expect(validateMspManagerFiles([{ name: 'mspmanagerdata1.XLSX', size: 10 }]))
      .toEqual([{ name: MSP_MANAGER_WORKBOOK_FILE, size: 10 }]);
    // A file named after a feed is that feed, so an incomplete set is still refused.
    expect(() => validateMspManagerFiles([{ name: 'Customers.xlsx', size: 10 }]))
      .toThrow(MspManagerUploadError);
    // And a workbook beside other files is not the single-workbook case.
    expect(() => validateMspManagerFiles([
      { name: 'MSPManager-Export.xlsx', size: 10 },
      { name: 'Customers.csv', size: 10 },
    ])).toThrow(MspManagerUploadError);
  });

  it('converts that workbook in the conversion thread', async () => {
    const directory = join(workDir, 'complete');
    await writeWorkbook(directory);
    const result = await runConversionTask({
      kind: 'connector',
      connector: 'mspmanager-odata',
      inputDir: directory,
      outputPath: join(directory, 'converted.amp'),
      namespace: 'upload:tenant-1:account:default',
    });
    expect(result.validation?.valid).toBe(true);
    expect(result.validation?.rowCounts).toMatchObject({
      organizations: 2, locations: 2, contacts: 2, assets: 2, tickets: 2, ticket_comments: 5,
    });
  }, 120_000);

  it('fails the job and names the feeds a workbook lacks', async () => {
    const directory = join(workDir, 'partial');
    await writeWorkbook(directory, { omit: ['Locations', 'AssetsView'] });
    const failure = await runConversionTask({
      kind: 'connector',
      connector: 'mspmanager-odata',
      inputDir: directory,
      outputPath: join(directory, 'converted.amp'),
      namespace: 'upload:tenant-1:account:default',
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ConversionWorkerError);
    expect((failure as ConversionWorkerError).code).toBe('conversion_failed');
    // The names reach the job's failure details, which is where the operator
    // reads them now that no request is waiting to answer with them.
    expect((failure as ConversionWorkerError).message).toContain('Locations');
    expect((failure as ConversionWorkerError).message).toContain('AssetsView');
  }, 120_000);
});
