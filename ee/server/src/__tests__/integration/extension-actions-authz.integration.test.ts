import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

const provisioning = vi.hoisted(() => ({ enqueue: vi.fn(async () => ({ enqueued: true })) }));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('next/headers.js', async () => (await import('./helpers/extensionAuthHarness')).headersMock());
vi.mock('../../../../../packages/auth/src/lib/getSession', async () =>
  (await import('./helpers/extensionAuthHarness')).getSessionMock());
vi.mock('../../lib/extensions/runtime/provision', async (original: any) => ({
  ...(await original()),
  enqueueProvisioningWorkflow: provisioning.enqueue,
}));
// Only schedule clean-up uses the job runner, and importing it loads every job handler.
vi.mock('server/src/lib/jobs/initializeJobRunner', () => ({ getJobRunnerInstance: vi.fn(), initializeJobRunner: vi.fn() }));

import { registerServerLocaleResolver } from '@alga-psa/ui/lib/i18n/serverOnly';
import { listClientPortalMenuItemsForTenant } from '../../lib/actions/clientPortalExtActions';
import { listAppMenuItemsForTenant } from '../../lib/actions/extMenuActions';
import {
  getExtensionSecretsMetadata, getExtensionSettings, resetExtensionSettings, updateExtensionSecrets, updateExtensionSettings,
} from '../../lib/actions/extensionActions';
import { getInstallInfo, reprovisionExtension } from '../../lib/actions/extensionDomainActions';
import {
  bootExtensionAuth, manifest, signIn, signOut, type ExtensionAuthHarness,
} from './helpers/extensionAuthHarness';

let h: ExtensionAuthHarness;
const registryId = randomUUID();
const installId = randomUUID();

beforeAll(async () => {
  process.env.EXT_DOMAIN_ROOT = 'ext.example.test';
  h = await bootExtensionAuth();
  const versionId = randomUUID();
  await h.db('extension_registry').insert({ id: registryId, publisher: 'Acme', name: 'widgets' });
  await h.db('extension_version').insert({
    id: versionId, registry_id: registryId, version: '1.0.0', runtime: 'wasm-js@1', main_entry: 'main',
    ui: JSON.stringify(JSON.parse(manifest()).ui),
  });
  await h.db('extension_bundle').insert({ id: randomUUID(), version_id: versionId, content_hash: `sha256:${'a'.repeat(64)}` });
  await h.db('tenant_extension_install').insert({
    id: installId, tenant_id: h.tenant, registry_id: registryId, version_id: versionId, is_enabled: true, status: 'enabled',
  });
});
beforeEach(async () => {
  signOut();
  registerServerLocaleResolver(null);
  provisioning.enqueue.mockClear();
  await h.db('tenant_extension_install_config').where({ install_id: installId }).del();
  await h.db('tenant_extension_install_secrets').where({ install_id: installId }).del();
  await h.db('tenant_extension_install').where({ id: installId }).update({ runner_domain: null });
  await h.db('tenant_extension_install_config').insert({
    install_id: installId, tenant_id: h.tenant, config: JSON.stringify({ color: 'blue' }), providers: '[]', version: 'v1',
  });
  await h.db('tenant_extension_install_secrets').insert({
    install_id: installId, tenant_id: h.tenant, ciphertext: 'sealed', version: 'v1',
  });
});
afterAll(async () => { await h?.db.destroy(); });

/** Everything these actions could change. */
const stored = async () => ({
  config: await h.db('tenant_extension_install_config').where({ install_id: installId }),
  secrets: await h.db('tenant_extension_install_secrets').where({ install_id: installId }),
  install: await h.db('tenant_extension_install').where({ id: installId }),
});

async function expectNothingWritten(run: () => Promise<void>) {
  const before = await stored();
  await run();
  expect(await stored()).toEqual(before);
  expect(provisioning.enqueue).not.toHaveBeenCalled();
}

const settingsWrites: Array<[string, (id: string) => Promise<{ success: boolean; error?: string }>]> = [
  ['updateExtensionSettings', (id) => updateExtensionSettings(id, { color: 'red' })],
  ['resetExtensionSettings', (id) => resetExtensionSettings(id)],
  ['updateExtensionSecrets', (id) => updateExtensionSecrets(id, { token: 'new' })],
  ['updateExtensionSecrets (clear)', (id) => updateExtensionSecrets(id, {}, { clear: true })],
];
const settingsReads: Array<[string, (id: string) => Promise<unknown>]> = [
  ['getExtensionSettings', (id) => getExtensionSettings(id)],
  ['getExtensionSecretsMetadata', (id) => getExtensionSecretsMetadata(id)],
];

