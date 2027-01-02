import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyTaxProviderFailure,
  isTaxProviderLockedError,
  TaxProviderError,
} from '../../src/lib/tax-provider/errors';
import { TAX_PROVIDER_FEATURE_FLAG } from '../../src/lib/tax-provider/featureFlag';
import {
  getTaxProviderOperationHandler,
  registerTaxProviderOperationHandler,
} from '../../src/lib/tax-provider/operationHandlers';
import { findTaxProviderDefinition, getTaxProvider, registerTaxProvider } from '../../src/lib/tax-provider/registry';
import { createFakeTaxProvider } from '../../src/test-utils/fakeTaxProvider';

afterEach(() => vi.unstubAllEnvs());

describe('failure classification', () => {
  const classify = (options: Partial<ConstructorParameters<typeof TaxProviderError>[1]>) =>
    classifyTaxProviderFailure(new TaxProviderError('x', { reason: 'unavailable', ...options }));

  it('has three classes, and unknown outcome wins over retryable', () => {
    expect(classify({ retryable: true })).toBe('retryable');
    expect(classify({})).toBe('needs_attention');
    expect(classify({ ambiguous: true })).toBe('unknown_outcome');
    expect(classify({ retryable: true, ambiguous: true })).toBe('unknown_outcome');
  });

  it('keeps locked distinct from other failures that need a person', () => {
    const locked = new TaxProviderError('x', { reason: 'locked', retryable: true });
    const rejected = new TaxProviderError('x', { reason: 'rejected' });
    expect(locked.kind).toBe('needs_attention');
    expect(isTaxProviderLockedError(locked)).toBe(true);
    expect(isTaxProviderLockedError(rejected)).toBe(false);
  });

  it('treats an unclassified error as an unknown outcome', () => {
    expect(classifyTaxProviderFailure(new Error('boom'))).toBe('unknown_outcome');
  });
});

describe('registry', () => {
  it('binds a registered provider to the tenant and can remove it', async () => {
    const forTenant = vi.fn(createFakeTaxProvider().definition.forTenant);
    const unregister = registerTaxProvider({ id: 'registry-test', forTenant });
    await getTaxProvider('registry-test', 'tenant-1');
    expect(forTenant).toHaveBeenCalledWith('tenant-1');
    unregister();
    await expect(findTaxProviderDefinition('registry-test')).resolves.toBeNull();
    await expect(getTaxProvider('registry-test', 'tenant-1')).rejects.toMatchObject({ reason: 'provider_unavailable' });
  });

  it('refuses the reserved id and an empty tenant', async () => {
    expect(() => registerTaxProvider({ ...createFakeTaxProvider().definition, id: 'none' })).toThrow();
    await expect(getTaxProvider('fake', '')).rejects.toThrow(/tenant/);
  });
});

describe('operation handlers', () => {
  it('starts empty, registers per operation and can remove', () => {
    for (const operation of ['calculate', 'commit', 'reopen', 'void', 'refund'] as const) {
      expect(getTaxProviderOperationHandler(operation)).toBeNull();
    }
    const handler = async () => {};
    const unregister = registerTaxProviderOperationHandler('commit', handler);
    expect(getTaxProviderOperationHandler('commit')).toBe(handler);
    expect(getTaxProviderOperationHandler('void')).toBeNull();
    unregister();
    expect(getTaxProviderOperationHandler('commit')).toBeNull();
  });
});

describe('feature flag', () => {
  it('is off by default', async () => {
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', '');
    vi.stubEnv('DISABLE_FEATURE_FLAGS', '');
    const { FeatureFlags } = await import('../../../core/src/lib/featureFlagRuntime');
    const flags = new FeatureFlags({ clientResolver: () => null });
    await expect(flags.evaluate(TAX_PROVIDER_FEATURE_FLAG, { tenantId: 't' }))
      .resolves.toEqual({ status: 'unavailable', enabled: false, reason: 'not_configured' });
  });
});
