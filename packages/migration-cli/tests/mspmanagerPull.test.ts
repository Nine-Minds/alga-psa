import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  MSPMANAGER_PULL_FEEDS,
  mspManagerAuthFromEnv,
  pullMspManagerFeeds,
} from '../src/mspmanagerPull';

const API_KEY = 'test-key-not-a-real-credential';

interface RequestLog {
  method: string;
  url: string;
  apiKey: string | undefined;
  authorization: string | undefined;
}

let server: Server;
let baseUrl: string;
let workDir: string;
let requests: RequestLog[] = [];
/** Records per feed the stub serves; `TicketsNotes` spans several pages. */
const feedSizes: Record<string, number> = Object.fromEntries(
  MSPMANAGER_PULL_FEEDS.map((feed) => [feed, 2])
);
feedSizes.TicketsNotes = 71;
/** Feeds the stub answers with an @odata.nextLink instead of bare pages. */
const nextLinkFeeds = new Set<string>(['TicketsResponses']);

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'mspm-pull-test-mc5-'));
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requests.push({
      method: request.method ?? '',
      url: request.url ?? '',
      apiKey: firstHeader(request.headers['x-api-key']),
      authorization: firstHeader(request.headers.authorization),
    });

    const feed = url.pathname.replace(/^\/odata\//, '');
    const total = feedSizes[feed];
    if (total === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unknown feed' }));
      return;
    }
    const top = Number(url.searchParams.get('$top') ?? '30');
    const skip = Number(url.searchParams.get('$skip') ?? '0');
    const value = Array.from({ length: Math.max(0, Math.min(top, total - skip)) }, (_, index) => ({
      Id: `${feed}-${skip + index + 1}`,
    }));
    const nextSkip = skip + value.length;
    const payload: Record<string, unknown> = { value };
    if (nextLinkFeeds.has(feed) && nextSkip < total) {
      payload['@odata.nextLink'] = `${feed}?$top=${top}&$skip=${nextSkip}`;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub server has no port');
  baseUrl = `http://127.0.0.1:${address.port}/odata`;
});

afterEach(() => {
  requests = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(workDir, { recursive: true, force: true });
});

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

async function pull(name: string, pageSize?: number) {
  const outDir = join(workDir, name);
  const result = await pullMspManagerFeeds({
    outDir,
    baseUrl,
    pageSize,
    auth: { kind: 'apiKey', apiKey: API_KEY },
  });
  return { outDir, result };
}

