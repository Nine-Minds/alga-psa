import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { VaultSecretProvider } from './secrets/VaultSecretProvider';
import { resolveVaultToken } from './vaultToken';

let directory: string;
let tokenFile: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'vault-token-'));
  tokenFile = join(directory, 'token');
  vi.stubEnv('VAULT_TOKEN', '');
  vi.stubEnv('VAULT_TOKEN_FILE', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe('resolveVaultToken', () => {
  it('keeps using VAULT_TOKEN when no file is configured', async () => {
    vi.stubEnv('VAULT_TOKEN', 'fixed');
    expect(await resolveVaultToken()!()).toBe('fixed');
  });

  it('is null only when nothing is configured', () => {
    expect(resolveVaultToken()).toBeNull();
    vi.stubEnv('VAULT_TOKEN_FILE', tokenFile);
    expect(resolveVaultToken()).not.toBeNull();
  });

  it('prefers the file to VAULT_TOKEN, and an explicit token to both', async () => {
    vi.stubEnv('VAULT_TOKEN', 'fixed');
    vi.stubEnv('VAULT_TOKEN_FILE', tokenFile);
    await writeFile(tokenFile, 'from-file\n');
    expect(await resolveVaultToken()!()).toBe('from-file');
    expect(await resolveVaultToken('explicit')!()).toBe('explicit');
  });

  it('rejects a missing or empty file without falling back to VAULT_TOKEN', async () => {
    vi.stubEnv('VAULT_TOKEN', 'fixed');
    vi.stubEnv('VAULT_TOKEN_FILE', tokenFile);
    await expect(resolveVaultToken()!()).rejects.toThrow(/Cannot read the Vault token from VAULT_TOKEN_FILE/);
    await writeFile(tokenFile, '\n');
    await expect(resolveVaultToken()!()).rejects.toThrow(/is empty/);
  });
});

describe('VaultSecretProvider with VAULT_TOKEN_FILE', () => {
  let server: Server;
  const tokens: Array<string | string[] | undefined> = [];

  beforeEach(async () => {
    tokens.length = 0;
    server = createServer((request, response) => {
      tokens.push(request.headers['x-vault-token']);
      response.setHeader('content-type', 'application/json');
      // KV v2 reads carry the version, which a later write compare-and-sets against.
      response.end(JSON.stringify({ data: { data: { key: 'value' }, metadata: { version: 1 } } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('VAULT_ADDR', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('VAULT_APP_SECRET_PATH', 'kv/data/app/secrets');
    vi.stubEnv('VAULT_TENANT_SECRET_PATH_TEMPLATE', 'kv/data/tenants/{tenantId}/secrets');
    vi.stubEnv('VAULT_TOKEN_FILE', tokenFile);
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  it('sends a renewed token to Vault without being rebuilt', async () => {
    await writeFile(tokenFile, 'first\n');
    const provider = new VaultSecretProvider();
    expect(await provider.getTenantSecret('tenant-1', 'key')).toBe('value');
    await writeFile(tokenFile, 'renewed\n');
    expect(await provider.getTenantSecret('tenant-1', 'key')).toBe('value');
    await provider.setTenantSecret('tenant-1', 'other', 'x');
    expect(tokens).toEqual(['first', 'renewed', 'renewed', 'renewed']);
  });
});
