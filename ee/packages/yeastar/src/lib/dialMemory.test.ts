import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@alga-psa/event-bus', () => ({ getRedisConfig: () => ({ url: 'redis://x', prefix: 'alga-psa:' }) }));

import type { CanonicalCallRecord } from '@alga-psa/telephony/types';
import { mapYeastarCallEnd } from './events';
import {
  applyYeastarDialedNumber,
  recallYeastarDial,
  rememberYeastarDial,
  yeastarDialKey,
  YEASTAR_DIAL_MEMORY_TTL_SECONDS,
} from './dialMemory';
import type { YeastarTokenStore } from './pbx/token';

const TENANT = 'tenant-1';
const USER = 'user-ada';

/** The shared store, reduced to what the dial memory uses. */
class FakeStore implements YeastarTokenStore {
  values = new Map<string, { value: string; ttlSeconds: number }>();
  failures: 'none' | 'read' | 'write' = 'none';

  async get(key: string): Promise<string | null> {
    if (this.failures === 'read') throw new Error('redis down');
    return this.values.get(key)?.value ?? null;
  }

  async setWithTtl(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (this.failures === 'write') throw new Error('redis down');
    this.values.set(key, { value, ttlSeconds });
  }

  async del(key: string): Promise<void> {
    this.values.delete(key);
  }

  async acquireLock(): Promise<boolean> {
    return true;
  }

  async releaseLock(): Promise<void> {}
}

const CONFIG = {
  extensions: [
    { extension: '1000', pbxDisplayName: 'Ada Byron', pbxEmail: 'ada@msp.test', userId: USER, mappedBy: 'auto' as const },
  ],
};

/** The 30012 a German PBX pushes after a call placed from AlgaPSA. */
function germanOutbound(callTo: string): CanonicalCallRecord {
  const record = mapYeastarCallEnd(
    {
      call_id: 'call-1800',
      type: 'outbound',
      call_from: '1000',
      call_to: callTo,
      time_start: '2026-12-05 15:00:00',
      call_duration: 95,
      talk_duration: 80,
      status: 'ANSWERED',
    },
    { config: CONFIG, defaultCountryCode: 'DE' },
  );
  expect(record).not.toBeNull();
  return record!;
}

let store: FakeStore;

beforeEach(() => {
  store = new FakeStore();
});

describe('yeastar dial memory', () => {
  it('T009: a dial is recorded under the tenant, user and exact digits', async () => {
    await rememberYeastarDial(TENANT, { userId: USER, e164: '+15552468135' }, store);

    expect([...store.values.keys()]).toEqual([yeastarDialKey(TENANT, USER, '15552468135')]);
    expect(store.values.get(yeastarDialKey(TENANT, USER, '15552468135'))).toEqual({
      value: '+15552468135',
      ttlSeconds: YEASTAR_DIAL_MEMORY_TTL_SECONDS,
    });
    // The PBX reports the bare digits it was asked to dial.
    await expect(recallYeastarDial(TENANT, USER, '15552468135', store)).resolves.toBe('+15552468135');
  });

  it('T009: another user, another tenant or other digits do not borrow the dial', async () => {
    await rememberYeastarDial(TENANT, { userId: USER, e164: '+15552468135' }, store);

    await expect(recallYeastarDial(TENANT, 'user-other', '15552468135', store)).resolves.toBeNull();
    await expect(recallYeastarDial('tenant-2', USER, '15552468135', store)).resolves.toBeNull();
    await expect(recallYeastarDial(TENANT, USER, '15552468136', store)).resolves.toBeNull();
    await expect(recallYeastarDial(TENANT, USER, null, store)).resolves.toBeNull();
  });

  it('T009: a German tenant s dial to +15552468135 is attributed to the number dialled', async () => {
    // Without the memory the digits read as a possible German mobile, so the
    // intent for +15552468135 never matches and the call lands on nobody.
    const record = germanOutbound('15552468135');
    expect(record.calleeNumber?.e164).toBe('+4915552468135');

    await rememberYeastarDial(TENANT, { userId: USER, e164: '+15552468135' }, store);
    const resolved = await applyYeastarDialedNumber(TENANT, record, store);

    expect(resolved.calleeNumber).toEqual({ raw: '15552468135', e164: '+15552468135' });
    // Only the reading changes; the ledger still keeps what the PBX said.
    expect(resolved.providerCallId).toBe(record.providerCallId);
    expect(resolved.callerNumber).toEqual(record.callerNumber);
  });

  it('T009: a number dialled on the phone itself keeps the tenant-country reading', async () => {
    const record = germanOutbound('03012345678');
    expect(record.calleeNumber?.e164).toBe('+493012345678');

    // Nothing was dialled from AlgaPSA, so there is nothing to prefer.
    const resolved = await applyYeastarDialedNumber(TENANT, record, store);
    expect(resolved).toBe(record);
    expect(resolved.calleeNumber?.e164).toBe('+493012345678');
  });

  it('T009: inbound calls and calls from an unmapped extension are left alone', async () => {
    await rememberYeastarDial(TENANT, { userId: USER, e164: '+15552468135' }, store);

    const inbound = mapYeastarCallEnd(
      { call_id: 'call-1', type: 'inbound', call_from: '15552468135', call_to: '1000', status: 'ANSWERED' },
      { config: CONFIG, defaultCountryCode: 'DE' },
    )!;
    await expect(applyYeastarDialedNumber(TENANT, inbound, store)).resolves.toBe(inbound);

    const unmapped = { ...germanOutbound('15552468135'), organizerUserId: null };
    await expect(applyYeastarDialedNumber(TENANT, unmapped, store)).resolves.toBe(unmapped);
  });

  it('T009: a store outage never fails the dial or the delivery', async () => {
    store.failures = 'write';
    await expect(rememberYeastarDial(TENANT, { userId: USER, e164: '+15552468135' }, store)).resolves.toBeUndefined();

    store.failures = 'read';
    const record = germanOutbound('15552468135');
    const resolved = await applyYeastarDialedNumber(TENANT, record, store);
    expect(resolved.calleeNumber?.e164).toBe('+4915552468135');
  });
});
