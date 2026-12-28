import axios, { type AxiosAdapter } from 'axios';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as httpServer, type RequestListener, type Server } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { isIP, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  isAllowedOutboundAddress, validateOutboundDns, withOutboundResponse,
} from '@alga-psa/core/net/safeFetch';
import { HuduClient } from '../../../lib/integrations/hudu/huduClient';
import { normalizeLocalBaseUrl, UniFiApiClient } from '../../../lib/integrations/unifi/unifiApiClient';
import { decideDestination, DESTINATION_CHANGE_NEEDS_KEY } from '../../../lib/integrations/unifi/credentials/destinationBinding';

const fixtureHost = 'controller.example.test';
const fixtureKey = 'outbound-test-key';
const answer = (address: string) => ({ address, family: isIP(address) });
const resolveTo = (address: string) => async (_hostname: string) => [answer(address)];
const prohibitedSiteManagerAddresses = [
  '127.0.0.1', '169.254.2.2', '169.254.169.254', '10.1.2.3', '172.16.2.4', '192.168.1.2',
  '0.0.0.0', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1',
  '::ffff:169.254.169.254', '::ffff:c0a8:0102',
];
const lanIp = Object.values(networkInterfaces()).flat().find((entry) =>
  entry?.family === 'IPv4' && isAllowedOutboundAddress(entry.address, true) && !isAllowedOutboundAddress(entry.address)
)?.address;
// Opt in with a locally assigned public address inside an isolated network namespace.
const publicFixtureIp = process.env.ALGA_OUTBOUND_PUBLIC_FIXTURE_IP;
const servers: Server[] = [];
let temp: string;
let tls: { key: Buffer; cert: string };
let otherCertificate: string;

