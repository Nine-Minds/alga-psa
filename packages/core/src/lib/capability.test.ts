import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger-universal', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import logger from './logger-universal';
import { registerFeatureFlagChecker } from './features';
import {
  CAPABILITY_KEYS,
  isCapabilityKey,
  activityServesCapability,
  admits,
  evaluateCapability,
  filterServed,
  forcedValue,
  invalidateCapability,
  parseForcedCapabilities,
  capabilityFeatureFlag,
  capabilityResolverStatus,
  registerCapabilityEligibility,
  registerCapabilityGate,
  registerCapabilityParticipation,
  resolveClientCapability,
  serves,
  UnknownCapabilityError,
  type CapabilityKey,
} from './capability';
import { clearCapabilityCache, resetCapabilityRegistry, snapshotCapabilityRegistry } from '../capability/testing';

const CAP: CapabilityKey = 'co-managed';
/**
 * The registered gates carry NO rollout flag (both capabilities shipped with 2.0), so `admits` is
 * forced ∥ eligibility. The flag term is still part of the engine for the next release, so the
 * tests that exercise it register this sample key on the gate and put the flagless gate back after.
 */
const FLAG = 'sample-release-flag';
const withGateFlag = () => registerCapabilityGate({ capability: CAP, featureFlag: FLAG });

const flagChecker = vi.fn<(flag: string, ctx: Record<string, unknown>) => Promise<boolean>>();
const eligibility = vi.fn<(ctx: { tenantId: string }) => Promise<boolean>>();
const participation = vi.fn<(ctx: { tenantIds: readonly string[] }) => Promise<ReadonlySet<string>>>();

function wire(opts: { flag?: boolean | Error | null; eligible?: boolean | Error | null; participating?: string[] | Error | null }) {
  flagChecker.mockReset();
  eligibility.mockReset();
  participation.mockReset();

  if (opts.flag === null || opts.flag === undefined) {
    // "no PostHog client": nothing registered. isFeatureFlagEnabled -> false.
    (globalThis as any)[Symbol.for('alga.core.featureFlagChecker')] = null;
  } else {
    flagChecker.mockImplementation(async () => {
      if (opts.flag instanceof Error) throw opts.flag;
      return opts.flag as boolean;
    });
    registerFeatureFlagChecker(flagChecker);
  }

  if (opts.eligible === null || opts.eligible === undefined) {
    registerCapabilityEligibility(CAP, null);
  } else {
    eligibility.mockImplementation(async () => {
      if (opts.eligible instanceof Error) throw opts.eligible;
      return opts.eligible as boolean;
    });
    registerCapabilityEligibility(CAP, eligibility);
  }

  if (opts.participating === null || opts.participating === undefined) {
    registerCapabilityParticipation(CAP, null);
  } else {
    participation.mockImplementation(async ({ tenantIds }) => {
      if (opts.participating instanceof Error) throw opts.participating;
      return new Set((opts.participating as string[]).filter((t) => tenantIds.includes(t)));
    });
    registerCapabilityParticipation(CAP, participation);
  }
}

