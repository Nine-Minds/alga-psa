import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { resetCapabilityRegistry } from '@alga-psa/core/capability/testing';
import { resolveCapabilityBootstrap } from '@/lib/capability/bootstrap';
import {
  ALGA_PAY_FEATURE_FLAG,
  ASSET_CHECKOUT_FEATURE_FLAG,
  MARKETPLACE_CORE_FEATURE_FLAG,
  MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG,
  resolveRootFeatureFlagBootstrap,
} from './rootFeatureFlagBootstrap';

const TENANT_A = '00000000-0000-4000-8000-000000000011';
const TENANT_B = '00000000-0000-4000-8000-000000000022';
const checker = vi.fn();

describe('resolveRootFeatureFlagBootstrap (asset-checkout, alga-pay & marketplace-core)', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('FORCE_CAPABILITIES', '');
    vi.stubEnv('DISABLE_FEATURE_FLAGS', 'false');
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'false');
    resetCapabilityRegistry();
    checker.mockReset();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('alga.core.featureFlagChecker')];
  });

  afterEach(() => {
    resetCapabilityRegistry();
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('alga.core.featureFlagChecker')];
    vi.unstubAllEnvs();
  });

  it('defaults asset-checkout and alga-pay off when untargeted and leaves resolveCapabilityBootstrap unchanged', async () => {
    checker.mockResolvedValue({ status: 'evaluated', enabled: false });
    registerFeatureFlagChecker(checker);

    const capabilityOnly = await resolveCapabilityBootstrap(TENANT_A);
    expect(capabilityOnly).toEqual({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
    });

    const combined = await resolveRootFeatureFlagBootstrap(TENANT_A);
    expect(combined).toEqual({
      ...capabilityOnly,
      [ASSET_CHECKOUT_FEATURE_FLAG]: false,
      [ALGA_PAY_FEATURE_FLAG]: false,
      [MARKETPLACE_CORE_FEATURE_FLAG]: false,
      [MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG]: false,
    });
    expect(checker).toHaveBeenCalledWith(ASSET_CHECKOUT_FEATURE_FLAG, { tenantId: TENANT_A });
    expect(checker).toHaveBeenCalledWith(ALGA_PAY_FEATURE_FLAG, { tenantId: TENANT_A });
    expect(checker).toHaveBeenCalledWith(MARKETPLACE_CORE_FEATURE_FLAG, { tenantId: TENANT_A });
    expect(checker).toHaveBeenCalledWith(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, { tenantId: TENANT_A });
  });

  it('omits asset-checkout, alga-pay, and marketplace-core when flag evaluation is unavailable so the browser falls back to default-off', async () => {
    checker.mockResolvedValue({ status: 'unavailable', enabled: false });
    registerFeatureFlagChecker(checker);

    const combined = await resolveRootFeatureFlagBootstrap(TENANT_A);
    expect(combined).toEqual({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
    });
    expect(Object.prototype.hasOwnProperty.call(combined, ASSET_CHECKOUT_FEATURE_FLAG)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(combined, ALGA_PAY_FEATURE_FLAG)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(combined, MARKETPLACE_CORE_FEATURE_FLAG)).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(combined, MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG)).toBe(false);
  });

  it('respects FEATURE_FLAG_TENANTS__ASSET_CHECKOUT without altering resolveCapabilityBootstrap', async () => {
    vi.stubEnv('FEATURE_FLAG_TENANTS__ASSET_CHECKOUT', TENANT_A);
    checker.mockResolvedValue({ status: 'evaluated', enabled: false });
    registerFeatureFlagChecker(checker);

    expect(await resolveRootFeatureFlagBootstrap(TENANT_A)).toMatchObject({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
      [ASSET_CHECKOUT_FEATURE_FLAG]: true,
      [ALGA_PAY_FEATURE_FLAG]: false,
    });

    expect(await resolveRootFeatureFlagBootstrap(TENANT_B)).toMatchObject({
      [ASSET_CHECKOUT_FEATURE_FLAG]: false,
      [ALGA_PAY_FEATURE_FLAG]: false,
    });

    // resolveCapabilityBootstrap must still return only capability keys
    expect(await resolveCapabilityBootstrap(TENANT_A)).toEqual({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
    });
    expect(checker).not.toHaveBeenCalledWith(ASSET_CHECKOUT_FEATURE_FLAG, expect.anything());
  });

  it('respects FEATURE_FLAG_TENANTS__ALGA_PAY without altering resolveCapabilityBootstrap', async () => {
    vi.stubEnv('FEATURE_FLAG_TENANTS__ALGA_PAY', TENANT_A);
    checker.mockResolvedValue({ status: 'evaluated', enabled: false });
    registerFeatureFlagChecker(checker);

    expect(await resolveRootFeatureFlagBootstrap(TENANT_A)).toMatchObject({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
      [ASSET_CHECKOUT_FEATURE_FLAG]: false,
      [ALGA_PAY_FEATURE_FLAG]: true,
    });

    expect(await resolveRootFeatureFlagBootstrap(TENANT_B)).toMatchObject({
      [ALGA_PAY_FEATURE_FLAG]: false,
    });

    expect(await resolveCapabilityBootstrap(TENANT_A)).toEqual({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
    });
    expect(checker).not.toHaveBeenCalledWith(ALGA_PAY_FEATURE_FLAG, expect.anything());
  });

  it('respects FEATURE_FLAG_TENANTS__MARKETPLACE_CORE without altering resolveCapabilityBootstrap', async () => {
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', TENANT_A);
    checker.mockResolvedValue({ status: 'evaluated', enabled: false });
    registerFeatureFlagChecker(checker);

    expect(await resolveRootFeatureFlagBootstrap(TENANT_A)).toMatchObject({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
      [ASSET_CHECKOUT_FEATURE_FLAG]: false,
      [ALGA_PAY_FEATURE_FLAG]: false,
      [MARKETPLACE_CORE_FEATURE_FLAG]: true,
      [MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG]: false,
    });

    expect(await resolveRootFeatureFlagBootstrap(TENANT_B)).toMatchObject({
      [MARKETPLACE_CORE_FEATURE_FLAG]: false,
      [MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG]: false,
    });

    expect(await resolveCapabilityBootstrap(TENANT_A)).toEqual({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
    });
    expect(checker).not.toHaveBeenCalledWith(MARKETPLACE_CORE_FEATURE_FLAG, expect.anything());
  });

  it('respects FEATURE_FLAG_TENANTS__MARKETPLACE_SUBSCRIPTIONS without altering resolveCapabilityBootstrap', async () => {
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_SUBSCRIPTIONS', TENANT_A);
    checker.mockResolvedValue({ status: 'evaluated', enabled: false });
    registerFeatureFlagChecker(checker);

    expect(await resolveRootFeatureFlagBootstrap(TENANT_A)).toMatchObject({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
      [ASSET_CHECKOUT_FEATURE_FLAG]: false,
      [ALGA_PAY_FEATURE_FLAG]: false,
      [MARKETPLACE_CORE_FEATURE_FLAG]: false,
      [MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG]: true,
    });

    expect(await resolveRootFeatureFlagBootstrap(TENANT_B)).toMatchObject({
      [MARKETPLACE_CORE_FEATURE_FLAG]: false,
      [MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG]: false,
    });

    expect(await resolveCapabilityBootstrap(TENANT_A)).toEqual({
      'capability:co-managed': false,
      'capability:co-managed:admit': false,
      'capability:co-managed-seat': false,
      'capability:co-managed-seat:admit': false,
      'capability:ticket-conversations': false,
      'capability:ticket-conversations:admit': false,
    });
    expect(checker).not.toHaveBeenCalledWith(MARKETPLACE_SUBSCRIPTIONS_FEATURE_FLAG, expect.anything());
  });

  it('bootstraps nothing for anonymous requests (tenantId = null)', async () => {
    vi.stubEnv('FEATURE_FLAG_TENANTS__ASSET_CHECKOUT', TENANT_A);
    vi.stubEnv('FEATURE_FLAG_TENANTS__ALGA_PAY', TENANT_A);
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_CORE', TENANT_A);
    vi.stubEnv('FEATURE_FLAG_TENANTS__MARKETPLACE_SUBSCRIPTIONS', TENANT_A);
    registerFeatureFlagChecker(checker);

    expect(await resolveRootFeatureFlagBootstrap(null)).toEqual({});
    expect(checker).not.toHaveBeenCalled();
  });
});
