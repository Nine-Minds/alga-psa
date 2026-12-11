/**
 * Where a pull puts its bytes when it runs as a job: object storage, as
 * ordered, bounded part objects (FR22).
 *
 * The mirror image of `migrationSourceFiles.ts`, which brings a job's sources
 * back out again. One object per batch group rather than one per feed, because
 * object storage cannot append: a feed that arrives over four hours would
 * otherwise be rewritten whole on every retry, and a large one would pass the
 * storage file limit. A part is a standalone file — an OData envelope or a CSV
 * with its header — so it is readable on its own, and `migration_prepare`
 * assembles the series into the single file the connector expects.
 *
 * Nothing but the open part is in memory (NFR1): a part is flushed as soon as
 * it reaches its size bound, and the records behind it are dropped.
 */
import { Readable } from 'node:stream';
import type { Knex } from 'knex';
import logger from '@alga-psa/core/logger';
import { StorageService } from '@alga-psa/storage/StorageService';
import { deleteMigrationSourceObject, migrationPullPartMetadata } from './migrationSourceObjects';
import {
  PULL_PART_BYTES,
  pullPartName,
  serializePullPart,
  type PullFeedDescriptor,
  type PullFeedStored,
  type PullFeedWriteResult,
  type PullFeedWriter,
  type PullSink,
} from '@alga-psa/migration-sources';
import type { MigrationPullStoredPart } from './types';

/**
 * One stored part, as the job row records it and assembly reads it back. The
 * shape is declared in `./types` so the browser can read a job's pull progress
 * without this module, which reaches object storage.
 */
export type StoredPullPart = MigrationPullStoredPart;

const PART_MIME = 'application/octet-stream';

export interface PullStorageSinkOptions {
  tenant: string;
  /** Owner of the stored objects, as every uploaded source has one. */
  userId: string;
  migrationJobId: string;
  /** Parts stored by an earlier attempt; never stored again (FR24). */
  existing?: readonly StoredPullPart[];
  partBytes?: number;
  /**
   * Called with the whole series the moment it changes, before the puller is
   * told the part flushed. It is how the job row comes to name a part object in
   * the same update that moves the checkpoint past it; the sink itself never
   * writes a row.
   */
  onPartsChanged?: (parts: readonly StoredPullPart[]) => void;
  /** Needed by the real store to remove an object without a document event. */
  knex?: Knex;
  /** Injected for tests; the default is the real object store. */
  store?: PullPartStore;
}

/** What a part object is stored and removed with, so a test can stand in. */
export interface PullPartStore {
  put(
    name: string,
    body: Buffer,
    context: { tenant: string; userId: string; migrationJobId: string },
    tag: { feed: string; fileName: string; part: number },
  ): Promise<{ fileId: string }>;
  remove(fileId: string, context: { tenant: string; userId: string }): Promise<void>;
}

/**
 * The real store. A part is tagged with its job and part number so an object
 * stored by an attempt that died before recording it can still be found and
 * removed, and it is deleted the way the retention sweep deletes a source file:
 * provider plus file store, never `StorageService.deleteFile`, because a part
 * is not a document and must publish no document event (FR22).
 */
function storageBackedStore(knex: Knex | undefined): PullPartStore {
  const required = (): Knex => {
    if (!knex) throw new Error('A pull storage sink needs a database handle to remove a stored part');
    return knex;
  };
  return {
    async put(name, body, { tenant, userId, migrationJobId }, tag) {
      const stored = await StorageService.uploadStream(tenant, Readable.from(body), name, {
        mime_type: PART_MIME,
        uploaded_by_id: userId,
        size: body.byteLength,
        origin: 'system-artifact',
        metadata: migrationPullPartMetadata({ migrationJobId, ...tag }),
      });
      return { fileId: stored.file_id };
    },
    async remove(fileId, { userId }) {
      await deleteMigrationSourceObject(required(), fileId, userId);
    },
  };
}

export class PullStorageSink implements PullSink {
  private readonly options: PullStorageSinkOptions;
  private readonly store: PullPartStore;
  private readonly parts: StoredPullPart[];

  constructor(options: PullStorageSinkOptions) {
    this.options = options;
    this.store = options.store ?? storageBackedStore(options.knex);
    this.parts = [...(options.existing ?? [])];
  }

  /** Tell the owner of the job row what the series is now. */
  private changed(): void {
    this.options.onPartsChanged?.(this.storedParts());
  }

  /** Every part this job has stored, in feed and part order. */
  storedParts(): StoredPullPart[] {
    return [...this.parts].sort((left, right) => (
      left.fileName === right.fileName ? left.part - right.part : left.fileName.localeCompare(right.fileName)
    ));
  }

