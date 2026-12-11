import { once } from 'node:events';
import { createServer, globalAgent as httpsGlobalAgent, type Server } from 'node:https';
import dns from 'node:dns/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { postImapOAuthToken } from '@alga-psa/shared/services/email/imapOauthToken';
import { fixtureCert, fixtureKey } from '../../../../../shared/services/net/outboundAddressPolicy.testCertificate';

const servers: Server[] = [];
const priorAllowlist = process.env.ALGA_EMAIL_DEV_DESTINATIONS;
const priorCa = httpsGlobalAgent.options.ca;
const priorNodeEnv = process.env.NODE_ENV;
let dnsLookup: ReturnType<typeof vi.spyOn> | undefined;

async function listen(server: Server): Promise<number> {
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
  if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = priorNodeEnv;
  dnsLookup?.mockRestore();
  dnsLookup = undefined;
});

describe('credential-bearing IMAP OAuth POST redirect handling', () => {
  it('stops at the redirect response and sends no form data to the redirected recipient', async () => {
    process.env.NODE_ENV = 'test';
    process.env.ALGA_EMAIL_DEV_DESTINATIONS = JSON.stringify({ 'token.rebind.test': ['127.0.0.1'] });
    dnsLookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
    httpsGlobalAgent.options.ca = fixtureCert;
    let originalBody = '';
    let redirectedConnections = 0;
    const recipient = createServer({ key: fixtureKey, cert: fixtureCert }, (_request, response) => {
      redirectedConnections += 1;
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ access_token: 'redirected-token' }));
    });
    const recipientPort = await listen(recipient);
    const original = createServer({ key: fixtureKey, cert: fixtureCert }, (request, response) => {
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { originalBody += chunk; });
      request.on('end', () => response.writeHead(302, { Location: `https://token.rebind.test:${recipientPort}/token` }).end());
    });
    const originalPort = await listen(original);

    await expect(postImapOAuthToken(
      `https://token.rebind.test:${originalPort}/token`,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'synthetic-refresh-credential',
        client_secret: 'synthetic-client-secret',
      })
    )).rejects.toMatchObject({ response: { status: 302 } });

    expect(originalBody).toContain('synthetic-refresh-credential');
    expect(originalBody).toContain('synthetic-client-secret');
    expect(redirectedConnections).toBe(0);
  });
});
