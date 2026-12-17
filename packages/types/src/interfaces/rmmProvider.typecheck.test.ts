import { describe, expect, it } from 'vitest';
import type { Asset, RmmProvider } from './asset.interfaces';

describe('RmmProvider', () => {
  it('accepts tacticalrmm', () => {
    const provider: RmmProvider = 'tacticalrmm';
    expect(provider).toBe('tacticalrmm');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('tacticalrmm');
  });

  it('accepts xcitium', () => {
    const provider: RmmProvider = 'xcitium';
    expect(provider).toBe('xcitium');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('xcitium');
  });

  it('accepts action1', () => {
    const provider: RmmProvider = 'action1';
    expect(provider).toBe('action1');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('action1');
  });

  it('accepts tanium', () => {
    const provider: RmmProvider = 'tanium';
    expect(provider).toBe('tanium');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('tanium');
  });

  it('accepts levelio', () => {
    const provider: RmmProvider = 'levelio';
    expect(provider).toBe('levelio');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('levelio');
  });

  it('accepts huntress', () => {
    const provider: RmmProvider = 'huntress';
    expect(provider).toBe('huntress');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('huntress');
  });

  it('accepts unifi', () => {
    const provider: RmmProvider = 'unifi';
    expect(provider).toBe('unifi');

    const asset: Partial<Asset> = { rmm_provider: provider };
    expect(asset.rmm_provider).toBe('unifi');
  });
});