function certificate(name: string) {
  const key = join(temp, `${name}.key`);
  const cert = join(temp, `${name}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', `/CN=${fixtureHost}`, '-addext', `subjectAltName=DNS:${fixtureHost}`, '-keyout', key, '-out', cert],
  { stdio: 'ignore' });
  return { key: readFileSync(key), cert: readFileSync(cert, 'utf8') };
}

async function listen(host: string, handler: RequestListener, secure = false) {
  const server = secure ? httpsServer(tls, handler) : httpServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => server.listen(0, host, resolve).once('error', reject));
  return { server, port: (server.address() as AddressInfo).port };
}

async function observeSiteManager(host: string) {
  const hits = { connections: 0, requests: 0, credentialDeliveries: 0 };
  const { server, port } = await listen(host, (req, res) => {
    hits.requests++;
    if (req.headers['x-api-key'] === fixtureKey) hits.credentialDeliveries++;
    res.end(JSON.stringify({ data: [] }));
  });
  server.on('connection', () => { hits.connections++; });
  return { port, hits };
}

const noSiteManagerHits = { connections: 0, requests: 0, credentialDeliveries: 0 };

beforeAll(() => {
  temp = mkdtempSync(join(tmpdir(), 'alga-outbound-tls-'));
  const trustedCert = process.env.ALGA_OUTBOUND_FIXTURE_CERT;
  const trustedKey = process.env.ALGA_OUTBOUND_FIXTURE_KEY;
  tls = trustedCert && trustedKey
    ? { cert: readFileSync(trustedCert, 'utf8'), key: readFileSync(trustedKey) }
    : certificate('controller');
  otherCertificate = certificate('other').cert;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe('UniFi outbound transport', () => {
  it('T004 normalizes only an HTTPS origin and allows HTTP only with an injected fetch', async () => {
    expect(normalizeLocalBaseUrl('https://192.168.1.5:443/path?secret=1')).toBe('https://192.168.1.5');
    for (const url of ['http://192.168.1.5', 'https://user:pass@example.com', 'https://127.0.0.1',
      'https://0.0.0.0', 'https://169.254.169.254', 'https://[::1]', 'https://[::ffff:7f00:1]']) {
      expect(() => normalizeLocalBaseUrl(url)).toThrow();
    }
    const fetchImpl = vi.fn(async () => Response.json({ data: [] }));
    const client = new UniFiApiClient({ apiKey: fixtureKey, mode: 'local', localBaseUrl: 'http://192.168.1.5', fetchImpl });
    await client.testConnection();
    expect(fetchImpl).toHaveBeenCalledOnce();
    await expect(validateOutboundDns(new URL('https://controller.example.test'), {
      allowLan: true, lookup: resolveTo('127.0.0.1'),
    })).rejects.toThrow(/disallowed/);
  });

  it('T005 requests manual redirects and neither follows nor reflects the target', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 302, headers: { Location: 'https://other.test/path?secret=1' } }));
    const client = new UniFiApiClient({ apiKey: fixtureKey, fetchImpl });
    await expect(client.listConsoles()).rejects.toMatchObject({
      kind: 'redirect_blocked', message: 'The endpoint redirected the request. Configure the final endpoint URL.',
    });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ redirect: 'manual' }));
  });

  it('T006 cancels oversized declared, streamed, and error responses', async () => {
    for (const [status, length, maxPulls] of [[200, '99999999', 0], [200, '', 35], [200, '1', 35], [500, '', 2]] as const) {
      let pulls = 0;
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++pulls < 20_000) controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel,
      }, { highWaterMark: 0 });
      const response = new Response(body, { status, headers: length ? { 'content-length': length } : {} });
      const client = new UniFiApiClient({ apiKey: fixtureKey, fetchImpl: async () => response });
      await expect(client.listConsoles()).rejects.toThrow(status === 500 ? /status 500/ : /size limit/);
      expect(pulls).toBeLessThanOrEqual(maxPulls);
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it('T007 rejects oversized pages, lists and nonconforming connection payloads', async () => {
    const make = (fetchImpl: typeof fetch) => new UniFiApiClient({ apiKey: fixtureKey, fetchImpl });
    const rows = Array.from({ length: 101 }, () => ({ id: 'host' }));
    await expect(make(async () => Response.json({ data: rows })).listConsoles()).rejects.toThrow(/page or record/);
    let page = 0;
    const paged = make(async () => Response.json({ data: rows.slice(0, 100), nextToken: String(++page) }));
    await expect(paged.listConsoles()).rejects.toThrow(/record limit/);
    expect(page).toBe(101);
    const local = new UniFiApiClient({ apiKey: fixtureKey, mode: 'local', localBaseUrl: 'https://192.168.1.5',
      fetchImpl: async () => Response.json({ data: Array.from({ length: 201 }, () => ({ id: 'site' })) }) });
    await expect(local.listSitesForHost({ hostId: 'local', name: 'Local' })).rejects.toThrow(/page or record/);
    await expect(make(async () => Response.json({ data: [{}] })).testConnection()).rejects.toThrow(/unexpected list/);
  });

  it('T007 rejects excess page count and cumulative response bytes', async () => {
    let pages = 0;
    const tooManyPages = new UniFiApiClient({
      apiKey: fixtureKey,
      fetchImpl: async () => Response.json({ data: [], nextToken: String(++pages) }),
    });
    await expect(tooManyPages.listConsoles()).rejects.toThrow(/page limit/);
    expect(pages).toBe(500);

    pages = 0;
    const padding = 'x'.repeat(1536 * 1024);
    const tooManyBytes = new UniFiApiClient({
      apiKey: fixtureKey,
      fetchImpl: async () => Response.json({ data: [], nextToken: String(++pages), padding }),
    });
    await expect(tooManyBytes.listConsoles()).rejects.toThrow(/size limit/);
    expect(pages).toBe(22);
  });

  it('T011 uses the configured TLS certificate and binds certificate changes to a fresh key', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(lanIp, 'A private LAN fixture address is required').toBeDefined();
    const requests = vi.fn();
    const { port } = await listen(lanIp!, (req, res) => {
      requests(req.headers['x-api-key']);
      res.end(JSON.stringify({ data: [] }));
    }, true);
    const localBaseUrl = `https://${fixtureHost}:${port}`;
    const config = { apiKey: fixtureKey, mode: 'local' as const, localBaseUrl, lookup: resolveTo(lanIp!) };
    await expect(new UniFiApiClient({ ...config, controllerCa: otherCertificate }).testConnection()).rejects.toThrow(/HTTPS certificate/);
    await expect(new UniFiApiClient({ ...config, localBaseUrl: `https://wrong.test:${port}`, controllerCa: tls.cert }).testConnection())
      .rejects.toThrow(/HTTPS certificate/);
    expect(requests).not.toHaveBeenCalled();
    await new UniFiApiClient({ ...config, controllerCa: tls.cert }).testConnection();
    expect(requests).toHaveBeenCalledExactlyOnceWith(fixtureKey);

    const stored = { mode: config.mode, localBaseUrl, controllerCa: tls.cert.trim() };
    for (const controllerCa of [otherCertificate, '']) {
      expect(decideDestination({ stored, request: { mode: config.mode, controllerCa } })).toEqual({
        ok: false, error: DESTINATION_CHANGE_NEEDS_KEY,
      });
    }
  });

  it('T016 refuses disallowed DNS and rebinding on the actual Undici socket lookup', async () => {
    const received = vi.fn();
    const { port, server } = await listen('127.0.0.1', (_req, res) => res.end('unexpected'), true);
    server.on('connection', received);
    for (const unsafe of ['127.0.0.1', '0.0.0.0', '169.254.2.2', '169.254.169.254']) {
      const lookup = vi.fn(resolveTo(unsafe));
      const client = new UniFiApiClient({ apiKey: fixtureKey, mode: 'local', localBaseUrl: `https://${fixtureHost}:${port}`, lookup });
      await expect(client.listSitesForHost({ hostId: 'local', name: 'Local' })).rejects.toMatchObject({ kind: 'network' });
      expect(lookup).toHaveBeenCalledOnce();
      const rebinding = vi.fn(resolveTo(unsafe)).mockResolvedValueOnce([{ address: '192.168.1.30', family: 4 }]);
      await expect(new UniFiApiClient({
        apiKey: fixtureKey, mode: 'local', localBaseUrl: `https://${fixtureHost}:${port}`, lookup: rebinding,
      }).testConnection()).rejects.toMatchObject({ kind: 'network' });
      expect(rebinding).toHaveBeenCalledTimes(2);
    }
    expect(received).not.toHaveBeenCalled();
  });

  it.skipIf(!publicFixtureIp).each(prohibitedSiteManagerAddresses)(
    'T008/T017 rejects the production override literal %s before connecting',
    async (address) => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES', 'true');
      const { port, hits } = await observeSiteManager('::');
      const host = isIP(address) === 6 ? `[${address}]` : address;
      vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', `http://${host}:${port}`);
      const lookup = vi.fn(resolveTo(publicFixtureIp!));
      const client = new UniFiApiClient({ apiKey: fixtureKey, lookup, requestTimeoutMs: 3000 });
      await expect.soft(client.listConsoles()).rejects.toMatchObject({
        kind: 'config', message: 'The endpoint targets a disallowed address.',
      });
      expect(lookup).not.toHaveBeenCalled();
      expect(hits).toEqual(noSiteManagerHits);
    },
  );

  it.skipIf(!publicFixtureIp).each(prohibitedSiteManagerAddresses)(
    'T016/T017 rejects the production override DNS answer %s before connecting',
    async (address) => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES', 'true');
      const { port, hits } = await observeSiteManager('::');
      vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', `http://${fixtureHost}:${port}`);
      const lookup = vi.fn(resolveTo(address));
      const client = new UniFiApiClient({ apiKey: fixtureKey, lookup, requestTimeoutMs: 3000 });
      await expect.soft(client.listConsoles()).rejects.toMatchObject({ kind: 'network' });
      expect(lookup).toHaveBeenCalledExactlyOnceWith(fixtureHost);
      expect(hits).toEqual(noSiteManagerHits);
    },
  );

  it.skipIf(!publicFixtureIp)('T008/T016 rejects the whole mixed DNS answer set on the production override', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { port, hits } = await observeSiteManager('::');
    vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', `http://${fixtureHost}:${port}`);
    const lookup = vi.fn(async () => [answer(publicFixtureIp!), answer('::ffff:127.0.0.1')]);
    const client = new UniFiApiClient({ apiKey: fixtureKey, lookup, requestTimeoutMs: 3000 });
    await expect.soft(client.listConsoles()).rejects.toMatchObject({ kind: 'network' });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(fixtureHost);
    expect(hits).toEqual(noSiteManagerHits);
  });

  it.skipIf(!publicFixtureIp)('T016/T017 guards connect-time DNS after permitted production preflight', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { port, hits } = await observeSiteManager('::');
    vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', `http://${fixtureHost}:${port}`);
    const lookup = vi.fn(resolveTo('127.0.0.1')).mockResolvedValueOnce([answer(publicFixtureIp!)]);
    const client = new UniFiApiClient({ apiKey: fixtureKey, lookup, requestTimeoutMs: 3000 });
    await expect.soft(client.testConnection()).rejects.toMatchObject({ kind: 'network' });
    expect(lookup.mock.calls).toEqual([[fixtureHost], [fixtureHost]]);
    expect(hits).toEqual(noSiteManagerHits);
  });

  it.each(['test', 'development'])('T017 requires explicit simulator opt-in in %s', async (environment) => {
    vi.stubEnv('NODE_ENV', environment);
    vi.stubEnv('UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES', undefined);
    const { port, hits } = await observeSiteManager('127.0.0.1');
    vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', `http://127.0.0.1:${port}`);
    await expect.soft(new UniFiApiClient({ apiKey: fixtureKey }).listConsoles()).rejects.toMatchObject({ kind: 'config' });
    expect(hits).toEqual(noSiteManagerHits);

    vi.stubEnv('UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES', 'true');
    await new UniFiApiClient({ apiKey: fixtureKey }).testConnection();
    expect(hits).toEqual({ connections: 1, requests: 1, credentialDeliveries: 1 });
  });

  it.skipIf(!publicFixtureIp)('T017 uses the public HTTP deployment origin in production and ignores tenant input', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('UNIFI_SITE_MANAGER_ALLOW_UNSAFE_ADDRESSES', undefined);
    const requests = vi.fn();
    const { port } = await listen(publicFixtureIp!, (req, res) => {
      requests(req.headers['x-api-key'], req.url);
      res.end(JSON.stringify({ data: [] }));
    });
    vi.stubEnv('UNIFI_SITE_MANAGER_BASE_URL', `http://${fixtureHost}:${port}`);
    const lookup = vi.fn(resolveTo(publicFixtureIp!));
    await new UniFiApiClient({
      apiKey: fixtureKey, mode: 'site_manager', localBaseUrl: 'https://tenant-input.test', lookup,
    }).testConnection();
    expect(lookup.mock.calls).toEqual([[fixtureHost], [fixtureHost]]);
    expect(requests).toHaveBeenCalledExactlyOnceWith(fixtureKey, '/v1/hosts?pageSize=1');
  });
});

