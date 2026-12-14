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
 * - the root-layout bootstrap: no PostHog evaluation and no `tenants` SELECT at
 *   all, however many requests arrive — no gate carries a release flag, so the
 *   bootstrap is capability verdicts only;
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
      expect(resolveClientCapability({ capability: 'co-managed', bootstrap })).toMatchObject({ enabled: true, admitted: true });
      expect((await admits('co-managed', 'emerald')).reasons.admitted).toBe('open');
    }
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
    expect(tenantReads()).toBe(0);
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

  it('bootstrap: capability verdicts only, with zero PostHog calls and zero SQL on a cold tenant', async () => {
    const bootstrap = await resolveCapabilityBootstrap('kansas');
    expect(bootstrap).toEqual({
      [capabilityServedBootstrapKey('co-managed')]: false,
      [capabilityAdmitBootstrapKey('co-managed')]: false,
      [capabilityServedBootstrapKey('co-managed-seat')]: false,
      [capabilityAdmitBootstrapKey('co-managed-seat')]: false,
    });
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
    expect(sqlCalls()).toBe(0);
  });

  it('bootstrap cost stays nil across many requests and across every cache window', async () => {
    for (let i = 0; i < 100; i += 1) await resolveCapabilityBootstrap('kansas');
    await vi.advanceTimersByTimeAsync(61_000);
    await resolveCapabilityBootstrap('kansas');
    await vi.advanceTimersByTimeAsync(TENANT_FLAG_PROPERTIES_TTL_MS);
    await resolveCapabilityBootstrap('kansas');
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
    expect(sqlCalls()).toBe(0);
  });

  it('concurrent cold requests for one tenant read nothing', async () => {
    await Promise.all(Array.from({ length: 20 }, () => resolveCapabilityBootstrap('kansas')));
    expect(sqlCalls()).toBe(0);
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

  it('a tenant a flag rule would target (Emerald) bootstraps exactly like one it would not (Kansas)', async () => {
    const kansas = await resolveCapabilityBootstrap('kansas');
    const emerald = await resolveCapabilityBootstrap('emerald');
    expect(emerald).toEqual(kansas);
    expect(posthogNode.isFeatureEnabled).not.toHaveBeenCalled();
  });
});
