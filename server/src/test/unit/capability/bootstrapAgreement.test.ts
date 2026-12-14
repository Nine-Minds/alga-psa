import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerFeatureFlagChecker, type FeatureFlagEvaluation } from '@alga-psa/core/features';
import {
  admits,
  registerCapabilityEligibility,
  registerCapabilityParticipation,
  resolveClientCapability,
  serves,
} from '@alga-psa/core/capability';
import { clearCapabilityCache, resetCapabilityRegistry } from '@alga-psa/core/capability/testing';
import { resolveCapabilityBootstrap } from '../../../lib/capability/bootstrap';

const flag = vi.fn<() => Promise<boolean | FeatureFlagEvaluation>>();

describe('server/client agreement through the bootstrap', () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('alga.core.featureFlagChecker')];
    resetCapabilityRegistry();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.stubEnv('FORCE_CAPABILITIES', '');
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'false');
    vi.stubEnv('DISABLE_FEATURE_FLAGS', 'false');
    flag.mockReset();
    registerFeatureFlagChecker(flag);
    registerCapabilityEligibility('co-managed', async ({ tenantId }) => tenantId === 'internal');
    registerCapabilityParticipation('co-managed', async ({ tenantIds }) => tenantIds.filter((t) => t === 'internal'));
    clearCapabilityCache();
  });

  it.each([
    ['internal', true],
    ['control', false],
  ])('tenant %s: the client decision equals the server decision', async (tenant, expected) => {
    flag.mockResolvedValue(true);
    const bootstrap = await resolveCapabilityBootstrap(tenant);
    const client = resolveClientCapability({ capability: 'co-managed', bootstrap });
    expect(client).toMatchObject({ enabled: expected, admitted: expected, resolved: true });
    expect(client.enabled).toBe((await serves('co-managed', tenant)).served);
    expect(client.admitted).toBe((await admits('co-managed', tenant)).admitted);
    expect(flag).not.toHaveBeenCalled();
  });

  it('forced off closes both sides', async () => {
    flag.mockResolvedValue(true);
    vi.stubEnv('FORCE_CAPABILITIES', 'co-managed:off');
    const bootstrap = await resolveCapabilityBootstrap('internal');
    expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({ enabled: false, admitted: false });
  });

  describe('co-managed-seat rides the same bootstrap with its own answer', () => {
    beforeEach(() => {
      registerCapabilityEligibility('co-managed-seat', async ({ tenantId }) => tenantId === 'seated');
      registerCapabilityParticipation('co-managed-seat', async ({ tenantIds }) => tenantIds.filter((t) => t === 'seated'));
      clearCapabilityCache();
    });

    it.each([
      ['seated', true, false],
      ['internal', false, true],
      ['control', false, false],
    ])('tenant %s: seat %s, workspace %s, client equals server', async (tenant, seat, workspace) => {
      flag.mockResolvedValue(true);
      const bootstrap = await resolveCapabilityBootstrap(tenant);
      expect(bootstrap).toMatchObject({
        'capability:co-managed-seat': seat,
        'capability:co-managed-seat:admit': seat,
        'capability:co-managed': workspace,
        'capability:co-managed:admit': workspace,
      });
      const client = resolveClientCapability({ capability: 'co-managed-seat', bootstrap });
      expect(client).toMatchObject({ enabled: seat, admitted: seat, resolved: true });
      expect(client.enabled).toBe((await serves('co-managed-seat', tenant)).served);
      expect(client.admitted).toBe((await admits('co-managed-seat', tenant)).admitted);
    });

    it('co-managed-seat:off closes the seat keys and leaves the co-managed keys alone', async () => {
      flag.mockResolvedValue(true);
      const before = await resolveCapabilityBootstrap('internal');
      vi.stubEnv('FORCE_CAPABILITIES', 'co-managed-seat:off');
      const seated = await resolveCapabilityBootstrap('seated');
      expect(resolveClientCapability({ capability: 'co-managed-seat', bootstrap: seated })).toMatchObject({
        enabled: false, admitted: false, resolved: true,
      });
      const after = await resolveCapabilityBootstrap('internal');
      expect(after).toEqual(before);
      expect(after).toMatchObject({ 'capability:co-managed': true, 'capability:co-managed:admit': true });
    });

    it('co-managed-seat:on opens the seat keys, and co-managed still fails admission closed', async () => {
      flag.mockRejectedValue(new Error('down'));
      vi.stubEnv('FORCE_CAPABILITIES', 'co-managed-seat:on');
      const bootstrap = await resolveCapabilityBootstrap('control');
      expect(resolveClientCapability({ capability: 'co-managed-seat', bootstrap })).toMatchObject({
        enabled: true, admitted: true, resolved: true,
      });
      expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({
        enabled: false, admitted: false, resolved: true,
      });
      expect(flag).not.toHaveBeenCalled();
    });
  });

  it('bootstraps capability keys only, and never consults the flag checker', async () => {
    flag.mockRejectedValue(new Error('down'));
    const bootstrap = await resolveCapabilityBootstrap('internal');
    expect(Object.keys(bootstrap).sort()).toEqual([
      'capability:co-managed', 'capability:co-managed-seat', 'capability:co-managed-seat:admit', 'capability:co-managed:admit',
    ]);
    expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({
      enabled: true, admitted: true, resolved: true,
    });
    expect(flag).not.toHaveBeenCalled();
  });

  it('a participating tenant with no entitlement stays served while admission closes', async () => {
    registerCapabilityEligibility('co-managed', async () => false);
    clearCapabilityCache();
    const bootstrap = await resolveCapabilityBootstrap('internal');
    expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({
      enabled: true, admitted: false, resolved: true,
    });
    expect((await admits('co-managed', 'internal')).reasons.admitted).toBe('not-eligible');
  });

  it('no tenant yields an empty bootstrap and an unresolved, closed client', async () => {
    const bootstrap = await resolveCapabilityBootstrap(null);
    expect(bootstrap).toEqual({});
    expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({ enabled: false, resolved: false });
  });
});
