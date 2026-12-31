import { once } from 'node:events';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { createServer as createTlsServer, type Server as TlsServer } from 'node:https';
import { globalAgent as httpsGlobalAgent } from 'node:https';
import { createSecureContext, TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImapFlow } from 'imapflow';
import { postValidatedOutboundForm, validateOutboundUrl } from './outboundAddressPolicy';

const servers: Array<TcpServer | TlsServer> = [];
const priorAllowlist = process.env.ALGA_EMAIL_DEV_DESTINATIONS;
const priorCa = httpsGlobalAgent.options.ca;
import { fixtureKey, fixtureCert } from './outboundAddressPolicy.testCertificate';

async function listen(server: TcpServer | TlsServer): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as { port: number }).port;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  if (priorAllowlist === undefined) delete process.env.ALGA_EMAIL_DEV_DESTINATIONS;
  else process.env.ALGA_EMAIL_DEV_DESTINATIONS = priorAllowlist;
  httpsGlobalAgent.options.ca = priorCa;
  vi.restoreAllMocks();
});

describe('validated outbound transport binding', () => {
  it('pins a real ImapFlow connection and STARTTLS upgrade to the validated address', async () => {
    process.env.ALGA_EMAIL_DEV_DESTINATIONS = JSON.stringify({ 'mail.rebind.test': ['127.0.0.1'] });
    const dns = await import('node:dns/promises');
    let resolutionCount = 0;
    const resolver = vi.spyOn(dns.default, 'lookup').mockImplementation(async () => {
      resolutionCount += 1;
      return (resolutionCount === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.4', family: 4 }]) as any;
    });
    const { validateOutboundHost, createPinnedImapTransportOptions } = await import('./outboundAddressPolicy');
    const destination = await validateOutboundHost('mail.rebind.test');
    httpsGlobalAgent.options.ca = fixtureCert;
    let peerAddress = '';
    const secureContext = createSecureContext({ key: fixtureKey, cert: fixtureCert });
    const server = createTcpServer((plainSocket) => {
      peerAddress = plainSocket.remoteAddress || '';
      plainSocket.write('* OK ready\r\n');
      let encrypted = plainSocket;
      let buffer = '';
      const handleData = (chunk: Buffer) => {
        buffer += chunk.toString();
        const lines = buffer.split('\r\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const tag = line.match(/^([0-9A-F]+)/)?.[1];
          if (!tag) continue;
          if (/ CAPABILITY$/.test(line)) encrypted.write('* CAPABILITY IMAP4rev1 STARTTLS\r\n');
          if (/ STARTTLS$/.test(line)) {
            encrypted.write(`${tag} OK begin TLS\r\n`);
            const tlsSocket = new TLSSocket(plainSocket, { isServer: true, secureContext });
            encrypted.removeListener('data', handleData);
            encrypted = tlsSocket;
            encrypted.on('data', handleData);
          } else if (/ LOGIN /.test(line)) encrypted.write(`${tag} OK logged in\r\n`);
          else if (/ NAMESPACE$/.test(line)) {
            encrypted.write('* NAMESPACE (("" "/")) NIL NIL\r\n');
            encrypted.write(`${tag} OK namespace\r\n`);
          } else encrypted.write(`${tag} OK done\r\n`);
        }
      };
      plainSocket.on('data', handleData);
    });
    const port = await listen(server);
    const client = new ImapFlow(createPinnedImapTransportOptions({
      host: 'mail.rebind.test', port, secure: false, auth: { user: 'user', pass: 'pass' },
      disableAutoIdle: true, logger: false, tls: { rejectUnauthorized: true, ca: fixtureCert }, connectionTimeout: 1500,
    }, destination));
    await client.connect();
    expect(peerAddress).toBe('127.0.0.1');
    expect((client as any).socket.authorized).toBe(true);
    expect(resolutionCount).toBe(1);
    expect(resolver).toHaveBeenCalledTimes(1);
    client.close();
  }, 10000);

  it('sends OAuth only to the pinned, hostname-verified endpoint and never follows a redirect', async () => {
    process.env.ALGA_EMAIL_DEV_DESTINATIONS = JSON.stringify({ 'token.rebind.test': ['127.0.0.1'] });
    httpsGlobalAgent.options.ca = fixtureCert;
    const dns = await import('node:dns/promises');
    let resolutions = 0;
    const resolver = vi.spyOn(dns.default, 'lookup').mockImplementation(async () => {
      resolutions += 1;
      return (resolutions === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.9', family: 4 }]) as any;
    });
    let redirectedConnections = 0;
    const redirected = createTlsServer({ key: fixtureKey, cert: fixtureCert }, (_request, response) => {
      redirectedConnections += 1;
      response.end('redirected');
    });
    const redirectedPort = await listen(redirected);
    let originalBody = '';
    let observedSni = '';
    const original = createTlsServer({ key: fixtureKey, cert: fixtureCert, SNICallback: (servername, callback) => {
      observedSni = servername;
      callback(null, createSecureContext({ key: fixtureKey, cert: fixtureCert }));
    } }, (request, response) => {
      request.on('data', (chunk) => { originalBody += chunk; });
      request.on('end', () => response.writeHead(302, { Location: `https://token.rebind.test:${redirectedPort}/next` }).end());
    });
    const originalPort = await listen(original);
    const result = await postValidatedOutboundForm(`https://token.rebind.test:${originalPort}/token`, 'refresh_token=synthetic-token').catch((error) => error);
    expect(result.response.status).toBe(302);
    expect(originalBody).toContain('synthetic-token');
    expect(observedSni).toBe('token.rebind.test');
    expect(redirectedConnections).toBe(0);
    expect(resolutions).toBe(1);
    expect(resolver).toHaveBeenCalledTimes(1);
  }, 10000);

  it('rejects a trusted certificate issued for a different hostname', async () => {
    process.env.ALGA_EMAIL_DEV_DESTINATIONS = JSON.stringify({ 'wrong.rebind.test': ['127.0.0.1'] });
    httpsGlobalAgent.options.ca = fixtureCert;
    const dns = await import('node:dns/promises');
    vi.spyOn(dns.default, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
    let requests = 0;
    const server = createTlsServer({ key: fixtureKey, cert: fixtureCert }, (_request, response) => {
      requests += 1;
      response.end('unexpected');
    });
    const port = await listen(server);
    const error = await postValidatedOutboundForm(`https://wrong.rebind.test:${port}/token`, 'secret=never-sent').catch((value) => value);
    expect(error.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    expect(requests).toBe(0);
  }, 10000);
});