describe('capabilityGate', () => {
  const env = { ...process.env };

  beforeEach(() => {
    delete process.env.FORCE_CAPABILITIES;
    delete process.env.DISABLE_FEATURE_FLAGS;
    delete process.env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
    process.env.CAPABILITY_CACHE_TTL_MS = '0';
    clearCapabilityCache();
    vi.mocked(logger.warn).mockClear();
    wire({});
  });

  afterEach(() => {
    process.env = { ...env };
    vi.useRealTimers();
  });

  describe('forced values', () => {
    it('forced on bypasses flag, eligibility and participation', async () => {
      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      wire({ flag: false, eligible: false, participating: [] });
      const d = await evaluateCapability(CAP, 't1');
      expect(d).toMatchObject({ admitted: true, served: true, forced: 'on', reasons: { admitted: 'forced-on', served: 'forced-on' } });
      expect(flagChecker).not.toHaveBeenCalled();
      expect(eligibility).not.toHaveBeenCalled();
      expect(participation).not.toHaveBeenCalled();
    });

    it('forced off closes even when flag, eligibility and participation are all true', async () => {
      process.env.FORCE_CAPABILITIES = 'co-managed:off';
      wire({ flag: true, eligible: true, participating: ['t1'] });
      const d = await evaluateCapability(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, served: false, forced: 'off' });
      expect(flagChecker).not.toHaveBeenCalled();
      expect(participation).not.toHaveBeenCalled();
    });

    it('a malformed value on the configured key forces off and warns', async () => {
      process.env.FORCE_CAPABILITIES = 'co-managed:maybe';
      wire({ flag: true, eligible: true, participating: ['t1'] });
      const d = await evaluateCapability(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, served: false, forced: 'off', reasons: { admitted: 'forced-malformed' } });
      expect(logger.warn).toHaveBeenCalled();
    });

    it('unknown keys are ignored silently', async () => {
      process.env.FORCE_CAPABILITIES = 'something-else:on,other:maybe';
      wire({ flag: true, eligible: true, participating: ['t1'] });
      const d = await evaluateCapability(CAP, 't1');
      expect(d).toMatchObject({ admitted: true, served: true, forced: null });
    });

    it('re-reads FORCE_CAPABILITIES when the raw string changes, even with a warm cache', async () => {
      process.env.CAPABILITY_CACHE_TTL_MS = '60000';
      wire({ flag: true, eligible: true, participating: ['t1'] });
      expect((await serves(CAP, 't1')).served).toBe(true);
      process.env.FORCE_CAPABILITIES = 'co-managed:off';
      expect((await serves(CAP, 't1')).served).toBe(false);
      delete process.env.FORCE_CAPABILITIES;
      expect((await serves(CAP, 't1')).served).toBe(true);
    });
  });

  describe('admits = eligibility, the registered gates carrying no flag', () => {
    it.each([
      // eligible, admitted, reason
      [true, true, 'open'],
      [false, false, 'not-eligible'],
    ] as const)('eligible=%s -> admitted=%s (%s)', async (eligible, admitted, reason) => {
      wire({ flag: false, eligible });
      const d = await admits(CAP, 't1');
      expect(d.admitted).toBe(admitted);
      expect(d.reasons.admitted).toBe(reason);
      // A registered checker is never consulted: there is no flag term to evaluate.
      expect(flagChecker).not.toHaveBeenCalled();
    });

    it('without an eligibility resolver nobody is admitted, and no flag is evaluated', async () => {
      wire({ flag: true });
      const d = await admits(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, reasons: { admitted: 'resolver-unregistered' } });
      expect(flagChecker).not.toHaveBeenCalled();
    });

    it('a flag checker that throws or is absent cannot close an eligible tenant', async () => {
      for (const flag of [new Error('posthog down'), null] as const) {
        wire({ flag, eligible: true });
        expect(await admits(CAP, 't1')).toMatchObject({ admitted: true, reasons: { admitted: 'open' } });
      }
    });

    it('a throwing eligibility resolver fails closed with eligibility-error', async () => {
      wire({ eligible: new Error('db down') });
      const d = await admits(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, reasons: { admitted: 'eligibility-error' } });
    });

    it('DISABLE_FEATURE_FLAGS=true does not imply admitted (eligibility still decides)', async () => {
      process.env.DISABLE_FEATURE_FLAGS = 'true';
      wire({ flag: null, eligible: false });
      expect((await admits(CAP, 't1')).admitted).toBe(false);
      wire({ flag: null });
      expect((await admits(CAP, 't1')).admitted).toBe(false);
    });
  });

  // The flag term stays in the engine for the next release: a gate that declares a flag gets
  // `admits = flag AND eligibility`, with the same fail-closed reasons.
  describe('admits = flag AND eligibility for a gate that declares one', () => {
    let restoreGate: () => void;
    beforeEach(() => { restoreGate = snapshotCapabilityRegistry(); withGateFlag(); });
    afterEach(() => restoreGate());

    it.each([
      // flag, eligible, admitted, reason
      [true, true, true, 'open'],
      [true, false, false, 'not-eligible'],
      [false, true, false, 'flag-off'],
      [false, false, false, 'flag-off'],
    ] as const)('flag=%s eligible=%s -> admitted=%s (%s)', async (flag, eligible, admitted, reason) => {
      wire({ flag, eligible });
      const d = await admits(CAP, 't1');
      expect(d.admitted).toBe(admitted);
      expect(d.reasons.admitted).toBe(reason);
    });

    it('flag true without an eligibility resolver is closed and never asks PostHog', async () => {
      wire({ flag: true });
      const d = await admits(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, reasons: { admitted: 'resolver-unregistered' } });
      expect(flagChecker).not.toHaveBeenCalled();
    });

    it('flag off never runs the eligibility resolver (no SQL for flag-off tenants)', async () => {
      wire({ flag: false, eligible: true });
      await admits(CAP, 't1');
      expect(eligibility).not.toHaveBeenCalled();
    });

    it('a throwing flag checker fails closed with flag-unavailable and does not escape', async () => {
      wire({ flag: new Error('posthog down'), eligible: true });
      const d = await admits(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, reasons: { admitted: 'flag-unavailable' } });
      expect(logger.warn).toHaveBeenCalledWith('capability_decision_failed', expect.objectContaining({ resolver: 'featureFlag', mode: 'admits' }));
    });

    it('no PostHog client (no checker registered) is unavailable rather than evaluated flag-off', async () => {
      wire({ flag: null, eligible: true });
      const d = await admits(CAP, 't1');
      expect(d).toMatchObject({ admitted: false, reasons: { admitted: 'flag-unavailable' } });
    });

    it('detailed registration does not admit a capability using a default-enabled flag fallback', async () => {
      const { FeatureFlags } = await import('./featureFlagRuntime');
      const flags = new FeatureFlags({ clientResolver: () => null });
      wire({ eligible: true });
      registerFeatureFlagChecker((flag, context) => flags.evaluate(flag, context));
      registerCapabilityGate({ capability: CAP, featureFlag: 'enable_time_tracking' });
      expect(await flags.isEnabled('enable_time_tracking', { tenantId: 't1' })).toBe(true);
      expect(await admits(CAP, 't1')).toMatchObject({ admitted: false, reasons: { admitted: 'flag-unavailable' } });
      expect(eligibility).not.toHaveBeenCalled();
    });
  });

  describe('serves = participation, no flag term', () => {
    it.each([
      [['t1'], true, 'open'],
      [[], false, 'not-participating'],
    ] as const)('participating=%j -> served=%s', async (participating, served, reason) => {
      wire({ participating: [...participating] });
      const d = await serves(CAP, 't1');
      expect(d.served).toBe(served);
      expect(d.reasons.served).toBe(reason);
    });

    it('unregistered participation is closed', async () => {
      const d = await serves(CAP, 't1');
      expect(d).toMatchObject({ served: false, reasons: { served: 'resolver-unregistered' } });
    });

    it('a throwing participation resolver fails closed with participation-error', async () => {
      wire({ participating: new Error('db down') });
      const d = await serves(CAP, 't1');
      expect(d).toMatchObject({ served: false, reasons: { served: 'participation-error' } });
    });

    it('is independent of the flag: flag false / throws / absent does not change served', async () => {
      for (const flag of [true, false, new Error('boom'), null] as const) {
        wire({ flag, eligible: false, participating: ['t1'] });
        expect((await serves(CAP, 't1')).served).toBe(true);
        expect(flagChecker).not.toHaveBeenCalled();
      }
    });
  });

  describe('admits vs serves divergence', () => {
    it('admitted without participating, and participating without admission', async () => {
      wire({ eligible: true, participating: [] });
      expect(await evaluateCapability(CAP, 't1')).toMatchObject({ admitted: true, served: false });
      wire({ eligible: false, participating: ['t1'] });
      expect(await evaluateCapability(CAP, 't1')).toMatchObject({ admitted: false, served: true });
    });

    it('a single-mode decision does not claim the other half', async () => {
      wire({ flag: true, eligible: true, participating: ['t1'] });
      expect((await admits(CAP, 't1')).reasons.served).toBe('not-evaluated');
      expect((await serves(CAP, 't1')).reasons.admitted).toBe('not-evaluated');
    });
  });

  describe('distinctId is tenant-only, for a gate that declares a flag', () => {
    let restoreGate: () => void;
    beforeEach(() => { restoreGate = snapshotCapabilityRegistry(); withGateFlag(); });
    afterEach(() => restoreGate());

    it('passes exactly { tenantId } to the flag checker', async () => {
      wire({ flag: true, eligible: true });
      await admits(CAP, 'tenant-abc');
      expect(flagChecker).toHaveBeenCalledTimes(1);
      expect(flagChecker).toHaveBeenCalledWith(FLAG, { tenantId: 'tenant-abc' });
      const ctx = flagChecker.mock.calls[0][1];
      expect(Object.keys(ctx)).toEqual(['tenantId']);
    });

    it('FeatureFlags derives distinctId tenant_<id> from a tenant-only context', async () => {
      const { FeatureFlags } = await import('./featureFlagRuntime');
      const isFeatureEnabled = vi.fn().mockResolvedValue(true);
      const ff = new FeatureFlags({ clientResolver: () => ({ isFeatureEnabled }) as any });
      registerFeatureFlagChecker((flag, ctx) => ff.isEnabled(flag, ctx));
      registerCapabilityEligibility(CAP, async () => true);
      await admits(CAP, 'abc');
      expect(isFeatureEnabled).toHaveBeenCalledWith(FLAG, 'tenant_abc', expect.objectContaining({ groups: { tenant: 'abc' } }));
    });
  });

  describe('filterServed', () => {
    it('never calls PostHog: a throwing flag checker is never invoked', async () => {
      wire({ flag: new Error('must not be called'), participating: ['a', 'c'] });
      await expect(filterServed(CAP, ['a', 'b', 'c'])).resolves.toEqual(['a', 'c']);
      expect(flagChecker).not.toHaveBeenCalled();
    });

    it('preserves input order, de-duplicates, and makes one participation call', async () => {
      wire({ participating: ['c', 'a'] });
      expect(await filterServed(CAP, ['c', 'a', 'b', 'a'])).toEqual(['c', 'a']);
      expect(participation).toHaveBeenCalledTimes(1);
      expect(participation.mock.calls[0][0].tenantIds).toEqual(['c', 'a', 'b']);
    });

    it('intersects defensively: a resolver cannot serve a tenant it was not asked about', async () => {
      participation.mockReset();
      participation.mockResolvedValue(new Set(['a', 'intruder']));
      registerCapabilityParticipation(CAP, participation);
      expect(await filterServed(CAP, ['a', 'b'])).toEqual(['a']);
    });

    it('closes everything when the resolver throws, and when unregistered', async () => {
      wire({ participating: new Error('db') });
      expect(await filterServed(CAP, ['a', 'b'])).toEqual([]);
      wire({});
      expect(await filterServed(CAP, ['a'])).toEqual([]);
    });

    it('honours the forced value for the whole batch', async () => {
      process.env.FORCE_CAPABILITIES = 'co-managed:on';
      expect(await filterServed(CAP, ['a', 'b'])).toEqual(['a', 'b']);
      process.env.FORCE_CAPABILITIES = 'co-managed:off';
      expect(await filterServed(CAP, ['a', 'b'])).toEqual([]);
    });
  });

  describe('caching', () => {
    beforeEach(() => {
      process.env.CAPABILITY_CACHE_TTL_MS = '30000';
      vi.useFakeTimers();
    });

    it('caches within the TTL and re-resolves after it expires', async () => {
      wire({ flag: true, eligible: true, participating: ['t1'] });
      await admits(CAP, 't1');
      await admits(CAP, 't1');
      expect(eligibility).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(29_999);
      await admits(CAP, 't1');
      expect(eligibility).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2);
      await admits(CAP, 't1');
      expect(eligibility).toHaveBeenCalledTimes(2);
    });

    it('TTL 0 disables caching', async () => {
      process.env.CAPABILITY_CACHE_TTL_MS = '0';
      wire({ participating: ['t1'] });
      await serves(CAP, 't1');
      await serves(CAP, 't1');
      expect(participation).toHaveBeenCalledTimes(2);
    });

    it('clamps the TTL to 300s', async () => {
      process.env.CAPABILITY_CACHE_TTL_MS = '99999999';
      wire({ participating: ['t1'] });
      await serves(CAP, 't1');
      vi.advanceTimersByTime(300_001);
      await serves(CAP, 't1');
      expect(participation).toHaveBeenCalledTimes(2);
    });

    it('two tenants with opposite decisions never share an entry', async () => {
      wire({ participating: ['a'] });
      expect((await serves(CAP, 'a')).served).toBe(true);
      expect((await serves(CAP, 'b')).served).toBe(false);
      expect((await serves(CAP, 'a')).served).toBe(true);
    });

    it('filterServed fills the same per-tenant entries serves reads', async () => {
      wire({ participating: ['a'] });
      await filterServed(CAP, ['a', 'b']);
      expect((await serves(CAP, 'a')).served).toBe(true);
      expect((await serves(CAP, 'b')).served).toBe(false);
      expect(participation).toHaveBeenCalledTimes(1);
    });

    it('invalidateCapability clears one tenant only', async () => {
      wire({ participating: ['a', 'b'] });
      await serves(CAP, 'a');
      await serves(CAP, 'b');
      invalidateCapability(CAP, 'a');
      await serves(CAP, 'a');
      await serves(CAP, 'b');
      expect(participation).toHaveBeenCalledTimes(3);
      invalidateCapability(CAP);
      await serves(CAP, 'b');
      expect(participation).toHaveBeenCalledTimes(4);
    });
  });

  it('an unknown capability is a programmer error and throws', async () => {
    await expect(admits('nope' as CapabilityKey, 't1')).rejects.toBeInstanceOf(UnknownCapabilityError);
  });

  describe('registerCapabilityGate merges, never replaces', () => {
    let restoreGate: () => void;
    beforeEach(() => { restoreGate = snapshotCapabilityRegistry(); });
    afterEach(() => restoreGate());

    it('re-registering the gate keeps resolvers registered separately', async () => {
      wire({ flag: true, eligible: true, participating: ['t1'] });
      registerCapabilityGate({ capability: CAP });
      expect(capabilityResolverStatus(CAP)).toEqual({ eligibility: 'registered', participation: 'registered' });
      expect((await evaluateCapability(CAP, 't1'))).toMatchObject({ admitted: true, served: true });
      expect(eligibility).toHaveBeenCalled();
      expect(participation).toHaveBeenCalled();
    });

    it('explicit undefined resolvers do not clear registered ones; a declared flag adds only the flag term', async () => {
      wire({ flag: true, eligible: true, participating: ['t1'] });
      registerCapabilityGate({ capability: CAP, featureFlag: 'some-other-flag', eligibility: undefined, participation: undefined });
      expect(capabilityFeatureFlag(CAP)).toBe('some-other-flag');
      expect(capabilityResolverStatus(CAP)).toEqual({ eligibility: 'registered', participation: 'registered' });
      await admits(CAP, 't1');
      expect(flagChecker).toHaveBeenCalledWith('some-other-flag', { tenantId: 't1' });
    });

    it('an empty flag is a programmer error, and the registered gates declare none', () => {
      expect(() => registerCapabilityGate({ capability: CAP, featureFlag: '' })).toThrow(/empty featureFlag/);
      expect(capabilityFeatureFlag(CAP)).toBeUndefined();
      expect(capabilityFeatureFlag('co-managed-seat')).toBeUndefined();
    });

    it('a resolver passed to the gate replaces that resolver only', async () => {
      wire({ eligible: false, participating: ['t1'] });
      const replacement = vi.fn(async () => true);
      registerCapabilityGate({ capability: CAP, eligibility: replacement });
      expect((await admits(CAP, 't1')).admitted).toBe(true);
      expect(replacement).toHaveBeenCalledWith({ tenantId: 't1' });
      expect((await serves(CAP, 't1')).served).toBe(true);
    });

    it('removing a resolver stays explicit', () => {
      wire({ eligible: true, participating: ['t1'] });
      registerCapabilityEligibility(CAP, null);
      expect(capabilityResolverStatus(CAP)).toEqual({ eligibility: 'unregistered', participation: 'registered' });
    });
  });

  it('the test hatch resets the real registry (its key matches the gate module)', async () => {
    wire({ eligible: true, participating: ['t1'] });
    expect(capabilityResolverStatus(CAP)).toEqual({ eligibility: 'registered', participation: 'registered' });
    resetCapabilityRegistry();
    expect(capabilityResolverStatus(CAP)).toEqual({ eligibility: 'unregistered', participation: 'unregistered' });
    expect(capabilityFeatureFlag(CAP)).toBeUndefined();
  });

  it('activityServesCapability returns the sentinel when closed and null when served', async () => {
    wire({});
    expect(await activityServesCapability(CAP, 't1')).toEqual({ skipped: true, capability: CAP });
    wire({ participating: ['t1'] });
    expect(await activityServesCapability(CAP, 't1')).toBeNull();
  });
});