describe('Hudu outbound transport', () => {
  it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5', '192.168.1.10'])(
    'T009 rejects %s redirects from a stub Axios adapter',
    async (host) => {
      const create = axios.create.bind(axios);
      const adapter = vi.fn<AxiosAdapter>(async (config) => ({
        config, status: 302, statusText: 'Found', headers: { location: `http://${host}/private` }, data: '',
      }));
      const spy = vi.spyOn(axios, 'create').mockImplementationOnce((options) => create({ ...options, adapter }));
      try {
        const client = new HuduClient({ credentials: { apiKey: fixtureKey, baseUrl: 'https://hudu.example.test' } });
        await expect(client.validateConnection()).resolves.toMatchObject({
          ok: false, error: { kind: 'redirect-blocked', message: 'The endpoint redirected the request. Configure the final endpoint URL.' },
        });
        expect(adapter).toHaveBeenCalledOnce();
        expect(adapter.mock.calls[0][0].url).toBe('/companies');
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('T014 refuses private, loopback, metadata, mixed and rebound answers before connecting', async () => {
    const connected = vi.fn();
    const { port, server } = await listen('127.0.0.1', (_req, res) => res.end('unexpected'), true);
    server.on('connection', connected);
    for (const addresses of [['10.0.0.5'], ['127.0.0.1'], ['169.254.169.254'], ['8.8.8.8', '127.0.0.1']]) {
      const lookup = vi.fn(async () => addresses.map((address) => ({ address, family: 4 })));
      const client = new HuduClient({ credentials: { apiKey: fixtureKey, baseUrl: `https://hudu.example.test:${port}` }, lookup });
      await expect(client.validateConnection()).resolves.toMatchObject({ ok: false, error: { kind: 'network_error' } });
      expect(lookup).toHaveBeenCalledOnce();
    }
    const lookup = vi.fn(resolveTo('127.0.0.1')).mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }]);
    const baseUrl = `https://hudu.example.test:${port}`;
    await validateOutboundDns(new URL(baseUrl), { lookup });
    await expect(new HuduClient({ credentials: { apiKey: fixtureKey, baseUrl }, lookup }).validateConnection())
      .resolves.toMatchObject({ ok: false, error: { kind: 'network_error' } });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(connected).not.toHaveBeenCalled();
  });

  it.skipIf(!publicFixtureIp)('T015 refuses real HTTPS redirects with the development flag off', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('HUDU_ALLOW_INSECURE_URL', 'false');
    const targets = await Promise.all(['127.0.0.1', '169.254.169.254', '10.0.0.5'].map(async (host) => {
      const reached = vi.fn();
      const { server, port } = await listen(host, (_req, res) => res.end('unexpected'));
      server.on('connection', reached);
      return { host, port, reached };
    }));
    let status = 301;
    let location = '';
    const source = vi.fn<RequestListener>((_req, res) => { res.writeHead(status, { Location: location }).end(); });
    const { port } = await listen(publicFixtureIp!, source, true);
    const client = new HuduClient({
      credentials: { apiKey: fixtureKey, baseUrl: `https://${fixtureHost}:${port}` },
      lookup: resolveTo(publicFixtureIp!),
    });
    for (const target of targets) {
      location = `http://${target.host}:${target.port}/private`;
      await expect(client.validateConnection()).resolves.toMatchObject({ ok: false, error: { kind: 'redirect-blocked', status } });
      expect(target.reached).not.toHaveBeenCalled();
      status += status === 302 ? 5 : 1;
    }
    await expect(client.validateConnection()).resolves.toMatchObject({ ok: false, error: { kind: 'redirect-blocked', status: 308 } });
    expect(targets[2].reached).not.toHaveBeenCalled();
    expect(source).toHaveBeenCalledTimes(4);
  });

  it('T010/T015 blocks all redirects and oversized responses through the real Axios HTTP adapter', async () => {
    vi.stubEnv('HUDU_ALLOW_INSECURE_URL', 'true');
    const redirected = vi.fn();
    const target = await listen('127.0.0.1', (_req, res) => res.end('unexpected'));
    target.server.on('connection', redirected);
    let fixture: RequestListener = (_req, res) => res.end('unexpected');
    const initial = await listen('127.0.0.1', (req, res) => fixture(req, res));
    const client = new HuduClient({
      credentials: { apiKey: fixtureKey, baseUrl: `http://hudu.example.test:${initial.port}` },
      lookup: resolveTo('127.0.0.1'),
    });
    for (const [status, targetHost] of [[301, '127.0.0.1'], [302, 'metadata.example.test'],
      [307, 'lan.example.test'], [308, '127.0.0.1']] as const) {
      fixture = (_req, res) => res.writeHead(status, { Location: `http://${targetHost}:${target.port}/sensitive` }).end();
      await expect(client.validateConnection()).resolves.toMatchObject({
        ok: false, error: { kind: 'redirect-blocked', status, message: 'The endpoint redirected the request. Configure the final endpoint URL.' },
      });
    }
    expect(redirected).not.toHaveBeenCalled();
    fixture = (_req, res) => res.end(JSON.stringify({ success: true }));
    await expect(client.validateConnection()).resolves.toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    const socketClosed = new Promise<void>((resolve) => {
      fixture = (req, res) => {
        req.socket.once('close', () => resolve());
        res.writeHead(200, { 'content-length': 20 * 1024 * 1024 }).flushHeaders();
      };
    });
    await expect(client.validateConnection()).resolves.toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    await socketClosed;
    fixture = (_req, res) => {
      res.write('{"companies":[],"padding":"');
      res.end('a'.repeat(5 * 1024 * 1024) + '"}');
    };
    await expect(client.validateConnection()).resolves.toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
    fixture = (req, res) => res.end(JSON.stringify(req.url?.includes('/companies') ? { companies: [{ id: 1 }] } : { asset_passwords: [] }));
    await expect(client.validateConnection()).resolves.toMatchObject({ ok: true, connected: true, passwordAccess: true });
    vi.stubEnv('NODE_ENV', 'production');
    expect(() => new HuduClient({ credentials: {
      apiKey: fixtureKey, baseUrl: `http://127.0.0.1:${initial.port}`,
    } })).toThrow(/HTTPS/);
  });
});

