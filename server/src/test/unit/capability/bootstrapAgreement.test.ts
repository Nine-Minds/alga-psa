import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerFeatureFlagChecker, type FeatureFlagEvaluation } from '@alga-psa/core/features';
import {
  admits,
  registerCapabilityEligibility,
  registerCapabilityParticipation,
  CAPABILITY_KEYS,
  resolveClientCapability,
  serves,
} from '@alga-psa/core/capability';
import { clearCapabilityCache, resetCapabilityRegistry } from '@alga-psa/core/capability/testing';
import { resolveCapabilityBootstrap } from '../../../lib/capability/bootstrap';

const flag = vi.fn<(name?: string) => Promise<boolean | FeatureFlagEvaluation>>();

/** co-managed and co-managed-seat carry no release flag: the only flag the gate ever reads is ticket-conversations'. */
const onlyTicketConversationsAskedTheFlag = () =>
  expect(flag.mock.calls.every(([name]) => name === 'ticket-conversations')).toBe(true);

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
    onlyTicketConversationsAskedTheFlag();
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
      onlyTicketConversationsAskedTheFlag();
    });
  });

  it('bootstraps capability keys only (no raw flag value), and only ticket-conversations consults the flag checker', async () => {
    flag.mockRejectedValue(new Error('down'));
    const bootstrap = await resolveCapabilityBootstrap('internal');
    expect(Object.keys(bootstrap).sort()).toEqual([
      ...CAPABILITY_KEYS.flatMap((key) => [`capability:${key}`, `capability:${key}:admit`]),
    ].sort());
    expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({
      enabled: true, admitted: true, resolved: true,
    });
    onlyTicketConversationsAskedTheFlag();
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

  describe('ticket-conversations', () => {
    const TC = 'ticket-conversations' as const;

    it('every capability key is bootstrapped from one evaluation each, with no raw flag value', async () => {
      flag.mockResolvedValue(true);
      const bootstrap = await resolveCapabilityBootstrap('control');
      expect(Object.keys(bootstrap).sort()).toEqual(
        CAPABILITY_KEYS.flatMap((key) => [`capability:${key}`, `capability:${key}:admit`]).sort(),
      );
      expect(Object.keys(bootstrap)).toContain('capability:ticket-conversations:admit');
      // Only ticket-conversations declares a flag, so it is the only capability that asks the flag layer.
      onlyTicketConversationsAskedTheFlag();
      expect(flag.mock.calls).toHaveLength(1);
    });

    it.each([
      ['flag on', true, { admitted: true, served: false }],
      ['flag off', false, { admitted: false, served: false }],
    ])('%s: the client decision equals the server decision', async (_label, on, expected) => {
      flag.mockResolvedValue(on);
      const bootstrap = await resolveCapabilityBootstrap('control');
      const client = resolveClientCapability({ capability: TC, bootstrap });
      expect(client).toMatchObject({ enabled: expected.served, admitted: expected.admitted, resolved: true });
      expect(client.enabled).toBe((await serves(TC, 'control')).served);
      expect(client.admitted).toBe((await admits(TC, 'control')).admitted);
    });

    it('ticket-conversations:off closes only that key', async () => {
      flag.mockResolvedValue(true);
      vi.stubEnv('FORCE_CAPABILITIES', 'ticket-conversations:off');
      const bootstrap = await resolveCapabilityBootstrap('internal');
      expect(resolveClientCapability({ capability: TC, bootstrap })).toMatchObject({ enabled: false, admitted: false });
      expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({ enabled: true, admitted: true });
      expect(bootstrap).not.toHaveProperty('ticket-conversations');
    });

    it('one failing key never drops the other', async () => {
      flag.mockResolvedValue(true);
      registerCapabilityParticipation(TC, async () => {
        throw new Error('db down');
      });
      const bootstrap = await resolveCapabilityBootstrap('internal');
      expect(bootstrap['capability:co-managed:admit']).toBe(true);
      expect(bootstrap['capability:ticket-conversations:admit']).toBe(true);
      expect(bootstrap['capability:ticket-conversations']).toBe(false); // participation error fails closed
    });
  });
});
