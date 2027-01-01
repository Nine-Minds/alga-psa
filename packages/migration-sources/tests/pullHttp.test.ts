/**
 * T001/T002 — the paged client's boundary: complete across pages and parts,
 * paging links kept inside the API, redirects refused with credentials
 * attached, and the status vocabulary (401, 403, 429) mapped to the failures an
 * operator can act on.
 */
import { describe, expect, it } from 'vitest';
import { PullHttpClient } from '../src/http';
import { MemoryPullSink } from '../src/sinks/memorySink';
import { createMspManagerPuller } from '../src/mspmanager/index';
import { validatePullConnection, type PullContext } from '../src/framework';
import { createFakeSource, publicLookup } from './fakeSource';

const connection = (values: Record<string, string>) => validatePullConnection(
  createMspManagerPuller().fields,
  { baseUrl: 'https://api.example.com/odata', ...values },
);

function context(): PullContext & { progress: unknown[] } {
  const progress: unknown[] = [];
  return {
    progress,
    signal: new AbortController().signal,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    checkpoints: { load: async () => null, save: async () => undefined },
    onProgress: (update) => { progress.push(update); },
  };
}

const record = (index: number) => ({ CustomerId: `customer-${index}`, CustomerName: `Client ${index}` });

const feedsWith = (count: number) => ({
  Customers: Array.from({ length: count }, (_, index) => record(index)),
  Locations: [],
  Contacts: [],
  AssetsView: [],
  TicketsView: [],
  TicketsNotes: [],
  TicketsResponses: [],
  Users: [],
});

