import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientResolutionError, fetchClientMetadata } from '@ee/lib/mcp/oauth/clients';
import type { SafeFetchDeps } from '@/lib/net/safeFetch';

vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn() }));

const CLIENT = 'https://metadata.example/client';
const PUBLIC = { address: '8.8.8.8', family: 4 };
const DOC = { client_id: CLIENT, client_name: 'Fixture', redirect_uris: ['https://example.test/callback'] };
let server: Server | undefined;

afterEach(async () => {
  if (!server) return;
  const closed = new Promise<void>((resolve) => server!.close(() => resolve()));
  server.closeAllConnections();
  await closed;
  server = undefined;
});

async function localTransport(handle: Parameters<typeof createServer>[0] & import('node:http').RequestListener) {
  server = createServer(handle);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address() as import('node:net').AddressInfo;
  const lookup = vi.fn(async () => [PUBLIC]);
  const fetch: NonNullable<SafeFetchDeps['fetch']> = async (url, init, pin) => {
    expect(url).toBe(CLIENT);
    expect(pin).toEqual(PUBLIC);
    return await undiciFetch(`http://127.0.0.1:${address.port}/client`, init) as unknown as Response;
  };
  return { lookup, fetch };
}

describe('T008: CIMD metadata bounds', () => {
  it('resolves valid metadata using the vetted address with a single DNS lookup', async () => {
    const deps = await localTransport((_req, res) => res.end(JSON.stringify(DOC)));
    deps.lookup.mockResolvedValueOnce([PUBLIC]).mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    await expect(fetchClientMetadata(CLIENT, deps)).resolves.toMatchObject({ clientName: 'Fixture', redirectUris: DOC.redirect_uris });
    expect(deps.lookup).toHaveBeenCalledOnce();
  });

  it.each(['chunked oversize', 'decoded gzip oversize', 'endless chunks', 'stalled after headers'])(
    'rejects and closes %s',
    async (kind) => {
      let close!: () => void;
      const closed = new Promise<void>((resolve) => { close = resolve; });
      const deps = await localTransport((_req, res) => {
        res.once('close', close);
        if (kind === 'decoded gzip oversize') {
          res.writeHead(200, { 'content-encoding': 'gzip' });
          res.write(gzipSync(Buffer.alloc(64 * 1024 + 1, 97)));
        } else if (kind === 'chunked oversize') {
          res.writeHead(200);
          res.write(Buffer.alloc(64 * 1024 + 1));
        } else {
          res.writeHead(200).flushHeaders();
          if (kind === 'endless chunks') {
            const interval = setInterval(() => res.write('a'), 10);
            res.once('close', () => clearInterval(interval));
          }
        }
      });
      const started = Date.now();
      const failure = fetchClientMetadata(CLIENT, deps, 200);
      await expect(failure).rejects.toBeInstanceOf(ClientResolutionError);
      await expect(failure).rejects.toThrow(kind.includes('oversize') ? /too large/ : /failed to fetch/i);
      expect(Date.now() - started).toBeLessThan(1_000);
      await closed;
    },
  );

  it('refuses a mixed DNS answer without opening a connection', async () => {
    const fetch = vi.fn();
    await expect(fetchClientMetadata(CLIENT, {
      lookup: async () => [PUBLIC, { address: '127.0.0.1', family: 4 }], fetch,
    })).rejects.toBeInstanceOf(ClientResolutionError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
