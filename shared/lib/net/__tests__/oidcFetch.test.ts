import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  assertOidcEndpoint,
  createOidcFetch,
  OidcFetchError,
  pinnedOidcTransport,
  type OidcFetchDeps,
} from '../oidcFetch';

const PUBLIC = '93.184.215.14';
const DISCOVERY = 'https://kc.example.com/realms/acme/.well-known/openid-configuration';

const answering = (...addresses: string[]) =>
  vi.fn(async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

function fakeTransport(respond: () => Response = () => Response.json({ ok: true })) {
  return vi.fn(async (..._args: Parameters<typeof pinnedOidcTransport>) => ({
    response: respond(),
    close: async () => undefined,
  }));
}

async function reasonOf(work: Promise<unknown>): Promise<string> {
  const error = await work.then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e);
  expect(error).toBeInstanceOf(OidcFetchError);
  return (error as OidcFetchError).reason;
}

const BLOCKED = [
  '127.0.0.1', '10.0.0.1', '172.16.5.5', '192.168.1.1', '100.64.0.1', '169.254.169.254',
  '224.0.0.1', '240.0.0.1', '255.255.255.255', '0.0.0.0', '::1', '::', 'fc00::1', 'fd12::1',
  'fe80::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '4000::1', '64:ff9b::a00:1',
];

