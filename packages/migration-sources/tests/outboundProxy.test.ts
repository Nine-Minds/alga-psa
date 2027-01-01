/**
 * T025 — the optional outbound proxy, against a real `CONNECT` proxy running
 * in this process.
 *
 * A local proxy rather than a container, because the thing worth testing is the
 * handshake and the failure vocabulary, and both are ours: the tunnel is opened
 * by hand so the SQL driver can be handed the socket, and a proxy's refusal
 * must never be reported to the operator as wrong source credentials (FR34f).
 *
 * The one leg this cannot cover is a SQL Server reached *through* the tunnel,
 * which needs a SQL Server; the plan leaves that to the operator acceptance
 * pull. The socket handed back here is proved to carry bytes both ways, which
 * is all the driver asks of it.
 */
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PullError } from '../src/framework';
import { firstAddressIn, lookupOutboundAddress, openProxyTunnel } from '../src/transport';
import type { PullRequestFn } from '../src/transport';
import type { SafeResponse } from '@alga-psa/core/net/safeFetch';

interface FakeProxy {
  url: string;
  /** Every CONNECT line the proxy received. */
  requests: string[];
  close: () => Promise<void>;
}

/** A proxy that answers `status` to CONNECT, and tunnels when that is 200. */
async function startProxy(options: {
  status?: number;
  requireCredentials?: boolean;
} = {}): Promise<FakeProxy> {
  const requests: string[] = [];
  const server = net.createServer((client) => {
    let banner = '';
    const onData = (chunk: Buffer) => {
      banner += chunk.toString('latin1');
      if (!banner.includes('\r\n\r\n')) return;
      client.removeListener('data', onData);
      requests.push(banner.split('\r\n')[0]);
      const authorized = !options.requireCredentials || /Proxy-Authorization: Basic /.test(banner);
      const status = !authorized ? 407 : options.status ?? 200;
      if (status !== 200) {
        client.write(`HTTP/1.1 ${status} ${status === 407 ? 'Proxy Authentication Required' : 'Forbidden'}\r\n\r\n`);
        client.end();
        return;
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      // A real proxy pipes to the destination; this one echoes, which is enough
      // to prove the socket carries bytes in both directions afterwards.
      client.on('data', (payload: Buffer) => client.write(payload));
    };
    client.on('data', onData);
    client.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const proxies: FakeProxy[] = [];
afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
});

const open = async (options: Parameters<typeof startProxy>[0] = {}): Promise<FakeProxy> => {
  const proxy = await startProxy(options);
  proxies.push(proxy);
  return proxy;
};

describe('a CONNECT tunnel for the SQL driver', () => {
  it('opens a socket to the destination the proxy was asked for', async () => {
    const proxy = await open({ requireCredentials: true });
    const socket = await openProxyTunnel(
      { url: proxy.url, username: 'squid', password: 'deployment-secret' },
      'cw.example.com',
      1433,
      5_000,
    );
    try {
      // The destination is named to the proxy, not resolved here: the product's
      // own address check has already run.
      expect(proxy.requests[0]).toBe('CONNECT cw.example.com:1433 HTTP/1.1');
      const echoed = await new Promise<string>((resolve) => {
        socket.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8')));
        socket.write('TDS');
      });
      expect(echoed).toBe('TDS');
    } finally {
      socket.destroy();
    }
  });

  it('reports a refused proxy password as the deployment\'s problem', async () => {
    const proxy = await open({ requireCredentials: true });
    // No credentials: the proxy answers 407.
    const error = await openProxyTunnel({ url: proxy.url }, 'cw.example.com', 1433, 5_000)
      .catch((thrown) => thrown) as PullError;

    expect(error).toBeInstanceOf(PullError);
    expect(error.code).toBe('pull_proxy_refused');
    // Never the source's credentials (FR34f), and never the proxy's password.
    expect(error.message).toMatch(/proxy/i);
    expect(error.message).not.toMatch(/deployment-secret/);
  });

  it('reports a destination the proxy will not allow as the proxy\'s refusal', async () => {
    const proxy = await open({ status: 403 });
    const error = await openProxyTunnel({ url: proxy.url }, 'cw.example.com', 1433, 5_000)
      .catch((thrown) => thrown) as PullError;

    expect(error.code).toBe('pull_proxy_refused');
    expect(error.message).toContain('403');
  });

  it('reports a dead proxy as unavailable, and as worth retrying', async () => {
    const proxy = await open();
    await proxy.close();
    const error = await openProxyTunnel({ url: proxy.url }, 'cw.example.com', 1433, 2_000)
      .catch((thrown) => thrown) as PullError;

    expect(error.code).toBe('pull_proxy_unavailable');
    expect(error.retryable).toBe(true);
    // The proxy's host and port, so an administrator knows which one.
    expect(error.message).toContain('127.0.0.1');
  });

  it('is never asked for a tunnel to an address the product refuses', async () => {
    const proxy = await open();
    const { openPullSqlSession } = await import('../src/sql');
    const error = await openPullSqlSession({
      settings: {
        host: '10.0.0.42', port: 1433, database: 'cwebs',
        username: 'reader', password: 'secret-password-value',
        encryption: 'strict', trustServerCertificate: false,
      },
      policy: { proxy: { url: proxy.url } },
    }).catch((thrown) => thrown) as PullError;

    expect(error.code).toBe('source_address_refused');
    // The product's check runs first; the proxy's own refusal of private
    // destinations is a second line, not the first.
    expect(proxy.requests).toEqual([]);
  });
});

describe('finding out which address a pull leaves from', () => {
  const echoing = (body: string, status = 200): PullRequestFn => async () => ({
    status,
    headers: {},
    body: (async function* stream() { yield new TextEncoder().encode(body); })(),
    destroy: () => undefined,
  } satisfies SafeResponse);

  it('reads the address out of a plain-text or JSON answer', async () => {
    // A lookup that answers with one public address, so no DNS is involved.
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    expect(await lookupOutboundAddress('https://echo.example/ip', {}, { request: echoing('203.0.113.9\n'), lookup }))
      .toBe('203.0.113.9');
    expect(await lookupOutboundAddress('https://echo.example/ip', {}, { request: echoing('{"ip":"198.51.100.4"}'), lookup }))
      .toBe('198.51.100.4');
    expect(firstAddressIn('your address is 203.0.113.9 today')).toBe('203.0.113.9');
    expect(firstAddressIn('no address here')).toBeNull();
  });

  it('answers null rather than a guess when the endpoint cannot be used', async () => {
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    expect(await lookupOutboundAddress('https://echo.example/ip', {}, { request: echoing('nope'), lookup }))
      .toBeNull();
    expect(await lookupOutboundAddress('https://echo.example/ip', {}, { request: echoing('203.0.113.9', 500), lookup }))
      .toBeNull();
    // Not HTTPS, so the outbound policy refuses it before any request is made.
    expect(await lookupOutboundAddress('http://echo.example/ip', {}, { request: echoing('203.0.113.9'), lookup }))
      .toBeNull();
    // A host that resolves nowhere is not an address either.
    expect(await lookupOutboundAddress('https://echo.invalid/ip', {}, { request: echoing('203.0.113.9') }))
      .toBeNull();
  });
});
