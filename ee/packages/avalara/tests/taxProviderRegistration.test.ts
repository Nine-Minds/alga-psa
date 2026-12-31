/** How packages/billing finds Avalara: Enterprise builds only. */
import { afterEach, describe, expect, it, vi } from 'vitest';

async function load(edition: string) {
  vi.stubEnv('EDITION', edition);
  vi.stubEnv('NEXT_PUBLIC_EDITION', '');
  vi.resetModules();
  return import('@alga-psa/billing/lib/tax-provider/registry');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock('@alga-psa/ee-avalara/lib/taxProvider/index');
});

describe('registration', () => {
  it('resolves avalara in an Enterprise build', async () => {
    const registry = await load('enterprise');
    await expect(registry.findTaxProviderDefinition('avalara')).resolves.toMatchObject({ id: 'avalara' });
  });

  it('resolves nothing in a Community build, and never imports the module', async () => {
    const factory = vi.fn(() => ({ avalaraTaxProvider: { id: 'avalara' } }));
    vi.doMock('@alga-psa/ee-avalara/lib/taxProvider/index', factory);
    const registry = await load('community');
    await expect(registry.findTaxProviderDefinition('avalara')).resolves.toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });
});
