/**
 * Two AvaTax emulators, one standing in for Avalara's sandbox and one for
 * production, and a real filesystem secret store in a temporary directory.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import avalara, { type AvataxEmulatorCore } from '@alga-psa/emulator-avalara';
import { EmulatorHost } from '@alga-psa/emulator-host';
import type { TaxProvider } from '@alga-psa/billing/lib/tax-provider/types';
import { getSecretProviderInstance } from '@alga-psa/core/secrets';
import { AVALARA_CREDENTIALS_SECRET, serializeAvalaraCredentials, type AvalaraCredentials, type AvataxEnvironment } from '../src/lib/contracts';
import { createAvalaraTaxProviderDefinition } from '../src/lib/taxProvider/index';

export const ACCOUNTS: Record<AvataxEnvironment, AvalaraCredentials> = {
  sandbox: { accountId: '2000000001', licenseKey: 'sandbox-license-key', companyCode: 'DEFAULT', environment: 'sandbox' },
  production: { accountId: '2000000002', licenseKey: 'production-license-key', companyCode: 'PRODCO', environment: 'production' },
};

const HOSTS: Record<string, AvataxEnvironment> = { 'sandbox-rest.avatax.com': 'sandbox', 'rest.avatax.com': 'production' };

/** Lets a test change or replace one exchange. */
export type Intercept = (url: URL, init: RequestInit, send: () => Promise<Response>) => Promise<Response>;

export async function startHarness() {
  const directory = await mkdtemp(path.join(tmpdir(), 'avalara-secrets-'));
  Object.assign(process.env, { SECRET_FS_BASE_PATH: directory, SECRET_READ_CHAIN: 'filesystem', SECRET_WRITE_PROVIDER: 'filesystem' });
  delete process.env.AVATAX_API_BASE_URL;
  const secrets = await getSecretProviderInstance();

  const start = async () => {
    const host = new EmulatorHost({ emulators: [avalara], controlPort: 0, ports: { avalara: 0 } });
    const port = (await host.start()).ports.avalara;
    return { host, port, core: host.instance('avalara').core as AvataxEmulatorCore };
  };
  const emulators = { sandbox: await start(), production: await start() };

  const state: { intercept: Intercept | null } = { intercept: null };
  const routed = (async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    const environment = HOSTS[url.host];
    if (!environment) throw new Error(`Unexpected Avalara host ${url.host}`);
    const send = () => fetch(`http://127.0.0.1:${emulators[environment].port}${url.pathname}${url.search}`, init);
    return state.intercept ? state.intercept(url, init, send) : send();
  }) as typeof fetch;
  const definition = createAvalaraTaxProviderDefinition({ fetch: routed });

  const store = (tenant: string, value: AvalaraCredentials | string | null) =>
    secrets.setTenantSecret(tenant, AVALARA_CREDENTIALS_SECRET,
      value === null || typeof value === 'string' ? value : serializeAvalaraCredentials(value));

  return {
    secrets,
    definition,
    store,
    sandbox: emulators.sandbox.core,
    production: emulators.production.core,
    intercept(next: Intercept | null) { state.intercept = next; },
    async connect(tenant: string, environment: AvataxEnvironment = 'sandbox'): Promise<TaxProvider> {
      await store(tenant, ACCOUNTS[environment]);
      return definition.forTenant(tenant);
    },
    reset() {
      state.intercept = null;
      for (const [environment, { core }] of Object.entries(emulators)) {
        const { accountId, licenseKey, companyCode } = ACCOUNTS[environment as AvataxEnvironment];
        core.reset();
        Object.assign(core.config, { accountId, licenseKey });
        core.addCompany({ companyCode });
      }
    },
    async stop() {
      await Promise.all([emulators.sandbox.host.stop(), emulators.production.host.stop()]);
      await rm(directory, { recursive: true, force: true });
    },
  };
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;
