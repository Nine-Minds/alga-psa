import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTransaction } from '@alga-psa/db';
import { expect, it, vi } from 'vitest';
import * as sdk from '@alga-psa/migration-sdk';
import { haloPsaConnector } from '@alga-psa/migration-connectors';
import { MigrationStager } from '@alga-psa/jobs/lib/migrations/MigrationStager';
const reached = new Error('staging transaction reached');
vi.mock('@alga-psa/db', () => ({ withTransaction: vi.fn(async () => { throw reached; }), tenantDb: (trx: unknown) => trx }));
it('stages the local conversion result without repeating validation on the host', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amp-native-mc3-'));
  try {
    const path = join(directory, 'package.amp');
    sdk.buildSamplePackage(path);
    const validation = sdk.validateAmpPackage(path);
    const spy = vi.spyOn(sdk, 'validateAmpPackage');
    try {
      await expect(new MigrationStager({} as never, 'tenant').stage('job', path, validation)).rejects.toBe(reached);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('skips excluded rows and their entity counts even for an older, complete package', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amp-selection-mc9-'));
  try {
    const path = join(directory, 'complete.amp');
    sdk.buildSamplePackage(path);
    const inserted: Array<{ entity_type: string }> = [];
    const trx = {
      raw: vi.fn(), fn: { now: vi.fn() },
      table: (table: string) => ({
        where() { return this; },
        first: async () => ({ pull_options: { excludeRecordTypes: ['assets'] } }),
        delete: vi.fn(), update: vi.fn(),
        insert: (rows: any) => {
          if (['migration_staged_records', 'migration_job_entities'].includes(table)) inserted.push(...[rows].flat());
        },
      }),
    };
    vi.mocked(withTransaction).mockImplementationOnce(async (_db, work) => work(trx as never));
    const result = await new MigrationStager({} as never, 'tenant').stage('job', path);
    expect(result.validation.rowCounts.assets).toBeGreaterThan(0);
    expect(result.stagedCounts.assets).toBeUndefined();
    expect(inserted.some(row => row.entity_type === 'assets')).toBe(false);
    expect(inserted.some(row => row.entity_type === 'tickets')).toBe(true);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('leaves out HaloPSA prices and supplier offers with the products, from a complete package', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amp-selection-mc22-'));
  try {
    const outputPath = join(directory, 'complete.amp');
    await haloPsaConnector.produce({
      inputDir: join(__dirname, '../../../../../packages/migration-connectors/fixtures/halopsa'), outputPath, namespace: 'example', defaultCurrency: 'USD',
    });
    const staged = new Set<string>();
    const trx = {
      raw: vi.fn(), fn: { now: vi.fn() },
      table: (table: string) => ({
        where() { return this; },
        first: async () => ({ pull_options: { excludeRecordTypes: ['products'] } }),
        delete: vi.fn(), update: vi.fn(),
        insert: (rows: any) => {
          if (['migration_staged_records', 'migration_job_entities'].includes(table)) for (const row of [rows].flat()) staged.add(row.entity_type);
        },
      }),
    };
    vi.mocked(withTransaction).mockImplementationOnce(async (_db, work) => work(trx as never));
    const result = await new MigrationStager({} as never, 'tenant').stage('job', outputPath);
    expect(result.validation.rowCounts).toMatchObject({ products: 2, catalog_prices: 2, vendor_products: 2 });
    expect([...staged].filter(type => ['products', 'catalog_prices', 'vendor_products'].includes(type))).toEqual([]);
    expect([...staged]).toEqual(expect.arrayContaining(['tickets', 'contracts', 'assets']));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
