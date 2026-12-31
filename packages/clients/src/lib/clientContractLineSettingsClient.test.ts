import { beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
vi.mock('./billingHelpers', () => ({
  getClientContractLineSettingsAsync: get,
  updateClientContractLineSettingsAsync: update,
}));

import {
  getClientContractLineSettingsAsync,
  updateClientContractLineSettingsAsync,
} from './clientContractLineSettingsClient';

describe('clientContractLineSettingsClient', () => {
  beforeEach(() => { get.mockReset(); update.mockReset(); });

  it('shares one in-flight read per client and refetches after it settles', async () => {
    get.mockResolvedValue({ a: 1 });
    const [r1, r2, r3] = await Promise.all([
      getClientContractLineSettingsAsync('c1'),
      getClientContractLineSettingsAsync('c1'),
      getClientContractLineSettingsAsync('c2'),
    ]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(r1).toBe(r2);
    expect(r3).toEqual({ a: 1 });
    await getClientContractLineSettingsAsync('c1');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('a save invalidates an in-flight read so later reads refetch', async () => {
    let release!: (v: unknown) => void;
    get.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    get.mockResolvedValueOnce({ fresh: true });
    update.mockResolvedValue({ success: true });
    const stale = getClientContractLineSettingsAsync('c1');
    await updateClientContractLineSettingsAsync('c1', null);
    const fresh = await getClientContractLineSettingsAsync('c1');
    expect(fresh).toEqual({ fresh: true });
    release({ stale: true });
    await stale;
    expect(get).toHaveBeenCalledTimes(2);
  });
});