describe('FORCE_CAPABILITIES parser and client/server forced-value parity', () => {
  const RAWS = [undefined, '', '   ', 'co-managed:on', 'co-managed:off', 'co-managed:ON', ' Co-Managed : Off ', 'co-managed:maybe', 'co-managed:', 'co-managed',
    'co-managed:on,co-managed:off', 'co-managed:on,co-managed:maybe', 'other:on', 'other:maybe', 'other:on,co-managed:off', ',,co-managed:on,,', '!!:on', 'co-managed:on:off'] as const;

  it('parses the grammar', () => {
    expect(parseForcedCapabilities('a:on, b:OFF ,,c:maybe,d')).toEqual({ values: { a: true, b: false }, malformed: ['c', 'd'] });
    expect(parseForcedCapabilities(undefined)).toEqual({ values: {}, malformed: [] });
    expect(parseForcedCapabilities('!!:on')).toEqual({ values: {}, malformed: [] });
  });

  it.each([
    ['co-managed:on', 'on'], ['co-managed:off', 'off'], ['CO-MANAGED:Off', 'off'],
    ['co-managed:maybe', 'malformed'], ['co-managed:', 'malformed'], ['co-managed', 'malformed'],
    ['other:on', null], ['', null], [undefined, null],
    ['co-managed:on,co-managed:maybe', 'malformed'], ['co-managed:on,co-managed:off', 'off'],
  ] as const)('forcedValue(%j) = %s', (raw, expected) => {
    expect(forcedValue(raw as string | undefined, 'co-managed')).toBe(expected);
  });

  /**
   * For every raw value, bootstrap presence, and resolver registration, the
   * server decision and the client state agree whenever the client can know
   * (forced or bootstrapped), and both close otherwise.
   */
  describe.each(RAWS)('raw=%j', (raw) => {
    describe.each([true, false])('gate resolvers registered=%s', (registered) => {
      describe.each([true, false])('bootstrap key present=%s', (bootstrapPresent) => {
        it('server decision == client state', async () => {
          clearCapabilityCache();
          process.env.CAPABILITY_CACHE_TTL_MS = '0';
          if (raw === undefined) delete process.env.FORCE_CAPABILITIES;
          else process.env.FORCE_CAPABILITIES = raw;
          // Resolvers that would admit/serve, to prove only a force can open when unregistered is false.
          if (registered) wire({ eligible: true, participating: ['t1'] });
          else wire({});

          const server = await evaluateCapability(CAP, 't1');
          // The bootstrap is built from the server decision, exactly as bootstrap.ts does.
          const bootstrap = bootstrapPresent
            ? { 'capability:co-managed': server.served, 'capability:co-managed:admit': server.admitted }
            : {};
          const client = resolveClientCapability({ capability: CAP, bootstrap, publicForceRaw: raw, production: false });

          const forcedState = forcedValue(raw, CAP);
          if (bootstrapPresent || forcedState !== null) {
            expect(client.enabled).toBe(server.served);
            expect(client.admitted).toBe(server.admitted);
          } else {
            // Nothing forced and nothing bootstrapped: the client cannot know, so it fails closed.
            expect(client).toMatchObject({ enabled: false, admitted: false, resolved: false });
          }
          if (forcedState === 'malformed') {
            expect(server).toMatchObject({ admitted: false, served: false });
            expect(client.enabled).toBe(false);
          }
        });
      });
    });
  });

  it('a bootstrapped value always beats the build-time public force', () => {
    const c = resolveClientCapability({
      capability: CAP,
      bootstrap: { 'capability:co-managed': false, 'capability:co-managed:admit': false },
      publicForceRaw: 'co-managed:on',
      production: false,
    });
    expect(c).toMatchObject({ enabled: false, admitted: false, resolved: true });
  });

  it('ignores the public force in a production build and warns', () => {
    vi.mocked(logger.warn).mockClear();
    const c = resolveClientCapability({ capability: CAP, bootstrap: {}, publicForceRaw: 'co-managed:on', production: true });
    expect(c).toMatchObject({ enabled: false, resolved: false });
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('ticket-conversations', () => {
  const env = { ...process.env };
  const TC_FLAG = 'ticket-conversations';
  const TC: CapabilityKey = 'ticket-conversations';
  const CM: CapabilityKey = 'co-managed';
  const T = 'tenant-1';

  function flag(value: boolean | Error): void {
    flagChecker.mockReset();
    flagChecker.mockImplementation(async () => {
      if (value instanceof Error) throw value;
      return value;
    });
    registerFeatureFlagChecker(flagChecker);
  }

  beforeEach(() => {
    delete process.env.FORCE_CAPABILITIES;
    delete process.env.DISABLE_FEATURE_FLAGS;
    delete process.env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
    process.env.CAPABILITY_CACHE_TTL_MS = '0';
    resetCapabilityRegistry(); // the real seed, no test resolvers
    clearCapabilityCache();
    vi.mocked(logger.warn).mockClear();
    flag(false);
  });

  afterEach(() => {
    process.env = { ...env };
    resetCapabilityRegistry();
  });

  it('is gated by its own ticket-conversations flag; co-managed no longer carries a flag', () => {
    expect(capabilityFeatureFlag(TC)).toBe(TC_FLAG);
    expect(CAPABILITY_KEYS).toEqual(['co-managed', 'co-managed-seat', 'ticket-conversations']);
    expect(isCapabilityKey(TC)).toBe(true);
    expect(isCapabilityKey('nope')).toBe(false);
    expect(isCapabilityKey(undefined)).toBe(false);
  });

  it.each([
    ['release-v2-0-feature', false],
    [TC_FLAG, true],
  ])('with only %s on, admitted is %s', async (onlyFlag, admitted) => {
    flagChecker.mockImplementation(async (name: string) => name === onlyFlag);
    expect(await admits(TC, T)).toMatchObject({ admitted });
  });

  it('flag off: not admitted (flag-off), not served (resolver-unregistered)', async () => {
    flag(false);
    expect(await evaluateCapability(TC, T)).toMatchObject({
      admitted: false,
      served: false,
      forced: null,
      reasons: { admitted: 'flag-off', served: 'resolver-unregistered' },
    });
  });

  it('flag on: admitted (open), not served (resolver-unregistered)', async () => {
    flag(true);
    expect(await evaluateCapability(TC, T)).toMatchObject({
      admitted: true,
      served: false,
      forced: null,
      reasons: { admitted: 'open', served: 'resolver-unregistered' },
    });
    expect(flagChecker).toHaveBeenCalledWith(TC_FLAG, expect.objectContaining({ tenantId: T }));
  });

  it('flag unavailable: closed (flag-unavailable) and not cached', async () => {
    process.env.CAPABILITY_CACHE_TTL_MS = '30000';
    flag(new Error('posthog down'));
    expect(await evaluateCapability(TC, T)).toMatchObject({ admitted: false, reasons: { admitted: 'flag-unavailable' } });
    flag(true);
    expect(await admits(TC, T)).toMatchObject({ admitted: true, reasons: { admitted: 'open' } });
  });

  it('forced on: admitted and served, without reading the flag', async () => {
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:on';
    flag(false);
    expect(await evaluateCapability(TC, T)).toMatchObject({
      admitted: true, served: true, forced: 'on', reasons: { admitted: 'forced-on', served: 'forced-on' },
    });
    expect(flagChecker).not.toHaveBeenCalled();
  });

  it('forced off with the flag on: both closed', async () => {
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    flag(true);
    expect(await evaluateCapability(TC, T)).toMatchObject({
      admitted: false, served: false, forced: 'off', reasons: { admitted: 'forced-off', served: 'forced-off' },
    });
  });

  it('forced malformed: both closed, with a warning', async () => {
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:maybe';
    flag(true);
    expect(await evaluateCapability(TC, T)).toMatchObject({
      admitted: false, served: false, forced: 'off', reasons: { admitted: 'forced-malformed', served: 'forced-malformed' },
    });
    expect(logger.warn).toHaveBeenCalled();
  });

  describe('independence of co-managed and ticket-conversations', () => {
    const STATES = ['on', 'off', 'malformed', 'unset'] as const;
    type State = (typeof STATES)[number];
    const raw = (key: string, state: State) =>
      state === 'unset' ? [] : [`${key}:${state === 'malformed' ? 'maybe' : state}`];

    async function decide(key: CapabilityKey, forceRaw: string) {
      resetCapabilityRegistry();
      clearCapabilityCache();
      if (forceRaw) process.env.FORCE_CAPABILITIES = forceRaw;
      else delete process.env.FORCE_CAPABILITIES;
      flag(true);
      const d = await evaluateCapability(key, T);
      return { admitted: d.admitted, served: d.served, forced: d.forced, reasons: d.reasons };
    }

    const COMBOS = STATES.flatMap((cm) => STATES.map((tc) => [cm, tc] as const));
    it.each(COMBOS)('co-managed:%s x ticket-conversations:%s: each key equals its solo-forced decision', async (cm, tc) => {
      const both = [...raw('co-managed', cm), ...raw('ticket-conversations', tc)].join(',');
      expect(await decide(CM, both)).toEqual(await decide(CM, raw('co-managed', cm).join(',')));
      expect(await decide(TC, both)).toEqual(await decide(TC, raw('ticket-conversations', tc).join(',')));
    });
    it('has all 16 combinations', () => expect(COMBOS).toHaveLength(16));
  });

  it('cache isolation: forcing ticket-conversations leaves a warm co-managed entry untouched', async () => {
    process.env.CAPABILITY_CACHE_TTL_MS = '30000';
    flag(true);
    registerCapabilityEligibility(CM, async () => true);
    const warm = await evaluateCapability(CM, T);
    expect(warm.admitted).toBe(true);
    const calls = flagChecker.mock.calls.length;
    process.env.FORCE_CAPABILITIES = 'ticket-conversations:off';
    expect((await evaluateCapability(TC, T)).admitted).toBe(false);
    const again = await evaluateCapability(CM, T);
    expect(again).toEqual(warm);
    expect(flagChecker.mock.calls.length).toBe(calls); // co-managed answered from its own cache entry
    invalidateCapability(TC, T);
    expect(await evaluateCapability(CM, T)).toEqual(warm);
  });

  it('capabilityResolverStatus: eligibility registered (constant), participation unregistered', () => {
    expect(capabilityResolverStatus(TC)).toEqual({ eligibility: 'registered', participation: 'unregistered' });
    expect(capabilityResolverStatus(CM)).toEqual({ eligibility: 'unregistered', participation: 'unregistered' });
  });

  it('resetCapabilityRegistry re-seeds both keys, dropping registered resolvers', () => {
    registerCapabilityEligibility(TC, null);
    registerCapabilityParticipation(TC, async () => new Set<string>());
    registerCapabilityEligibility(CM, async () => true);
    expect(capabilityResolverStatus(TC)).toEqual({ eligibility: 'unregistered', participation: 'registered' });
    resetCapabilityRegistry();
    expect(capabilityResolverStatus(TC)).toEqual({ eligibility: 'registered', participation: 'unregistered' });
    expect(capabilityResolverStatus(CM)).toEqual({ eligibility: 'unregistered', participation: 'unregistered' });
    expect(capabilityFeatureFlag(CM)).toBeUndefined();
    expect(capabilityFeatureFlag(TC)).toBe(TC_FLAG);
  });

  it('an unknown key still throws UnknownCapabilityError', async () => {
    await expect(evaluateCapability('nope' as CapabilityKey, T)).rejects.toBeInstanceOf(UnknownCapabilityError);
  });
});

describe('snapshotCapabilityRegistry', () => {
  beforeEach(() => {
    delete process.env.FORCE_CAPABILITIES;
    delete process.env.DISABLE_FEATURE_FLAGS;
    delete process.env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
    process.env.CAPABILITY_CACHE_TTL_MS = '0';
    resetCapabilityRegistry();
  });

  it('puts back the resolvers and flag checker a test registered over, so the next decision is the earlier one', async () => {
    wire({ flag: false, eligible: null, participating: null });
    const before = await evaluateCapability(CAP, 't1');
    expect(before.served).toBe(false);

    const restore = snapshotCapabilityRegistry();
    wire({ flag: true, eligible: true, participating: ['t1'] });
    const during = await evaluateCapability(CAP, 't1');
    expect(during.served).toBe(true);

    restore();
    expect(capabilityResolverStatus(CAP)).toEqual({ eligibility: 'unregistered', participation: 'unregistered' });
    const after = await evaluateCapability(CAP, 't1');
    expect(after.reasons).toEqual(before.reasons);
    expect(eligibility).toHaveBeenCalledTimes(1);
  });
});

describe('participation read overlapping an invalidation', () => {
  it('answers that call but does not cache the now stale answer', async () => {
    let release!: (served: string[]) => void;
    let calls = 0;
    registerCapabilityParticipation('ticket-conversations', () => {
      calls += 1;
      return calls === 1 ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(['t-race']);
    });
    const stale = serves('ticket-conversations', 't-race');
    invalidateCapability('ticket-conversations', 't-race'); // the first conversation committed
    release([]);
    expect((await stale).served).toBe(false);
    expect((await serves('ticket-conversations', 't-race')).served).toBe(true);
  });
});
