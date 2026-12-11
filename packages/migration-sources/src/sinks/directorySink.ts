/**
 * The sink the CLI pulls into: one assembled file per feed, in a directory, in
 * exactly the shape an operator's own export would have had (FR5).
 *
 * It streams. A feed is written as it arrives — the OData envelope's `value`
 * array is opened, records are appended, the array is closed — so nothing but
 * the batch in hand is ever in memory, however large the feed is. The job's
 * sink is the other implementation: it stores bounded parts in object storage,
 * which cannot append, and `migration_prepare` assembles them into the same
 * file this one writes directly.
 */
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type {
  PullFeedDescriptor,
  PullFeedStored,
  PullFeedWriteResult,
  PullFeedWriter,
  PullSink,
} from '../framework';
import { serializePullPart } from '../framework';

export class DirectoryPullSink implements PullSink {
  private readonly directory: string;
  /** Feeds whose file is open: written to, not yet finished. */
  private readonly open = new Map<string, DirectoryFeedWriter>();

  constructor(directory: string) {
    this.directory = directory;
  }

  async openFeed(feed: PullFeedDescriptor): Promise<PullFeedWriter> {
    await mkdir(this.directory, { recursive: true });
    // The file name comes from the feed descriptor, never from the source, so a
    // feed name can never become a path.
    const path = join(this.directory, basename(feed.fileName));
    const writer = new DirectoryFeedWriter(feed, createWriteStream(path, { mode: 0o600 }), path, () => {
      this.open.delete(path);
    });
    this.open.set(path, writer);
    return writer;
  }

  /**
   * Remove the file of a feed the pull never finished.
   *
   * A directory file is appended to as the feed arrives, so an interrupted pull
   * leaves a half-written JSON envelope — unparseable, and reported by the
   * connector as a broken feed rather than a missing one. The caller unwinds
   * here so a failed pull leaves no file behind, which is what it promised
   * before the pull could stream.
   */
  async discardIncomplete(): Promise<void> {
    const writers = [...this.open.entries()];
    this.open.clear();
    for (const [path, writer] of writers) {
      await writer.destroy();
      await rm(path, { force: true });
    }
  }
}

class DirectoryFeedWriter implements PullFeedWriter {
  private readonly feed: PullFeedDescriptor;
  private readonly stream: WriteStream;
  readonly path: string;
  private readonly onFinished: () => void;
  private records = 0;
  private bytes = 0;
  private opened = false;

  constructor(feed: PullFeedDescriptor, stream: WriteStream, path: string, onFinished: () => void) {
    this.feed = feed;
    this.stream = stream;
    this.path = path;
    this.onFinished = onFinished;
  }

  /** Stop writing without finishing the file; the sink then removes it. */
  async destroy(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.stream.destroy();
      this.stream.once('close', () => resolve());
      if (this.stream.destroyed && this.stream.closed) resolve();
    });
  }

  async write(records: readonly Record<string, unknown>[]): Promise<PullFeedWriteResult> {
    // Nothing is ever buffered here: a batch is written to the file as it
    // arrives, so every record this sink has seen is a stored one.
    if (records.length === 0) return { flushedPart: null, storedRecords: this.records, bufferedRecords: 0 };
    if (!this.opened) {
      if (this.feed.format === 'odata-json') await this.push('{\n  "value": [');
      else await this.push(`${(this.feed.columns ?? []).join(',')}\n`);
      this.opened = true;
    }
    if (this.feed.format === 'odata-json') {
      for (const record of records) {
        await this.push(`${this.records === 0 ? '\n    ' : ',\n    '}${JSON.stringify(record)}`);
        this.records += 1;
      }
      return { flushedPart: 1, storedRecords: this.records, bufferedRecords: 0 };
    }
    // `serializePullPart` with a part number above one omits the header, which
    // is what an append wants: the header went out when the feed opened.
    await this.push(serializePullPart(this.feed, records, 2));
    this.records += records.length;
    return { flushedPart: 1, storedRecords: this.records, bufferedRecords: 0 };
  }

  async close(): Promise<PullFeedStored> {
    if (!this.opened) {
      // An empty feed is still a file the connector can read; a missing file
      // would be reported as a missing feed.
      if (this.feed.format === 'odata-json') await this.push('{\n  "value": []\n}\n');
      else await this.push(`${(this.feed.columns ?? []).join(',')}\n`);
    } else if (this.feed.format === 'odata-json') {
      await this.push('\n  ]\n}\n');
    }
    await new Promise<void>((resolve, reject) => {
      this.stream.end((error?: Error | null) => (error ? reject(error) : resolve()));
    });
    this.onFinished();
    return {
      feed: this.feed.feed,
      fileName: this.feed.fileName,
      parts: 1,
      records: this.records,
      bytes: this.bytes,
    };
  }

  private push(text: string): Promise<void> {
    this.bytes += Buffer.byteLength(text, 'utf8');
    return new Promise<void>((resolve, reject) => {
      this.stream.write(text, 'utf8', (error) => (error ? reject(error) : resolve()));
    });
  }
}
