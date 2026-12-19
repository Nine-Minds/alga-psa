import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Neutrality (plan 6, acceptance A11), on the real request path.
 *
 * Nothing between the root layout and PostHog is mocked except the two
 * process boundaries: the posthog-node client (a fake that applies a
 * tenant-group targeting rule and records the subject it was asked about) and
 * the database (spies on the tenant read that flag enrichment performs). The
 * flag checker is the server's own `featureFlags.isEnabled`, registered exactly
 * as `initializeApp` registers it.
 *
 * Budgets asserted:
 * - the capability gate itself: zero SQL and zero PostHog calls for a tenant
 *   with no resolvers;
 * - the root-layout bootstrap: co-managed and co-managed-seat add no PostHog
 *   evaluation and no `tenants` SELECT; the one flag left (`ticket-conversations`')
 *   costs one evaluation per tenant per 60 s and one `tenants` SELECT per
 *   TENANT_FLAG_PROPERTIES_TTL_MS, however many capabilities or requests;
 * - the flag evaluator itself, for whichever flags still have consumers: the
 *   tenant subject, and one `tenants` SELECT per tenant per
 *   TENANT_FLAG_PROPERTIES_TTL_MS (5 min).
 */

const db = vi.hoisted(() => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  tenantsFirst: vi.fn(async () => ({ created_at: '2024-01-01T00:00:00.000Z', status: 'active' })),
  tenantDb: vi.fn(),
  getAdminConnection: vi.fn(),
  knexRaw: vi.fn(),
}));
const posthogNode = vi.hoisted(() => ({
  onTenants: new Set<string>(),
  isFeatureEnabled: vi.fn(),
}));

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('server/src/lib/analytics/posthog', () => ({
  analytics: { isEnabled: true, getClient: () => posthogNode, capture: vi.fn() },
}));
vi.mock('server/src/lib/db', () => ({ createTenantKnex: db.createTenantKnex }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: db.createTenantKnex,
  tenantDb: db.tenantDb,
  getAdminConnection: db.getAdminConnection,
  knex: db.knexRaw,
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: db.getAdminConnection }));

import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import {
  admits,
  capabilityAdmitBootstrapKey,
  capabilityServedBootstrapKey,
  evaluateCapability,
  filterServed,
  registerCapabilityEligibility,
  registerCapabilityParticipation,
  resolveClientCapability,
  serves,
} from '@alga-psa/core/capability';
import { clearCapabilityCache, resetCapabilityRegistry } from '@alga-psa/core/capability/testing';
import {
  clearTenantFlagPropertiesCache,
  featureFlags,
  TENANT_FLAG_PROPERTIES_TTL_MS,
} from '../../../lib/feature-flags/featureFlags';
import { resolveCapabilityBootstrap } from '../../../lib/capability/bootstrap';

/** The one release flag a capability still declares: `ticket-conversations`' (co-managed and co-managed-seat carry none). */
const FLAG = 'release-v2-0-feature';
/** Stands in for a future release flag: no capability is keyed on it. */
const SAMPLE_FLAG = 'sample-release-flag';
const tenantReads = () => db.tenantDb.mock.calls.length;
const sqlCalls = () =>
  db.createTenantKnex.mock.calls.length +
  db.tenantDb.mock.calls.length +
  db.getAdminConnection.mock.calls.length +
  db.knexRaw.mock.calls.length;