describe('extension settings and secrets', () => {
  // The unknown id proves a refused caller cannot learn whether an extension is installed.
  describe.each(settingsWrites)('%s', (_name, call) => {
    it.each(['client', 'staff', 'reader'] as const)('refuses a %s user and writes nothing', (who) =>
      expectNothingWritten(async () => {
        signIn(h[who]);
        for (const id of [registryId, randomUUID()]) {
          expect(await call(id)).toEqual({
            success: false, error: 'Insufficient permissions', messageKey: 'common:errors.auth.insufficientPermissions',
          });
        }
      }));

    it('tells a refused caller why in their own language, for a known and an unknown extension alike', () =>
      expectNothingWritten(async () => {
        registerServerLocaleResolver(async () => 'de');
        signIn(h.reader);
        for (const id of [registryId, randomUUID()]) {
          expect(await call(id)).toMatchObject({ success: false, error: 'Unzureichende Berechtigungen' });
        }
      }));

    it('names a missing extension in the language of a caller who may write', () => expectNothingWritten(async () => {
      registerServerLocaleResolver(async () => 'de');
      signIn(h.publisher);
      expect(await call(randomUUID())).toMatchObject({ success: false, error: 'Erweiterung nicht gefunden' });
    }));

    it('works with extension:write', async () => {
      signIn(h.publisher);
      const before = await stored();
      expect(await call(registryId)).toMatchObject({ success: true });
      expect(await stored()).not.toEqual(before);
    });
  });

  describe.each(settingsReads)('%s', (_name, call) => {
    it.each(['client', 'staff'] as const)('refuses a %s user', async (who) => {
      signIn(h[who]);
      for (const id of [registryId, randomUUID()]) {
        await expect(call(id)).rejects.toThrow('Insufficient permissions');
      }
    });
  });

  it('are readable with extension:read', async () => {
    signIn(h.reader);
    expect(await getExtensionSettings(registryId)).toEqual({ color: 'blue' });
    expect(await getExtensionSecretsMetadata(registryId)).toMatchObject({ installId, hasEnvelope: true });
  });
});

describe('reprovisionExtension', () => {
  it.each(['client', 'staff', 'reader'] as const)('refuses a %s user before looking anything up', (who) =>
    expectNothingWritten(async () => {
      signIn(h[who]);
      for (const id of [registryId, randomUUID()]) {
        await expect(reprovisionExtension(id)).rejects.toThrow('Insufficient permissions');
      }
    }));

  it('refuses a caller without a session who names a tenant', () => expectNothingWritten(async () => {
    signOut(h.tenant);
    await expect(reprovisionExtension(registryId)).rejects.toMatchObject({ name: 'AuthenticationError' });
  }));

  it('works with extension:write', async () => {
    signIn(h.publisher);
    const { domain } = await reprovisionExtension(registryId);
    expect((await stored()).install[0].runner_domain).toBe(domain);
    expect(provisioning.enqueue).toHaveBeenCalledWith({ tenantId: h.tenant, extensionId: registryId, installId });
  });
});

describe('opening installed extensions', () => {
  it.each([
    ['getInstallInfo', () => getInstallInfo(registryId)],
    ['listAppMenuItemsForTenant', () => listAppMenuItemsForTenant()],
    ['listClientPortalMenuItemsForTenant', () => listClientPortalMenuItemsForTenant()],
  ] as Array<[string, () => Promise<unknown>]>)('%s refuses a caller without a session who names a tenant', async (_name, call) => {
    signOut(h.tenant);
    await expect(call()).rejects.toMatchObject({ name: 'AuthenticationError' });
  });

  it('works for staff without any extension permission', async () => {
    signIn(h.staff);
    expect(await getInstallInfo(registryId)).toMatchObject({ install_id: installId, tenant_id: h.tenant });
    expect(await listAppMenuItemsForTenant()).toEqual([{ id: registryId, label: 'Acme staff' }]);
  });

  it('works for a client-portal user', async () => {
    signIn(h.client);
    expect(await getInstallInfo(registryId)).toMatchObject({ install_id: installId, tenant_id: h.tenant });
    expect(await listClientPortalMenuItemsForTenant()).toEqual([{ id: registryId, label: 'Acme portal' }]);
  });
});
