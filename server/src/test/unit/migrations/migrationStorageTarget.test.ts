/**
 * A prepare host says which file store it looked in, and the EE stack hands the
 * Temporal worker the store the web pods use.
 *
 * `migration_prepare` runs wherever it was claimed — a web pod in CE, the
 * Temporal worker in EE — and `@alga-psa/storage` resolves its provider from
 * that process's own environment. A host that was never given the server's
 * storage configuration reads an empty local directory inside its own
 * container, which is indistinguishable from "the operator's upload was
 * deleted" unless the failure names the store. The worker is a separate
 * deployment, so its environment has to be given the provider and the volume
 * explicitly.
 */
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// Set before the first getStorageConfig() call: the config is built once and cached.
process.env.STORAGE_DEFAULT_PROVIDER = 'local';
process.env.STORAGE_LOCAL_BASE_PATH = '/srv/alga-storage-target-test';

const hoisted = vi.hoisted(() => ({ getFileReadStream: vi.fn() }));

vi.mock('@alga-psa/storage/StorageService', () => ({
  StorageService: class {
    getFileReadStream = hoisted.getFileReadStream;
  },
}));

const { downloadMigrationSources } = await import('@alga-psa/jobs/lib/migrations/migrationSourceFiles');
const { describeStorageTarget, storageTargetDetails } = await import('@alga-psa/jobs/lib/migrations/storageTarget');

const repoRoot = resolve(__dirname, '../../../../..');
const compose = readFileSync(resolve(repoRoot, 'docker-compose.ee.yaml'), 'utf8');

/** The lines of one compose service, up to the next two-space-indented key. */
function serviceBlock(name: string): string {
  const lines = compose.split('\n');
  const start = lines.findIndex((line) => line === `  ${name}:`);
  expect(start).toBeGreaterThan(-1);
  let end = start + 1;
  while (end < lines.length && !/^ {2}\S/.test(lines[end])) end += 1;
  return lines.slice(start, end).join('\n');
}

describe('a storage failure in prepare names the store the host looked in', () => {
  it('names the provider for the operator and the path only for the log', async () => {
    // `migration_jobs.error` is rendered verbatim under "Failure details" to any
    // tenant user with import_export:manage, so the deployment's own paths and
    // bucket names stay out of it.
    expect(await describeStorageTarget()).toBe('provider=local');
    expect(await storageTargetDetails()).toBe('provider=local basePath=/srv/alga-storage-target-test');
  });

  it('carries the store into the source_missing failure, not just "no longer available"', async () => {
    hoisted.getFileReadStream.mockRejectedValue(new Error('File not found'));
    const directory = await mkdtemp(join(tmpdir(), 'amp-storage-target-'));
    const logged: unknown[] = [];
    const logger = (await import('@alga-psa/core/logger')).default;
    const spy = vi.spyOn(logger, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args);
      return undefined as never;
    });

    const error = await downloadMigrationSources(
      [{ fileId: 'file-1', name: 'companies.csv' }],
      directory,
    ).then(() => null, (thrown: unknown) => thrown as Error & { code?: string });

    expect(error?.code).toBe('source_missing');
    expect(error?.message).toContain('provider=local');
    expect(error?.message).toContain('File not found');
    // Which local directory it was is diagnosable, from the host's log.
    expect(error?.message).not.toContain('/srv/alga-storage-target-test');
    expect(JSON.stringify(logged)).toContain('/srv/alga-storage-target-test');
    spy.mockRestore();
  });
});

describe('docker-compose.ee.yaml gives temporal-worker the server\'s file store', () => {
  const worker = serviceBlock('temporal-worker');

  it('sets the provider and the edition the provider factory checks', () => {
    expect(worker).toMatch(/^\s+- STORAGE_DEFAULT_PROVIDER=\$\{STORAGE_DEFAULT_PROVIDER:-local\}$/m);
    expect(worker).toMatch(/^\s+- EDITION=\$\{EDITION:-enterprise\}$/m);
  });

  it('reads the local provider from the same base path as the server', () => {
    const basePath = (block: string) =>
      /STORAGE_LOCAL_BASE_PATH[=:]\s*\$\{STORAGE_LOCAL_BASE_PATH:-([^}]+)\}/.exec(block)?.[1];
    expect(basePath(worker)).toBe(basePath(serviceBlock('server')));
    expect(basePath(worker)).toBe('/data/files');
  });

  it('mounts the shared files volume, so an uploaded source is readable there', () => {
    expect(worker).toMatch(/^\s+- files_data:\/data\/files$/m);
  });
});