describe('oidcFetch address policy', () => {
  it.each(BLOCKED)('7: refuses a host that resolves to %s', async (address) => {
    const transport = fakeTransport();

    await expect(reasonOf(createOidcFetch({}, { lookup: answering(address), transport })(DISCOVERY)))
      .resolves.toBe('blocked_target');
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([...BLOCKED.map((a) => (a.includes(':') ? `[${a}]` : a)), '2130706433', '0x7f000001', '127.1',
    'localhost', 'kc.localhost'])('7: refuses the URL host %s', async (host) => {
    const transport = fakeTransport();

    await expect(reasonOf(createOidcFetch({}, { lookup: answering(PUBLIC), transport })(`https://${host}/x`)))
      .resolves.toBe('blocked_target');
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(['http://kc.example.com/x', 'https://user:pw@kc.example.com/x', 'ftp://kc.example.com/x'])(
    '7: refuses %s',
    async (url) => {
      await expect(reasonOf(assertOidcEndpoint(url, {}, { lookup: answering(PUBLIC) })))
        .resolves.toBe('blocked_target');
    },
  );

  it.each(['10.0.0.1', '::1', '4000::1'])('8: refuses a public answer mixed with %s', async (bad) => {
    for (const addresses of [[PUBLIC, bad], [bad, PUBLIC]]) {
      const transport = fakeTransport();
      await expect(reasonOf(createOidcFetch({}, { lookup: answering(...addresses), transport })(DISCOVERY)))
        .resolves.toBe('blocked_target');
      expect(transport).not.toHaveBeenCalled();
    }
  });

  it('9: resolves once and connects to the checked address, not a later answer', async () => {
    const lookup = vi.fn()
      .mockResolvedValueOnce([{ address: PUBLIC, family: 4 }])
      .mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    const transport = fakeTransport();

    await createOidcFetch({}, { lookup, transport })(DISCOVERY);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]![2]).toEqual({ address: PUBLIC, family: 4 });
  });

  it('refuses redirects and does not ask the transport to follow them', async () => {
    const transport = fakeTransport(() => new Response(null, { status: 302, headers: { location: 'https://x.test' } }));

    await expect(reasonOf(createOidcFetch({}, { lookup: answering(PUBLIC), transport })(DISCOVERY, { redirect: 'follow' })))
      .resolves.toBe('redirect');
    expect(transport.mock.calls[0]![1].redirect).toBe('manual');
  });

  it('does not put a resolved address or transport detail in its errors', async () => {
    const transport = vi.fn(async () => { throw new Error('connect ECONNREFUSED 93.184.215.14:443'); });
    const errors = await Promise.all([
      createOidcFetch({}, { lookup: answering('10.9.8.7') })(DISCOVERY).catch((e: Error) => e),
      createOidcFetch({}, { lookup: answering(PUBLIC), transport })(DISCOVERY).catch((e: Error) => e),
    ]);

    for (const error of errors as Error[]) {
      expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toMatch(/10\.9\.8\.7|93\.184/);
    }
  });

  it('reports a name that does not resolve apart from a blocked one', async () => {
    const failing = async () => { throw new Error('ENOTFOUND'); };
    for (const lookup of [failing, answering()]) {
      await expect(reasonOf(assertOidcEndpoint(DISCOVERY, {}, { lookup }))).resolves.toBe('dns_failure');
    }
  });

  it('12: lets an exactly allowlisted host use private ranges, and nothing else', async () => {
    const options = { privateTargetAllowlist: ['KC.Internal.Example.'] };
    const check = (url: string, address: string) =>
      assertOidcEndpoint(url, options, { lookup: answering(address) });

    for (const address of ['10.0.0.5', '172.20.0.1', '192.168.4.4', 'fd00::5']) {
      await expect(check('https://kc.internal.example/x', address)).resolves.toBeUndefined();
      await expect(reasonOf(check('https://other.internal.example/x', address))).resolves.toBe('blocked_target');
    }
    for (const address of ['127.0.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1']) {
      await expect(reasonOf(check('https://kc.internal.example/x', address))).resolves.toBe('blocked_target');
    }
    await expect(reasonOf(check('http://kc.internal.example/x', '10.0.0.5'))).resolves.toBe('blocked_target');
    await expect(assertOidcEndpoint('https://10.1.2.3/x', { privateTargetAllowlist: ['10.1.2.3'] }))
      .resolves.toBeUndefined();
  });

  it('12: reads OIDC_PRIVATE_TARGET_ALLOWLIST and fails closed on a bad value', async () => {
    const deps = { lookup: answering('10.0.0.5') };
    try {
      vi.stubEnv('OIDC_PRIVATE_TARGET_ALLOWLIST', 'other.example, kc.example.com');
      await expect(assertOidcEndpoint(DISCOVERY, {}, deps)).resolves.toBeUndefined();
      vi.stubEnv('OIDC_PRIVATE_TARGET_ALLOWLIST', '*.example.com');
      await expect(reasonOf(assertOidcEndpoint(DISCOVERY, {}, deps))).resolves.toBe('bad_allowlist');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('oidcFetch limits', () => {
  const run = (deps: OidcFetchDeps, url = DISCOVERY) =>
    reasonOf(createOidcFetch({ timeoutMs: 100, maxDiscoveryBytes: 10, maxBytes: 20 }, deps)(url));
  const lookup = answering(PUBLIC);

  it('11: refuses a declared oversize body', async () => {
    const transport = fakeTransport(() => new Response('x', { headers: { 'content-length': '11' } }));
    await expect(run({ lookup, transport })).resolves.toBe('too_large');
  });

  it('11: stops a streamed oversize body', async () => {
    let pulled = 0;
    const transport = fakeTransport(() => new Response(new ReadableStream({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(8));
      },
    })));
    await expect(run({ lookup, transport })).resolves.toBe('too_large');
    expect(pulled).toBeLessThan(5);
  });

  it('11: allows other responses the larger cap', async () => {
    const transport = fakeTransport(() => new Response('x'.repeat(15)));
    const response = await createOidcFetch({ maxDiscoveryBytes: 10, maxBytes: 20 }, { lookup, transport })(
      'https://kc.example.com/token',
    );
    await expect(response.text()).resolves.toHaveLength(15);
    await expect(run({ lookup, transport })).resolves.toBe('too_large');
  });

  it('11: stops a stalled body', async () => {
    const transport = fakeTransport(() => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })));
    await expect(run({ lookup, transport })).resolves.toBe('timeout');
  });

  it('11: stops slow DNS without connecting', async () => {
    const transport = fakeTransport();
    await expect(run({ lookup: () => new Promise(() => {}), transport })).resolves.toBe('timeout');
    expect(transport).not.toHaveBeenCalled();
  });

  it("honours the caller's abort signal", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(reasonOf(createOidcFetch({}, { lookup, transport: fakeTransport() })(DISCOVERY, {
      signal: controller.signal,
    }))).resolves.toBe('timeout');
  });
});

describe('oidcFetch pinned HTTPS transport', () => {
  // `.invalid` never resolves, so only the pin can make these connect.
  const HOST = 'kc.pinned.invalid';
  let dir: string;
  let ca: string;
  let server: https.Server;
  let port: number;
  const seen: Array<{ host?: string; sni?: string | false; method?: string; type?: string; body: string }> = [];

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'oidc-fetch-tls-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`,
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    ca = readFileSync(path.join(dir, 'cert.pem'), 'utf8');
    server = https.createServer({ key: readFileSync(path.join(dir, 'key.pem')), cert: ca }, async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.push({
        host: req.headers.host,
        sni: (req.socket as TLSSocket & { servername?: string }).servername,
        method: req.method,
        type: req.headers['content-type'],
        body,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }, 30_000);

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const pin = { address: '127.0.0.1', family: 4 };

  it('10: connects to the pin while Host, SNI and the request keep their values', async () => {
    const { response, close } = await pinnedOidcTransport(`https://${HOST}:${port}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'abc' }),
    }, pin, { ca });

    await expect(response.json()).resolves.toEqual({ ok: true });
    await close();
    expect(seen).toEqual([{
      host: `${HOST}:${port}`,
      sni: HOST,
      method: 'POST',
      type: 'application/x-www-form-urlencoded',
      body: 'code=abc',
    }]);
  });

  it('10: rejects a certificate issued for another name', async () => {
    await expect(pinnedOidcTransport(`https://other.pinned.invalid:${port}/`, {}, pin, { ca }))
      .rejects.toMatchObject({ cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
  });
});