describe('shared outbound policy', () => {
  it('T008 classifies literal and mixed DNS answers without treating mapped IPv6 as public', async () => {
    for (const ip of [...prohibitedSiteManagerAddresses, '100.64.0.1', '224.0.0.1', '240.0.0.1']) {
      expect(isAllowedOutboundAddress(ip), ip).toBe(false);
    }
    for (const ip of ['10.1.2.3', '172.16.2.4', '192.168.1.2', '::ffff:c0a8:0102']) {
      expect(isAllowedOutboundAddress(ip, true), ip).toBe(true);
    }
    for (const ip of ['127.0.0.1', '169.254.169.254', '::ffff:a9fe:a9fe', '::', 'ff02::1']) {
      expect(isAllowedOutboundAddress(ip, true), ip).toBe(false);
    }
    await expect(validateOutboundDns(new URL('https://example.test'), {
      lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }],
    })).rejects.toThrow(/disallowed/);
  });

  it.skipIf(!publicFixtureIp)('T018 validates each DNS hop in public-only mode with a real HTTPS origin', async () => {
    let location = '';
    const requests = vi.fn<RequestListener>((_req, res) => { res.writeHead(302, { Location: location }).end(); });
    const { port } = await listen(publicFixtureIp!, requests, true);
    for (const host of ['127.0.0.1', '169.254.169.254', '10.0.0.5']) {
      const lookup = vi.fn(async (name: string) => [{ address: name === fixtureHost ? publicFixtureIp! : host, family: 4 }]);
      location = `https://redirect-target.example.test:${port}/private`;
      await expect(withOutboundResponse(`https://${fixtureHost}:${port}/start`, {
        headers: { 'x-api-key': fixtureKey }, signal: AbortSignal.timeout(1_000),
        ca: tls.cert, lookup, redirects: { maxHops: 1 },
      }, (response) => response.text())).rejects.toThrow();
      expect(lookup).toHaveBeenCalledWith('redirect-target.example.test');
    }
    expect(requests).toHaveBeenCalledTimes(3);
  });

  it('T018 strips credentials on cross-origin hops, keeps them on same-origin hops, and rejects unsafe or excessive hops', async () => {
    expect(lanIp, 'A private LAN fixture address is required').toBeDefined();
    const calls: Array<Record<string, unknown>> = [];
    const target = await listen(lanIp!, (req, res) => { calls.push(req.headers); res.end('done'); }, true);
    let redirect = `https://${fixtureHost}:${target.port}/final`;
    const start = await listen(lanIp!, (req, res) => {
      calls.push(req.headers);
      res.writeHead(302, { Location: req.url === '/start' ? '/same' : redirect }).end();
    }, true);
    const url = `https://${fixtureHost}:${start.port}/start`;
    const options = {
      headers: { 'x-api-key': fixtureKey, authorization: 'Bearer secret', cookie: 'id=secret', 'x-custom-key': 'secret' },
      signal: AbortSignal.timeout(10_000), allowLan: true, allowHttp: true, ca: tls.cert, lookup: resolveTo(lanIp!),
    };
    const read = (response: Response) => response.text();
    const redirects = { maxHops: 2, credentialHeaders: ['x-custom-key'] };
    await expect(withOutboundResponse(url, options, read)).rejects.toThrow(/redirected/);
    expect(calls).toHaveLength(1);
    calls.length = 0;
    await expect(withOutboundResponse(url, { ...options, redirects }, read)).resolves.toBe('done');
    expect(calls).toHaveLength(3);
    for (const header of Object.keys(options.headers)) {
      expect(calls[0][header]).toEqual(options.headers[header as keyof typeof options.headers]);
      expect(calls[1][header]).toEqual(calls[0][header]);
      expect(calls[2][header]).toBeUndefined();
    }
    for (const forbidden of ['https://127.0.0.1/path', 'https://169.254.169.254/', `http://${fixtureHost}:${target.port}/`, '/start']) {
      calls.length = 0;
      redirect = forbidden;
      await expect(withOutboundResponse(url, { ...options, redirects }, read)).rejects.toThrow(/redirected/);
      expect(calls).toHaveLength(forbidden === '/start' ? 3 : 2);
    }
    // A fake public origin lets this test cover public-only target validation
    // independently of the local HTTPS fixture's LAN attachment.
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'https://10.0.0.3/' } }));
    await expect(withOutboundResponse('https://public.example.test', { ...options, allowLan: false, redirects, fetchImpl }, read))
      .rejects.toThrow(/redirected/);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