describe('mspmanager pull', () => {
  it('writes one file per feed the connector reads', async () => {
    const { outDir, result } = await pull('all-feeds');
    expect(result.feeds.map((entry) => entry.feed)).toEqual([...MSPMANAGER_PULL_FEEDS]);
    const files = (await readdir(outDir)).sort();
    expect(files).toEqual([...MSPMANAGER_PULL_FEEDS].map((feed) => `${feed}.json`).sort());

    const customers = JSON.parse(await readFile(join(outDir, 'Customers.json'), 'utf8')) as {
      value: unknown[];
    };
    expect(customers.value).toHaveLength(2);
  });

  it('pages a long feed to completion with $skip', async () => {
    const { outDir, result } = await pull('paged', 10);
    const notes = result.feeds.find((entry) => entry.feed === 'TicketsNotes');
    // 71 records at 10 per page: seven full pages plus a short one that ends it.
    expect(notes).toMatchObject({ records: 71, pages: 8 });

    const written = JSON.parse(await readFile(join(outDir, 'TicketsNotes.json'), 'utf8')) as {
      value: Array<{ Id: string }>;
    };
    expect(written.value).toHaveLength(71);
    // Every record arrives exactly once, in order.
    expect(written.value.map((row) => row.Id)).toEqual(
      Array.from({ length: 71 }, (_, index) => `TicketsNotes-${index + 1}`)
    );
  });

  it('follows @odata.nextLink when the service sends one', async () => {
    feedSizes.TicketsResponses = 25;
    try {
      const { result } = await pull('next-link', 10);
      const responses = result.feeds.find((entry) => entry.feed === 'TicketsResponses');
      expect(responses).toMatchObject({ records: 25, pages: 3 });
      const followed = requests.filter((entry) => entry.url.includes('TicketsResponses'));
      expect(followed).toHaveLength(3);
    } finally {
      feedSizes.TicketsResponses = 2;
    }
  });

  it('issues read-only GETs and nothing else', async () => {
    await pull('read-only');
    expect(requests.length).toBeGreaterThan(0);
    expect([...new Set(requests.map((entry) => entry.method))]).toEqual(['GET']);
  });

  it('sends the credential as a header and never in the URL', async () => {
    await pull('headers');
    for (const entry of requests) {
      expect(entry.apiKey).toBe(API_KEY);
      expect(entry.authorization).toBeUndefined();
      expect(entry.url).not.toContain(API_KEY);
    }
  });

  it('never persists the credential in the dump directory', async () => {
    const { outDir } = await pull('no-secrets');
    for (const file of await readdir(outDir)) {
      const contents = await readFile(join(outDir, file), 'utf8');
      expect(contents).not.toContain(API_KEY);
      expect(contents.toLowerCase()).not.toContain('authorization');
      expect(contents.toLowerCase()).not.toContain('api-key');
    }
  });

  it('stops with a readable message when the account cannot read the API', async () => {
    const outDir = join(workDir, 'forbidden');
    await expect(
      pullMspManagerFeeds({
        outDir,
        baseUrl,
        auth: { kind: 'apiKey', apiKey: API_KEY },
        fetchImpl: (async () =>
          new Response('{}', { status: 403, statusText: 'Forbidden' })) as unknown as typeof fetch,
      })
    ).rejects.toThrow(/Read data via Public API/);
  });

  it('refuses a response that is not an OData payload', async () => {
    await expect(
      pullMspManagerFeeds({
        outDir: join(workDir, 'not-odata'),
        baseUrl,
        auth: { kind: 'apiKey', apiKey: API_KEY },
        fetchImpl: (async () =>
          new Response(JSON.stringify({ items: [] }), { status: 200 })) as unknown as typeof fetch,
      })
    ).rejects.toThrow(/did not return an OData "value" array/);
  });

  it.each([
    'https://untrusted.example/odata/Customers?$skip=30',
    '//untrusted.example/odata/Customers?$skip=30',
    '../outside/Customers?$skip=30',
  ])('refuses authenticated pagination outside the endpoint: %s', async (nextLink) => {
    const calls: string[] = [];
    const outDir = join(workDir, `untrusted-${calls.length}-${encodeURIComponent(nextLink)}`);
    await expect(pullMspManagerFeeds({ outDir, baseUrl, auth: { kind: 'apiKey', apiKey: API_KEY },
      fetchImpl: (async (url, init) => {
        calls.push(String(url));
        expect(init?.redirect).toBe('error');
        return new Response(JSON.stringify({ value: [{ Id: 'one' }], '@odata.nextLink': nextLink }));
      }) as typeof fetch,
    })).rejects.toThrow(/trusted API endpoint/);
    expect(calls).toHaveLength(1);
    expect(await readdir(outDir)).toEqual([]);
  });

  it('never forwards credentials on HTTP redirects', async () => {
    let redirectedRequests = 0;
    const destination = createServer((_request, response) => { redirectedRequests++; response.end('{}'); });
    await new Promise<void>((resolve) => destination.listen(0, '127.0.0.1', resolve));
    const address = destination.address() as import('node:net').AddressInfo;
    const redirector = createServer((_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${address.port}/odata/Customers` });
      response.end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    try {
      const port = (redirector.address() as import('node:net').AddressInfo).port;
      await expect(pullMspManagerFeeds({ outDir: join(workDir, 'redirect'),
        baseUrl: `http://127.0.0.1:${port}/odata`, auth: { kind: 'apiKey', apiKey: API_KEY },
      })).rejects.toThrow();
      expect(redirectedRequests).toBe(0);
      expect(await readdir(join(workDir, 'redirect'))).toEqual([]);
    } finally {
      await Promise.all([destination, redirector].map((stub) => new Promise<void>((resolve) => stub.close(() => resolve()))));
    }
  });

  it.each([0, -1, 1, 15, 31, 100, 10.5, NaN, Infinity])('rejects undocumented page size %s before I/O', async (pageSize) => {
    const outDir = join(workDir, 'bad-page-size');
    await expect(
      pullMspManagerFeeds({
        outDir,
        baseUrl,
        pageSize,
        auth: { kind: 'apiKey', apiKey: API_KEY },
      })
    ).rejects.toThrow(/10, 20 or 30/);
    expect(requests).toEqual([]);
    await expect(readdir(outDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts the middle documented page size and finishes paging', async () => {
    const { result } = await pull('twenty-per-page', 20);
    expect(result.feeds.find(entry => entry.feed === 'TicketsNotes')).toMatchObject({ records: 71, pages: 4 });
    expect(requests.every(request => new URL(request.url, baseUrl).searchParams.get('$top') === '20')).toBe(true);
  });
});

describe('mspmanager credentials from the environment', () => {
  it('prefers an API key, accepts Basic, and reports neither', () => {
    expect(mspManagerAuthFromEnv({ MSPMANAGER_API_KEY: ' k ' })).toEqual({ kind: 'apiKey', apiKey: 'k' });
    expect(
      mspManagerAuthFromEnv({ MSPMANAGER_USERNAME: 'u', MSPMANAGER_PASSWORD: 'p' })
    ).toEqual({ kind: 'basic', username: 'u', password: 'p' });
    expect(
      mspManagerAuthFromEnv({ MSPMANAGER_API_KEY: 'k', MSPMANAGER_USERNAME: 'u', MSPMANAGER_PASSWORD: 'p' })
    ).toEqual({ kind: 'apiKey', apiKey: 'k' });
    expect(mspManagerAuthFromEnv({ MSPMANAGER_USERNAME: 'u' })).toBeNull();
    expect(mspManagerAuthFromEnv({})).toBeNull();
  });
});
