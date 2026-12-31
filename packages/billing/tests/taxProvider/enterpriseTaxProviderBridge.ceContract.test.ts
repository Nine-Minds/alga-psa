import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const provider = { id: 'ee-provider', forTenant: () => ({}) as never };

async function load(edition: { EDITION?: string; NEXT_PUBLIC_EDITION?: string }) {
  vi.stubEnv('EDITION', edition.EDITION ?? '');
  vi.stubEnv('NEXT_PUBLIC_EDITION', edition.NEXT_PUBLIC_EDITION ?? '');
  vi.resetModules();
  return {
    ...(await import('../../src/services/enterpriseTaxProviderBridge')),
    ...(await import('../../src/lib/tax-provider/registry')),
    ...(await import('../../src/lib/tax-provider/errors')),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@enterprise/lib/tax-providers');
  vi.resetModules();
});

describe('Community build', () => {
  it('supplies no providers and never imports the Enterprise module', async () => {
    const factory = vi.fn(() => ({ enterpriseTaxProviders: [provider] }));
    vi.doMock('@enterprise/lib/tax-providers', factory);
    const bridge = await load({});
    await expect(bridge.loadEnterpriseTaxProviders()).resolves.toEqual([]);
    await expect(bridge.findTaxProviderDefinition('ee-provider')).resolves.toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it('has a stub that supplies nothing', async () => {
    const stub = await import('@enterprise/lib/tax-providers');
    expect(stub.enterpriseTaxProviders).toEqual([]);
  });
});

describe('Enterprise build', () => {
  it.each([{ EDITION: 'ee' }, { EDITION: 'enterprise' }, { NEXT_PUBLIC_EDITION: 'enterprise' }])(
    'finds what the module supplies (%o)',
    async (edition) => {
      vi.doMock('@enterprise/lib/tax-providers', () => ({ enterpriseTaxProviders: [provider] }));
      const bridge = await load(edition);
      await expect(bridge.findTaxProviderDefinition('ee-provider')).resolves.toBe(provider);
    },
  );

  it('with an empty module supplies none, and a named provider is unavailable', async () => {
    const bridge = await load({ EDITION: 'ee' });
    await expect(bridge.loadEnterpriseTaxProviders()).resolves.toEqual([]);
    const error = await bridge.getTaxProvider('ee-provider', 'tenant-1').catch((e: unknown) => e);
    expect(bridge.isTaxProviderError(error)).toBe(true);
    expect(error).toMatchObject({ reason: 'provider_unavailable', kind: 'needs_attention' });
  });

  it('surfaces a failed import instead of reporting no provider', async () => {
    vi.doMock('@enterprise/lib/tax-providers', () => { throw new Error('module missing'); });
    const bridge = await load({ EDITION: 'ee' });
    await expect(bridge.loadEnterpriseTaxProviders()).rejects.toThrow();
    await expect(bridge.findTaxProviderDefinition('ee-provider')).rejects.toThrow();
    const error = await bridge.getTaxProvider('ee-provider', 'tenant-1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(bridge.isTaxProviderError(error)).toBe(false);
  });
});

describe('static: one door to the Enterprise module', () => {
  const root = path.resolve(__dirname, '../../src');
  const importsIt = /(?:from\s+|import\(\s*|require\(\s*)['"]@enterprise\/lib\/tax-providers['"]/g;
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(path.join(dir, entry.name))
      : /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path.join(dir, entry.name)] : []);

  it('is the bridge, with a single dynamic import', () => {
    const importers = walk(root).filter((file) => readFileSync(file, 'utf8').match(importsIt));
    expect(importers.map((file) => path.relative(root, file))).toEqual(['services/enterpriseTaxProviderBridge.ts']);
    expect(readFileSync(importers[0], 'utf8').match(importsIt)).toHaveLength(1);
  });

  it('keeps the fake provider out of production code', () => {
    const importers = walk(root)
      .filter((file) => !file.includes(`${path.sep}test-utils${path.sep}`))
      .filter((file) => readFileSync(file, 'utf8').includes('fakeTaxProvider'));
    expect(importers).toEqual([]);
  });
});