  async openFeed(feed: PullFeedDescriptor, firstPart: number): Promise<PullFeedWriter> {
    return new StoragePullFeedWriter(
      feed,
      firstPart,
      this.options.partBytes ?? PULL_PART_BYTES,
      async (part, body) => {
        const name = pullPartName(feed.fileName, part);
        // A retried part replaces the record of the old object rather than
        // adding a second one under the same name; the superseded object is
        // removed so a resumed pull leaves nothing orphaned.
        const superseded = this.parts.find((candidate) => candidate.fileName === feed.fileName && candidate.part === part);
        const { fileId } = await this.store.put(name, body, this.options, {
          feed: feed.feed, fileName: feed.fileName, part,
        });
        if (superseded) {
          await this.store.remove(superseded.fileId, this.options).catch((error: unknown) => {
            logger.warn('[migration_pull] could not remove a superseded part', {
              tenant: this.options.tenant, migrationJobId: this.options.migrationJobId, name, error,
            });
          });
          this.parts.splice(this.parts.indexOf(superseded), 1);
        }
        return { fileId };
      },
      (stored) => {
        this.parts.push(stored);
        // Before the writer returns, so the checkpoint the puller saves next
        // cannot reach the row without this part beside it.
        this.changed();
      },
    );
  }

  /**
   * Remove every stored part. A cancelled pull leaves nothing behind (FR28),
   * and a failure to remove one object must not stop the others going.
   */
  async discard(): Promise<void> {
    for (const part of [...this.parts]) {
      await this.store.remove(part.fileId, this.options).catch((error: unknown) => {
        logger.warn('[migration_pull] could not remove a stored part', {
          tenant: this.options.tenant, migrationJobId: this.options.migrationJobId, fileId: part.fileId, error,
        });
      });
      this.parts.splice(this.parts.indexOf(part), 1);
    }
    this.changed();
  }
}

class StoragePullFeedWriter implements PullFeedWriter {
  private readonly feed: PullFeedDescriptor;
  private readonly partBytes: number;
  private readonly put: (part: number, body: Buffer) => Promise<{ fileId: string }>;
  private readonly record: (part: StoredPullPart) => void;
  /** Where this writer began; above one means earlier parts already exist. */
  private readonly firstPart: number;
  private part: number;
  private buffered: Record<string, unknown>[] = [];
  private bufferedBytes = 0;
  private parts = 0;
  private stored = 0;
  private bytes = 0;

  constructor(
    feed: PullFeedDescriptor,
    firstPart: number,
    partBytes: number,
    put: (part: number, body: Buffer) => Promise<{ fileId: string }>,
    record: (part: StoredPullPart) => void,
  ) {
    this.feed = feed;
    this.firstPart = firstPart;
    this.part = firstPart;
    this.partBytes = partBytes;
    this.put = put;
    this.record = record;
  }

  async write(records: readonly Record<string, unknown>[]): Promise<PullFeedWriteResult> {
    this.buffered.push(...records);
    // An estimate, not the serialized length: it decides when to flush, and
    // measuring it exactly would mean serializing every batch twice.
    this.bufferedBytes += Buffer.byteLength(JSON.stringify(records), 'utf8');
    if (this.bufferedBytes < this.partBytes) {
      // Buffered, not stored: reported so the job row's received count — and
      // the idle watch that reads it — move with the source, not with the
      // part boundary.
      return { flushedPart: null, storedRecords: this.stored, bufferedRecords: this.buffered.length };
    }
    return { flushedPart: await this.flush(), storedRecords: this.stored, bufferedRecords: 0 };
  }

  async close(): Promise<PullFeedStored> {
    // An empty feed is still a file the connector can read; a missing one would
    // be reported as a missing feed. A resumed feed already has its earlier
    // parts, so an attempt that found nothing left to copy writes no empty
    // tail part — assembly would only concatenate a blank line.
    if (this.buffered.length > 0 || (this.parts === 0 && this.firstPart === 1)) await this.flush();
    return {
      feed: this.feed.feed,
      fileName: this.feed.fileName,
      parts: this.parts,
      records: this.stored,
      bytes: this.bytes,
    };
  }

  private async flush(): Promise<number> {
    const records = this.buffered;
    const body = Buffer.from(serializePullPart(this.feed, records, this.part), 'utf8');
    // Dropped before the upload is awaited: the batch is in `body` now, and
    // holding the parsed records as well would double the open part's memory.
    this.buffered = [];
    this.bufferedBytes = 0;
    const { fileId } = await this.put(this.part, body);
    this.record({
      feed: this.feed.feed,
      fileName: this.feed.fileName,
      part: this.part,
      fileId,
      records: records.length,
      bytes: body.byteLength,
    });
    const flushed = this.part;
    this.stored += records.length;
    this.bytes += body.byteLength;
    this.parts += 1;
    this.part += 1;
    return flushed;
  }
}
