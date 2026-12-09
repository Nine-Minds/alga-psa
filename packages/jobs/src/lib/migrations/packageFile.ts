import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import logger from '@alga-psa/core/logger';
import { StorageService } from '@alga-psa/storage/StorageService';
import { describeStorageTarget, storageTargetDetails } from './storageTarget';

/**
 * sha256 of a package on disk, read in chunks. This is the digest a job records
 * in `package_sha256`, and the one staging re-reads to prove that the bytes it
 * is about to stage are the bytes validation ran against.
 */
export async function packageDigest(packagePath: string): Promise<string> {
  const digest = createHash('sha256');
  await pipeline(createReadStream(packagePath), digest);
  return digest.digest('hex');
}

/**
 * Materialize an uploaded package from tenant storage into a sandboxed
 * temporary file so node:sqlite can open it read-only, and clean up
 * afterwards. The stored file is never modified.
 *
 * Streamed, not buffered: a package may be as large as the storage upload limit
 * allows, and no process's memory may grow with it (NFR2).
 */
export async function withPackageFile<T>(
  sourceFileId: string,
  work: (packagePath: string) => Promise<T>
): Promise<T> {
  let source;
  try {
    source = await new StorageService().getFileReadStream(sourceFileId);
  } catch (error) {
    // The provider travels with the failure, which a tenant user reads; where
    // it reads from stays in this host's log.
    logger.error('[migrations] could not download a stored package', {
      sourceFileId, store: await storageTargetDetails(), error,
    });
    throw new Error(`Stored migration package ${sourceFileId} could not be downloaded (${await describeStorageTarget()}): ${error instanceof Error ? error.message : String(error)}`);
  }
  const directory = await mkdtemp(join(tmpdir(), 'amp-package-'));
  const packagePath = join(directory, 'package.amp');
  try {
    await pipeline(source, createWriteStream(packagePath, { mode: 0o600 }));
    return await work(packagePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