describe('paged pull client', () => {
  it('pulls every page into ordered, bounded parts', async () => {
    const source = createFakeSource({ feeds: feedsWith(7), pageSize: 2 });
    const puller = createMspManagerPuller({ request: source.request, lookup: publicLookup, pageSize: 2 });
    // A tiny part bound, so seven records land in several parts rather than one.
    const sink = new MemoryPullSink({ partBytes: 120 });
    const result = await puller.pull(connection({ apiKey: 'key-123456' }), { since: null, excludeBoards: [] }, sink, context());

    const customers = result.feeds.find((feed) => feed.feed === 'Customers')!;
    expect(customers.records).toBe(7);
    expect(customers.parts).toBeGreaterThan(1);
    const parts = sink.parts.filter((part) => part.feed === 'Customers');
    expect(parts.map((part) => part.part)).toEqual([...parts.map((part) => part.part)].sort((a, b) => a - b));
    // Assembled, the parts hold every record exactly once and in order.
    const assembled = parts.flatMap((part) => (JSON.parse(part.body) as { value: unknown[] }).value);
    expect(assembled).toEqual(feedsWith(7).Customers);
  });

  it('follows the service\'s own next links but refuses one that leaves the API', async () => {
    const inside = createFakeSource({ feeds: feedsWith(5), pageSize: 2, nextLinkBase: 'https://api.example.com/odata' });
    const puller = createMspManagerPuller({ request: inside.request, lookup: publicLookup, pageSize: 2 });
    const sink = new MemoryPullSink();
    const result = await puller.pull(connection({ apiKey: 'key-123456' }), { since: null, excludeBoards: [] }, sink, context());
    expect(result.feeds.find((feed) => feed.feed === 'Customers')!.records).toBe(5);

    const elsewhere = createFakeSource({
      feeds: feedsWith(5),
      pageSize: 2,
      scripted: [{ body: { value: [record(0), record(1)], '@odata.nextLink': 'https://evil.example.net/odata/Customers?$skip=2' } }],
    });
    const leaking = createMspManagerPuller({ request: elsewhere.request, lookup: publicLookup, pageSize: 2 });
    await expect(leaking.pull(connection({ apiKey: 'key-123456' }), { since: null, excludeBoards: [] }, new MemoryPullSink(), context()))
      .rejects.toMatchObject({ code: 'source_pull_failed' });
  });

  it('refuses a redirect, because the request already carries the credential', async () => {
    const source = createFakeSource({
      feeds: feedsWith(1),
      scripted: [{ status: 302, headers: { location: 'https://elsewhere.example.net/odata/Customers' } }],
    });
    const client = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'apiKey', apiKey: 'key-123456' },
      request: source.request,
      lookup: publicLookup,
    });
    await expect(client.getJson('https://api.example.com/odata/Customers', new AbortController().signal))
      .rejects.toMatchObject({ code: 'source_unreachable' });
  });

  it('refuses a base URL that is not HTTPS and a host that resolves privately', async () => {
    expect(() => new PullHttpClient({ baseUrl: 'http://api.example.com/odata', auth: { kind: 'apiKey', apiKey: 'k' } }))
      .toThrowError(/HTTPS/);

    const source = createFakeSource({ feeds: feedsWith(1) });
    const client = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'apiKey', apiKey: 'key-123456' },
      request: source.request,
      lookup: async () => [{ address: '10.1.2.3', family: 4 }],
    });
    await expect(client.getJson('https://api.example.com/odata/Customers', new AbortController().signal))
      .rejects.toMatchObject({ code: 'source_address_refused' });
  });

  it('separates refused credentials from a missing read permission', async () => {
    const unauthorized = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'basic', username: 'reader', password: 'password-123' },
      request: createFakeSource({ feeds: {}, scripted: [{ status: 401 }] }).request,
      lookup: publicLookup,
    });
    await expect(unauthorized.getJson('https://api.example.com/odata/Customers', new AbortController().signal))
      .rejects.toMatchObject({ code: 'source_auth_failed' });

    const forbidden = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'basic', username: 'reader', password: 'password-123' },
      request: createFakeSource({ feeds: {}, scripted: [{ status: 403 }] }).request,
      lookup: publicLookup,
    });
    await expect(forbidden.getJson('https://api.example.com/odata/Customers', new AbortController().signal))
      .rejects.toMatchObject({ code: 'source_permission_missing' });
  });

  it('retries 429 for as long as Retry-After asks, within the bound, then gives up', async () => {
    const waits: number[] = [];
    const retried = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'apiKey', apiKey: 'key-123456' },
      request: createFakeSource({
        feeds: feedsWith(1),
        scripted: [
          { status: 429, headers: { 'retry-after': '2' } },
          { status: 503, headers: { 'retry-after': '1' } },
          { body: { value: [record(0)] } },
        ],
      }).request,
      lookup: publicLookup,
      sleep: async (ms) => { waits.push(ms); },
    });
    const page = await retried.getJson<{ value: unknown[] }>('https://api.example.com/odata/Customers', new AbortController().signal);
    expect(page.value).toHaveLength(1);
    expect(waits).toEqual([2000, 1000]);

    const exhausted = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'apiKey', apiKey: 'key-123456' },
      request: createFakeSource({
        feeds: feedsWith(1),
        scripted: Array.from({ length: 3 }, () => ({ status: 429, headers: { 'retry-after': '1' } })),
      }).request,
      lookup: publicLookup,
      maxAttempts: 3,
      sleep: async () => undefined,
    });
    await expect(exhausted.getJson('https://api.example.com/odata/Customers', new AbortController().signal))
      .rejects.toMatchObject({ code: 'source_pull_stalled' });
  });

  it('honours a Retry-After the source asks for in hours only up to the bound', async () => {
    const waits: number[] = [];
    const client = new PullHttpClient({
      baseUrl: 'https://api.example.com/odata',
      auth: { kind: 'apiKey', apiKey: 'key-123456' },
      request: createFakeSource({
        feeds: feedsWith(1),
        scripted: [{ status: 429, headers: { 'retry-after': '3600' } }, { body: { value: [] } }],
      }).request,
      lookup: publicLookup,
      maxRetryDelayMs: 5_000,
      sleep: async (ms) => { waits.push(ms); },
    });
    await client.getJson('https://api.example.com/odata/Customers', new AbortController().signal);
    expect(waits).toEqual([5_000]);
  });
});
