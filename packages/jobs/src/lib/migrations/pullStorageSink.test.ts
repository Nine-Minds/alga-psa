/**
 * T009 — a large feed goes through the storage sink without holding the event
 * loop (NFR1/NFR3), and the parts it stores are the ones a resumed pull may
 * continue from (FR22/FR24).
 *
 * The event-loop claim matters because in Community there is no worker: the
 * pull runs under pg-boss inside the web process, and the only thing keeping
 * the server answering is that no step of a pull is long and synchronous. A
 * timer ticking beside the pull is how that is measured.
 */
import { describe, expect, it, vi } from 'vitest';
import { PULL_PART_BYTES, type PullFeedDescriptor } from '@alga-psa/migration-sources';
import { PullStorageSink, type PullPartStore, type StoredPullPart } from './pullStorageSink';

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const feed: PullFeedDescriptor = { feed: 'TicketsView', fileName: 'TicketsView.json', format: 'odata-json' };

/** An object store in memory, with the same two operations as the real one. */
function fakeStore(): PullPartStore & { objects: Map<string, Buffer>; removed: string[] } {
  const objects = new Map<string, Buffer>();
  const removed: string[] = [];
  let next = 0;
  return {
    objects,
    removed,
    async put(name, body) {
      next += 1;
      const fileId = `file-${next}`;
      objects.set(fileId, body);
      // The name is recorded so a test can assert the part naming.
      objects.set(`name:${fileId}`, Buffer.from(name, 'utf8'));
      return { fileId };
    },
    async remove(fileId) {
      removed.push(fileId);
      objects.delete(fileId);
    },
  };
}

const batch = (from: number, count: number) => Array.from({ length: count }, (_unused, index) => ({
  TicketId: `tkt-${from + index}`,
  TicketTitle: `Ticket ${from + index}`,
  TicketDescription: 'x'.repeat(200),
}));

describe('the storage sink a pull writes through', () => {
  it('stores ordered parts under the feed\'s own file name and counts them', async () => {
    const store = fakeStore();
    const sink = new PullStorageSink({
      tenant: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1', partBytes: 4096, store,
    });
    const writer = await sink.openFeed(feed, 1);
    let flushes = 0;
    for (let page = 0; page < 20; page += 1) {
      const result = await writer.write(batch(page * 5, 5));
      if (result.flushedPart !== null) flushes += 1;
    }
    const stored = await writer.close();

    expect(stored.records).toBe(100);
    expect(flushes).toBeGreaterThan(1);
    const parts = sink.storedParts();
    expect(parts.map((part) => part.part)).toEqual(parts.map((_unused, index) => index + 1));
    expect(parts.reduce((total, part) => total + part.records, 0)).toBe(100);
    // Every object is named for the feed the connector reads, never for
    // anything the source said.
    for (const part of parts) {
      expect(store.objects.get(`name:${part.fileId}`)!.toString('utf8'))
        .toBe(`TicketsView.json.part${String(part.part).padStart(4, '0')}`);
    }
    // Each part is a standalone envelope, so it is readable on its own.
    const first = JSON.parse(store.objects.get(parts[0].fileId)!.toString('utf8'));
    expect(Array.isArray(first.value)).toBe(true);
  });

  it('resumes at the next part and leaves what an earlier attempt stored', async () => {
    const store = fakeStore();
    const existing: StoredPullPart[] = [
      { feed: 'TicketsView', fileName: 'TicketsView.json', part: 1, fileId: 'file-earlier-1', records: 30, bytes: 900 },
      { feed: 'TicketsView', fileName: 'TicketsView.json', part: 2, fileId: 'file-earlier-2', records: 30, bytes: 900 },
    ];
    const sink = new PullStorageSink({
      tenant: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1', partBytes: 4096, store, existing,
    });
    const writer = await sink.openFeed(feed, 3);
    await writer.write(batch(60, 5));
    await writer.close();

    const parts = sink.storedParts();
    expect(parts.map((part) => part.part)).toEqual([1, 2, 3]);
    // Nothing was re-stored and nothing was removed: the earlier objects are
    // still the earlier objects.
    expect(parts.slice(0, 2).map((part) => part.fileId)).toEqual(['file-earlier-1', 'file-earlier-2']);
    expect(store.removed).toEqual([]);
  });

  it('replaces a part a retry stores again rather than keeping both', async () => {
    const store = fakeStore();
    const existing: StoredPullPart[] = [
      { feed: 'TicketsView', fileName: 'TicketsView.json', part: 1, fileId: 'file-stale', records: 5, bytes: 100 },
    ];
    const sink = new PullStorageSink({
      tenant: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1', partBytes: 10, store, existing,
    });
    const writer = await sink.openFeed(feed, 1);
    await writer.write(batch(0, 5));
    await writer.close();

    expect(sink.storedParts()).toHaveLength(1);
    expect(sink.storedParts()[0].fileId).not.toBe('file-stale');
    expect(store.removed).toEqual(['file-stale']);
  });

  it('removes every stored part when the pull is cancelled', async () => {
    const store = fakeStore();
    const sink = new PullStorageSink({
      tenant: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1', partBytes: 2048, store,
    });
    const writer = await sink.openFeed(feed, 1);
    for (let page = 0; page < 10; page += 1) await writer.write(batch(page * 5, 5));
    await writer.close();
    const stored = sink.storedParts().map((part) => part.fileId);
    expect(stored.length).toBeGreaterThan(1);

    await sink.discard();
    expect(store.removed).toEqual(stored);
    expect(sink.storedParts()).toEqual([]);
  });

  it('keeps the event loop free while a large feed goes through it', async () => {
    const store = fakeStore();
    const sink = new PullStorageSink({
      tenant: 'tenant-1', userId: 'user-1', migrationJobId: 'job-1', partBytes: 256 * 1024, store,
    });
    const writer = await sink.openFeed(feed, 1);

    // A timer that should fire every 5 ms; the worst gap between its ticks is
    // the delay a request on this process would have suffered.
    let worstGap = 0;
    let previous = Date.now();
    const ticker = setInterval(() => {
      const now = Date.now();
      worstGap = Math.max(worstGap, now - previous);
      previous = now;
    }, 5);

    try {
      // 20,000 records of about 250 bytes: some 5 MB, over twenty parts.
      for (let page = 0; page < 400; page += 1) {
        await writer.write(batch(page * 50, 50));
      }
      await writer.close();
    } finally {
      clearInterval(ticker);
    }

    expect((await writer.close()).records).toBe(20_000);
    expect(sink.storedParts().length).toBeGreaterThan(5);
    // Generous enough not to be flaky on a loaded CI box, and far below the
    // two minutes of blocked loop that started this work.
    expect(worstGap).toBeLessThan(250);
  });

  it('defaults to a part size no single object can outgrow', () => {
    // 64 MiB: an object store's file limit is 500 MiB, and a part has to stay
    // well inside it even when a batch arrives on top of a nearly full part.
    expect(PULL_PART_BYTES).toBe(64 * 1024 * 1024);
  });
});