describe('capability neutrality on the real evaluator path', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.FORCE_CAPABILITIES;
    delete process.env.DISABLE_FEATURE_FLAGS;
    delete process.env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
    vi.clearAllMocks();
    db.tenantDb.mockImplementation(() => ({ table: () => ({ first: db.tenantsFirst }) }));
    // A tenant-group rule, evaluated the way PostHog evaluates it.
    posthogNode.onTenants = new Set(['emerald']);
    posthogNode.isFeatureEnabled.mockImplementation(
      async (_flag: string, _distinctId: string, opts?: { groups?: { tenant?: string } }) =>
        posthogNode.onTenants.has(opts?.groups?.tenant ?? ''),
    );
    registerFeatureFlagChecker((flag, ctx) => featureFlags.isEnabled(flag, ctx));
    featureFlags.clearCache();
    clearTenantFlagPropertiesCache();
    // Fresh gate registry: no eligibility or participation resolver registered.
    resetCapabilityRegistry();
    clearCapabilityCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as any)[Symbol.for('alga.core.featureFlagChecker')] = undefined;
  });

  it('evaluateCapability: closed, zero SQL, zero PostHog calls', async () => {
    const d = await evaluateCapability('co-managed', 'kansas');
    expect(d).toMatchObject({ admitted: false, served: false, forced: null });
    expect(d.reasons).toEqual({ admitted: 'resolver-unregistered', served: 'resolver-unregistered' });
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
    expect(sqlCalls()).toBe(0);
  });

  it('an entitled, participating tenant is bootstrapped open on every request without consulting PostHog', async () => {
    registerCapabilityEligibility('co-managed', async () => true);
    registerCapabilityParticipation('co-managed', async ({ tenantIds }) => tenantIds);
    // A remote evaluation that fails (posthog-node returns undefined) cannot reach the verdict.
    posthogNode.isFeatureEnabled.mockResolvedValue(undefined);
    for (let request = 0; request < 5; request++) {
      const bootstrap = await resolveCapabilityBootstrap('emerald');
      // ticket-conversations is admitted by the flag alone; unavailable flag => closed.
      expect(bootstrap[capabilityAdmitBootstrapKey('ticket-conversations')]).toBe(false);
      expect((await admits('ticket-conversations', 'emerald')).reasons.admitted).toMatch(/^flag-(unavailable|off)$/);
      expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({ enabled: true, admitted: true });
      expect((await admits('co-managed', 'emerald')).reasons.admitted).toBe('open');
    }
    // Co-managed reads no flag: the only PostHog asks are ticket-conversations', never co-managed's.
    expect(posthogNode.isFeatureEnabled).toHaveBeenCalled();
    for (const [flagKey] of posthogNode.isFeatureEnabled.mock.calls) expect(flagKey).toBe(FLAG);
  });

  it('co-managed-seat is as free as co-managed: closed, zero SQL, zero PostHog calls', async () => {
    const d = await evaluateCapability('co-managed-seat', 'kansas');
    expect(d).toMatchObject({ admitted: false, served: false, forced: null });
    expect(d.reasons).toEqual({ admitted: 'resolver-unregistered', served: 'resolver-unregistered' });
    expect(await filterServed('co-managed-seat', ['a', 'b', 'c'])).toEqual([]);
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
    expect(sqlCalls()).toBe(0);
  });

  it('admits, serves and filterServed are individually free', async () => {
    await admits('co-managed', 'kansas');
    await serves('co-managed', 'kansas');
    expect(await filterServed('co-managed', ['a', 'b', 'c'])).toEqual([]);
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
    expect(sqlCalls()).toBe(0);
  });

  it('bootstrap: co-managed and co-managed-seat cost nothing; ticket-conversations costs one flag evaluation and one tenant read on a cold tenant', async () => {
    const bootstrap = await resolveCapabilityBootstrap('kansas');
    expect(bootstrap).toEqual({
      [capabilityServedBootstrapKey('co-managed')]: false,
      [capabilityAdmitBootstrapKey('co-managed')]: false,
      [capabilityServedBootstrapKey('co-managed-seat')]: false,
      [capabilityAdmitBootstrapKey('co-managed-seat')]: false,
      [capabilityServedBootstrapKey('ticket-conversations')]: false,
      [capabilityAdmitBootstrapKey('ticket-conversations')]: false,
    });
    // The flag belongs to ticket-conversations alone: the budget does not grow with the capability count.
    expect(posthogNode.isFeatureEnabled).toHaveBeenCalledTimes(1);
    expect(posthogNode.isFeatureEnabled.mock.calls[0][0]).toBe(FLAG);
    expect(tenantReads()).toBe(1);
    expect(db.createTenantKnex).toHaveBeenCalledTimes(1);
  });

  it('bootstrap cost is amortised: steady-state requests are free, the tenant read outlives the flag cache', async () => {
    await resolveCapabilityBootstrap('kansas');
    for (let i = 0; i < 100; i += 1) await resolveCapabilityBootstrap('kansas');
    expect(posthogNode.isFeatureEnabled).toHaveBeenCalledTimes(1);
    expect(tenantReads()).toBe(1);

    // Flag cache (60 s) expires: PostHog is asked again, the tenant row is not re-read.
    await vi.advanceTimersByTimeAsync(61_000);
    await resolveCapabilityBootstrap('kansas');
    expect(posthogNode.isFeatureEnabled).toHaveBeenCalledTimes(2);
    expect(tenantReads()).toBe(1);

    // Tenant-properties TTL expires: one more read.
    await vi.advanceTimersByTimeAsync(TENANT_FLAG_PROPERTIES_TTL_MS);
    await resolveCapabilityBootstrap('kansas');
    expect(tenantReads()).toBe(2);
  });

  it('concurrent cold requests for one tenant share a single tenant read', async () => {
    await Promise.all(Array.from({ length: 20 }, () => resolveCapabilityBootstrap('kansas')));
    expect(tenantReads()).toBe(1);
  });

  it('a failed tenant read is not cached by flag enrichment', async () => {
    db.tenantsFirst.mockRejectedValueOnce(new Error('db down'));
    await featureFlags.isEnabled(SAMPLE_FLAG, { tenantId: 'kansas' });
    featureFlags.clearCache();
    await featureFlags.isEnabled(SAMPLE_FLAG, { tenantId: 'kansas' });
    expect(tenantReads()).toBe(2);
  });

  it('a flag with a tenant context is evaluated for the tenant subject (tenant_<id>, group tenant), never a user', async () => {
    await featureFlags.isEnabled(SAMPLE_FLAG, { tenantId: 'emerald' });
    const [flag, distinctId, opts] = posthogNode.isFeatureEnabled.mock.calls[0];
    expect(flag).toBe(SAMPLE_FLAG);
    expect(distinctId).toBe('tenant_emerald');
    expect(opts.groups).toEqual({ tenant: 'emerald' });
    expect(opts.personProperties).toMatchObject({ tenant: 'emerald', tenant_status: 'active' });
  });

  it('server and client agree on false', async () => {
    const bootstrap = await resolveCapabilityBootstrap('kansas');
    const client = resolveClientCapability({ capability: 'co-managed', bootstrap });
    const server = await evaluateCapability('co-managed', 'kansas');
    expect(client).toMatchObject({ enabled: false, admitted: false, resolved: true });
    expect(client.enabled).toBe(server.served);
    expect(client.admitted).toBe(server.admitted);
  });

  it('flag off (Kansas) and flag on (Emerald) differ only in ticket-conversations admission', async () => {
    const kansas = await resolveCapabilityBootstrap('kansas');
    const emerald = await resolveCapabilityBootstrap('emerald');
    const tcAdmit = capabilityAdmitBootstrapKey('ticket-conversations');
    expect(kansas).not.toHaveProperty(FLAG);
    expect(emerald).not.toHaveProperty(FLAG);
    expect(kansas[tcAdmit]).toBe(false);
    expect(emerald[tcAdmit]).toBe(true);
    const { [tcAdmit]: _k, ...kansasRest } = kansas;
    const { [tcAdmit]: _e, ...emeraldRest } = emerald;
    expect(emeraldRest).toEqual(kansasRest);
    expect(emeraldRest).toEqual({
      [capabilityServedBootstrapKey('co-managed')]: false,
      [capabilityAdmitBootstrapKey('co-managed')]: false,
      [capabilityServedBootstrapKey('co-managed-seat')]: false,
      [capabilityAdmitBootstrapKey('co-managed-seat')]: false,
      [capabilityServedBootstrapKey('ticket-conversations')]: false,
    });
  });

  it('ticket-conversations evaluation does no SQL, flag off or flag on', async () => {
    // Warm the flag layer (its one tenant read is not the capability's), then count only the gate.
    await resolveCapabilityBootstrap('kansas');
    await resolveCapabilityBootstrap('emerald');
    const before = sqlCalls();
    for (const tenant of ['kansas', 'emerald']) {
      clearCapabilityCache();
      const d = await evaluateCapability('ticket-conversations', tenant);
      expect(d.admitted).toBe(tenant === 'emerald');
      expect(d.reasons.served).toBe('resolver-unregistered');
    }
    expect(await filterServed('ticket-conversations', ['kansas', 'emerald'])).toEqual([]);
    expect(sqlCalls()).toBe(before);
  });
});
