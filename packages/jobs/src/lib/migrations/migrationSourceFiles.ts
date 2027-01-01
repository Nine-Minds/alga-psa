/**
 * Bringing a job's uploaded source files back out of object storage.
 *
 * `migration_prepare` needs the bytes on local disk: connectors read a
 * directory of files, and `node:sqlite` needs a real path. Every file is
 * streamed — nothing is held whole in memory, in either direction — and its
 * digest is computed in the same pass, because the generic-spreadsheet import
 * namespace is derived from the source hash and must stay stable across
 * retries.
 *
 * File names are never taken from the upload. The caller passes the canonical
 * name for each file (the connector's allowlisted basename, or a fixed name for
 * a single spreadsheet or package), so an uploaded name can never become a path.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import logger from '@alga-psa/core/logger';
import { StorageService } from '@alga-psa/storage/StorageService';
import { ConversionWorkerError } from './conversionWorker';
import { describeStorageTarget, storageTargetDetails } from './storageTarget';

export interface MigrationSourceRequest {
  fileId: string;
  /** Canonical, code-chosen name to write inside the directory. */
  name: string;
}

export interface DownloadedMigrationSource extends MigrationSourceRequest {
  path: string;
  size: number;
  /** sha256 of the stored bytes, computed while streaming. */
  sha256: string;
}

/**
 * Stream each requested file into `directory` and report where it landed.
 *
 * Throws `ConversionWorkerError('source_missing')` when a file the job names is
 * no longer in storage — the job can say so rather than failing as an
 * unreadable export. The message names the provider it looked in: a host that
 * was never given the server's storage configuration looks in the wrong one,
 * and that is indistinguishable from a deleted upload without it. Where that
 * provider reads from goes to the log rather than into the job row, which the
 * job detail shows to the tenant.
 */
export async function downloadMigrationSources(
  files: readonly MigrationSourceRequest[],
  directory: string,
): Promise<DownloadedMigrationSource[]> {
  const storage = new StorageService();
  const downloaded: DownloadedMigrationSource[] = [];
  for (const file of files) {
    const name = basename(file.name);
    const path = join(directory, name);
    let source;
    try {
      source = await storage.getFileReadStream(file.fileId);
    } catch (error) {
      logger.error('[migration_prepare] could not read a source file from storage', {
        fileId: file.fileId, store: await storageTargetDetails(), error,
      });
      throw new ConversionWorkerError('source_missing',
        `Migration source file ${file.fileId} could not be read from storage (${await describeStorageTarget()}): ${error instanceof Error ? error.message : String(error)}`);
    }
    const digest = createHash('sha256');
    let size = 0;
    source.on('data', (chunk: Buffer) => {
      size += chunk.length;
      digest.update(chunk);
    });
    await pipeline(source, createWriteStream(path, { mode: 0o600 }));
    downloaded.push({ ...file, name, path, size, sha256: digest.digest('hex') });
  }
  return downloaded;
}
