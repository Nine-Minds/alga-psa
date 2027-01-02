import { expect } from 'vitest';
import axios from 'axios';
import { EmulatorHost, type EmulatorPackage } from '@alga-psa/emulator-host';
import qbo from '../../../../../packages/emulators/qbo/src/index';
import xero from '../../../../../packages/emulators/xero/src/index';
import { XeroClientService, type XeroInvoicePayload } from '@alga-psa/integrations/lib/xero/xeroClientService';

/** Real vendor HTTP surfaces; all state and synthetic credentials die with the host. */
export async function startSeatExportEmulator(provider: 'qbo' | 'xero', secrets: Map<string, string>) {
  const writes: Array<{ url: string; body: any; status: number }> = [];
  const pkg = provider === 'qbo' ? qbo : xero;
  const observed: EmulatorPackage = {
    ...pkg,
    wire(router, core, env) {
      // Observe on the receiving server, including query and parsed JSON. The
      // standard host journal intentionally omits both; never capture OAuth.
      router.use((req, res, next) => {
        if (req.method === 'POST' && /\/invoices?$/i.test(req.path)) {
          res.once('finish', () => writes.push({ url: req.originalUrl, body: req.body, status: res.statusCode }));
        }
        next();
      });
      pkg.wire!(router, core as never, env);
    }
  };
  const host = new EmulatorHost({ emulators: [observed], controlPort: 0, ports: { [provider]: 0 } });
  const previousBase = process.env.XERO_API_BASE_URL;
  let removeGuard = () => {};
  const stop = async () => {
    removeGuard();
    if (previousBase === undefined) delete process.env.XERO_API_BASE_URL;
    else process.env.XERO_API_BASE_URL = previousBase;
    secrets.clear();
    await host.stop();
  };
  try {
    const running = await host.start();
    const base = `http://127.0.0.1:${running.ports[provider]}`;
    const control = `http://127.0.0.1:${running.controlPort}/control/${provider}`;
    const command = async (path: string, body: unknown) => {
      const response = await fetch(`${control}/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.ok).toBe(true);
      return result.result;
    };
    const guard = axios.interceptors.request.use(config => {
      if (new URL(config.url!, config.baseURL).origin !== base) throw new Error('Blocked external provider destination');
      config.maxRedirects = 0;
      return config;
    });
    removeGuard = () => axios.interceptors.request.eject(guard);
    let token: string;
    let contactId: string;
    let client: XeroClientService | undefined;
    const app = 'seat-export-mc19';
    const org = 'seat-org-mc19';
    if (provider === 'qbo') {
      await command('seed/client', { clientId: app, clientSecret: 'synthetic-secret' });
      token = (await command('actions/mint-tokens', { clientId: app })).access_token;
      contactId = (await command('seed/customer', { name: 'Seat export mc19' })).Id;
    } else {
      const redirectUri = `${base}/callback-mc19`;
      const scope = 'offline_access accounting.invoices accounting.contacts accounting.settings';
      await command('seed/application', { type: 'confidential', clientId: app, clientSecret: 'synthetic-secret', redirectUris: [redirectUri] });
      await command('seed/organisation', { tenantId: org, tenantName: 'Seat export mc19' });
      await command('actions/set-connections', { clientId: app, xeroTenantIds: [org] });
      contactId = (await command('seed/contact', { name: 'Seat export mc19', xeroTenantId: org })).ContactID;
      const authorize = await fetch(`${base}/identity/connect/authorize?${new URLSearchParams({
        client_id: app, redirect_uri: redirectUri, response_type: 'code', scope
      })}`, { redirect: 'manual' });
      expect(authorize.status).toBe(302);
      const exchange = await fetch(`${base}/connect/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: app, client_secret: 'synthetic-secret',
          redirect_uri: redirectUri, code: new URL(authorize.headers.get('location')!).searchParams.get('code')! })
      });
      expect(exchange.status).toBe(200);
      const tokens = await exchange.json();
      token = tokens.access_token;
      secrets.set('xero_client_id', app);
      secrets.set('xero_client_secret', 'synthetic-secret');
      secrets.set('xero_credentials', JSON.stringify({ [org]: {
        connectionId: org, xeroTenantId: org, accessToken: token, refreshToken: tokens.refresh_token,
        accessTokenExpiresAt: new Date(Date.now() + 3600000).toISOString(), scope
      } }));
      process.env.XERO_API_BASE_URL = `${base}/api.xro/2.0`;
      client = await XeroClientService.create('tenant-x', org);
    }
    const api = provider === 'qbo' ? `${base}/v3/company/realm-sim/invoice` : `${base}/api.xro/2.0/Invoices`;
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'xero-tenant-id': org };
    const read = async (id: string) => {
      // Xero returns two-decimal unit amounts unless the read asks for four:
      // https://developer.xero.com/documentation/guides/how-to-guides/rounding-in-xero#unit-prices
      const response = await fetch(provider === 'xero' ? `${api}/${id}?unitdp=4` : `${api}/${id}`, { headers });
      expect(response.status).toBe(200);
      const body = await response.json();
      return provider === 'qbo' ? body.Invoice : body.Invoices[0];
    };
    return {
      stop, writes, contactId, read,
      async write(invoice: any, previous?: any) {
        if (client) {
          const payload: XeroInvoicePayload = previous ? { ...invoice, externalInvoiceId: previous.InvoiceID } : invoice;
          const [result] = await client.createInvoices([payload]);
          expect(result.status).toBe('success');
          return result.raw;
        }
        const response = await fetch(previous ? `${api}?operation=update` : api, {
          method: 'POST', headers, body: JSON.stringify(previous
            ? { ...invoice, Id: previous.Id, SyncToken: previous.SyncToken } : invoice)
        });
        expect(response.status).toBe(200);
        return (await response.json()).Invoice;
      },
      async reject(wireInvoice: any) {
        const response = await fetch(provider === 'xero' ? `${api}?unitdp=4` : api, {
          method: 'POST', headers, body: JSON.stringify(provider === 'xero' ? { Invoices: [wireInvoice] } : wireInvoice)
        });
        expect(response.status).toBe(400);
        const body = await response.json();
        if (provider === 'qbo') expect(body.Fault.Error[0].code).toBe('6070');
        else expect(body).toMatchObject({ Type: 'ValidationException', Elements: [
          { ValidationErrors: [{ Message: expect.stringContaining('does not match the expected line total') }] }
        ] });
      },
      async journal() {
        const response = await fetch(`${control}/requests`);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.result.complete).toBe(true);
        return body.result.requests.filter((r: any) => /\/invoices?(\/|$)/i.test(r.path))
          .map((r: any) => ({ method: r.method, status: r.status }));
      }
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
