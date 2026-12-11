import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://x', prefix: 'alga-psa:' }) }));

import {
  claimYeastarExtensionRefresh,
  releaseYeastarExtensionRefresh,
  yeastarExtensionRefreshClaimKey,
} from './extensionRefresh';
import { YEASTAR_EXTENSION_REFRESH_INTERVAL_MS } from './providerState';
import type { YeastarTokenStore } from './pbx/token';

const TENANT = 'tenant-1';

/** The shared store reduced to its lock primitive (Redis SET NX PX). */
class FakeStore implements YeastarTokenStore {
  locks = new Map<string, number>();
  ttls: number[] = [];
  fail = false;

  async get(): Promise<string | null> {
    return null;
  }

  async setWithTtl(): Promise<void> {}

  async del(): Promise<void> {}

  async acquireLock(key: string, ttlMs: number): Promise<boolean> {
    if (this.fail) throw new Error('redis down');
    if ((this.locks.get(key) ?? 0) > Date.now()) return false;
    this.locks.set(key, Date.now() + ttlMs);
    this.ttls.push(ttlMs);
    return true;
  }

  async releaseLock(key: string): Promise<void> {
    if (this.fail) throw new Error('redis down');
    this.locks.delete(key);
  }
}

describe('yeastar extension-refresh claim', () => {
  let store: FakeStore;

  beforeEach(() => {
    store = new FakeStore();
  });

  it('F015: the first delivery claims the refresh and the rest do not', async () => {
    // The hazard this closes: a monitored trunk pushes four events per call,
    // and the stored sync stamp only moves when a sync succeeds.
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(true);
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(false);
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(false);
    expect(store.ttls).toEqual([YEASTAR_EXTENSION_REFRESH_INTERVAL_MS]);
  });

  it('F015: the claim is held for the refresh interval and is per tenant', async () => {
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(true);
    expect(await claimYeastarExtensionRefresh('tenant-2', store)).toBe(true);
    expect(store.locks.get(yeastarExtensionRefreshClaimKey(TENANT))).toBeGreaterThan(
      Date.now() + YEASTAR_EXTENSION_REFRESH_INTERVAL_MS - 1_000,
    );
  });

  it('F015: a released claim can be taken again, an unreleased one cannot', async () => {
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(true);
    await releaseYeastarExtensionRefresh(TENANT, store);
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(true);
  });

  it('F015: a store outage refuses the claim instead of queueing blind', async () => {
    store.fail = true;
    expect(await claimYeastarExtensionRefresh(TENANT, store)).toBe(false);
    // Releasing is best effort too: the claim lapses on its own.
    await expect(releaseYeastarExtensionRefresh(TENANT, store)).resolves.toBeUndefined();
  });

  it('keys are namespaced under the shared Redis prefix', () => {
    expect(yeastarExtensionRefreshClaimKey(TENANT)).toBe('alga-psa:yeastar:extension-refresh:tenant-1');
  });
});
