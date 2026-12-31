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
  vi.doUnmock('@enterprise/lib/tax-providers');
  vi.doUnmock('@alga-psa/ee-avalara/lib/taxProvider/index');
});

describe('registration', () => {
  it('resolves avalara in an Enterprise build', async () => {
    // `@enterprise` means the Community stub in some test lanes, so hand the
    // bridge the real Enterprise list whichever config runs this.
    vi.doMock('@enterprise/lib/tax-providers', () => vi.importActual('../../../server/src/lib/tax-providers/index'));
    const registry = await load('enterprise');
    await expect(registry.findTaxProviderDefinition('avalara')).resolves.toMatchObject({ id: 'avalara' });
  });

  it('resolves nothing in a Community build, and never imports the module', async () => {
    const list = vi.fn(() => ({ enterpriseTaxProviders: [{ id: 'avalara' }] }));
    const provider = vi.fn(() => ({ avalaraTaxProvider: { id: 'avalara' } }));
    // What the bridge would load, and the package behind it.
    vi.doMock('@enterprise/lib/tax-providers', list);
    vi.doMock('@alga-psa/ee-avalara/lib/taxProvider/index', provider);
    const registry = await load('community');
    await expect(registry.findTaxProviderDefinition('avalara')).resolves.toBeNull();
    expect(list).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });
});
