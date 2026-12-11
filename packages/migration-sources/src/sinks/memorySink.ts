/**
 * A sink that keeps the parts in memory, in the same ordered, bounded shape the
 * storage sink writes. It exists so a pull can be exercised — by a test here,
 * by the job package's tests, and by `alga-migrate pull --dry-run` — without
 * object storage, and so the assembly `migration_prepare` performs can be
 * checked against the very bytes a real pull would have stored.
 */
import type {
  PullFeedDescriptor,
  PullFeedStored,
  PullFeedWriteResult,
  PullFeedWriter,
  PullSink,
} from '../framework';
import { PULL_PART_BYTES, pullPartName, serializePullPart } from '../framework';

export interface MemoryPullPart {
  feed: string;
  fileName: string;
  partName: string;
  part: number;
  body: string;
  records: number;
}

export class MemoryPullSink implements PullSink {
  readonly parts: MemoryPullPart[] = [];
  private readonly partBytes: number;

  constructor(options: { partBytes?: number } = {}) {
    this.partBytes = options.partBytes ?? PULL_PART_BYTES;
  }

  async openFeed(feed: PullFeedDescriptor, firstPart: number): Promise<PullFeedWriter> {
    return new MemoryFeedWriter(feed, firstPart, this.partBytes, (part) => {
      // A retry re-storing a part replaces it, exactly as an overwrite in
      // object storage would.
      const existing = this.parts.findIndex((candidate) => candidate.partName === part.partName);
      if (existing >= 0) this.parts[existing] = part;
      else this.parts.push(part);
    });
  }

  /** The assembled bytes of one feed, as the connector would read them. */
  assemble(fileName: string): string {
    const parts = this.parts
      .filter((part) => part.fileName === fileName)
      .sort((left, right) => left.part - right.part);
    return parts.map((part) => part.body).join('');
  }
}

class MemoryFeedWriter implements PullFeedWriter {
  private readonly feed: PullFeedDescriptor;
  private readonly partBytes: number;
  private readonly emit: (part: MemoryPullPart) => void;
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
    emit: (part: MemoryPullPart) => void,
  ) {
    this.feed = feed;
    this.part = firstPart;
    this.partBytes = partBytes;
    this.emit = emit;
  }

  async write(records: readonly Record<string, unknown>[]): Promise<PullFeedWriteResult> {
    this.buffered.push(...records);
    this.bufferedBytes += Buffer.byteLength(JSON.stringify(records), 'utf8');
    if (this.bufferedBytes < this.partBytes) {
      return { flushedPart: null, storedRecords: this.stored, bufferedRecords: this.buffered.length };
    }
    return { flushedPart: this.flush(), storedRecords: this.stored, bufferedRecords: 0 };
  }

  async close(): Promise<PullFeedStored> {
    if (this.buffered.length > 0 || this.parts === 0) this.flush();
    return {
      feed: this.feed.feed,
      fileName: this.feed.fileName,
      parts: this.parts,
      records: this.stored,
      bytes: this.bytes,
    };
  }

  private flush(): number {
    const body = serializePullPart(this.feed, this.buffered, this.part);
    this.emit({
      feed: this.feed.feed,
      fileName: this.feed.fileName,
      partName: pullPartName(this.feed.fileName, this.part),
      part: this.part,
      body,
      records: this.buffered.length,
    });
    const flushed = this.part;
    this.stored += this.buffered.length;
    this.bytes += Buffer.byteLength(body, 'utf8');
    this.parts += 1;
    this.part += 1;
    this.buffered = [];
    this.bufferedBytes = 0;
    return flushed;
  }
}
