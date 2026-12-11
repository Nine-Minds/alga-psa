/**
 * Staging a package it did not validate itself (FR9a, F018, F034).
 *
 * `migration_prepare` validates in a worker thread, so staging is handed the
 * result instead of scanning the package again. The whole safety of that rests
 * on one check: the stored package must still hash to the digest the result was
 * produced from. A real package on disk is used here, with the database stubbed
 * out, so what is under test is the refusal and the absence of a second
 * validation — not the inserts.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildSamplePackage, validateAmpPackage } from '@alga-psa/migration-sdk';
import { MigrationStager, PackageChecksumMismatchError } from '@/lib/migrations/MigrationStager';
import { packageDigest } from '@alga-psa/jobs/lib/migrations/packageFile';

const STAGING_REACHED = new Error('staging transaction reached');

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => ({}), update: async () => 1, delete: async () => 1 }) }) }),
  withTransaction: async () => { throw STAGING_REACHED; },
}));

let directory: string;
let packagePath: string;

describe('staging a validated package', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'amp-trusted-'));
    packagePath = join(directory, 'package.amp');
    buildSamplePackage(packagePath);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('refuses a validation result whose checksum does not match the stored package', async () => {
    const stager = new MigrationStager({} as never, 'tenant-1');
    const validation = validateAmpPackage(packagePath);

    await expect(stager.stage('job-1', packagePath, {
      validation,
      packageSha256: '0'.repeat(64),
    })).rejects.toBeInstanceOf(PackageChecksumMismatchError);
  });

  it('stages without validating again when the checksum matches', async () => {
    const stager = new MigrationStager({} as never, 'tenant-1');
    const validation = validateAmpPackage(packagePath);
    const sha256 = await packageDigest(packagePath);
    const validator = await import('@alga-psa/migration-sdk');
    const spy = vi.spyOn(validator, 'validateAmpPackage');

    // Reaching the staging transaction is the proof: the trusted result was
    // accepted, and the package was never scanned a second time.
    await expect(stager.stage('job-1', packagePath, { validation, packageSha256: sha256 }))
      .rejects.toBe(STAGING_REACHED);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('refuses after the stored package changes under a valid-looking result', async () => {
    const stager = new MigrationStager({} as never, 'tenant-1');
    const validation = validateAmpPackage(packagePath);
    const sha256 = await packageDigest(packagePath);
    const tampered = join(directory, 'tampered.amp');
    buildSamplePackage(tampered);
    await writeFile(tampered, Buffer.concat([Buffer.from('PK'), Buffer.from('not a package')]));

    await expect(stager.stage('job-1', tampered, { validation, packageSha256: sha256 }))
      .rejects.toBeInstanceOf(PackageChecksumMismatchError);
  });
});
