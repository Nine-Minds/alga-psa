// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The card's one production wire: the root layout evaluates the bootstrap for
 * the request's tenant and hands it to `<PostHogProvider initialFeatureFlags>`.
 * Without it `useCapability` is permanently `resolved: false` (which looks like
 * a disabled feature, not a bug).
 *
 * This renders the real `RootLayout`, takes the `PostHogProvider` element it
 * produced (with exactly the props the layout gave it), and mounts it — the
 * real provider, the real bootstrap and gate, the real hooks — around a probe
 * that reads `useCapability('co-managed')`. A flag checker is registered to
 * prove the bootstrap evaluates no release flag. Only the request environment
 * and unrelated tenant lookups are stubbed.
 */

const env = vi.hoisted(() => ({ tenant: 'internal' as string | null, pathname: '/msp/projects' }));
const flagChecker = vi.hoisted(() => vi.fn(async () => true));
const resolvePublicQuoteRequest = vi.hoisted(() => vi.fn(async () => ({ reader: { locale: 'de' } })));

vi.mock('next/font/local', () => ({ default: () => ({ className: 'font', variable: '--font', style: { fontFamily: "'__Inter_test'" } }) }));
vi.mock('next/headers.js', () => ({
  headers: async () => new Headers({ host: 'localhost:3000', 'x-pathname': env.pathname }),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock('@alga-psa/tenancy/actions/coreTenantActions', () => ({ getCurrentTenant: async () => env.tenant }));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/getTenantBrandingByDomain', () => ({
  getTenantBrandingByDomain: async () => null,
  getTenantPortalConfigBySlug: async () => ({ branding: null, theme: {} }),
  getTenantThemeByDomain: async () => ({}),
}));
vi.mock('@alga-psa/tenancy/actions/tenant-actions/tenantThemeActions', () => ({
  getTenantThemeByTenantId: async () => ({ pairId: 'default' }),
}));
vi.mock('@alga-psa/tenancy/actions/locale-actions/getHierarchicalLocale', () => ({ getHierarchicalLocaleAction: async () => 'en' }));
vi.mock('@alga-psa/tenancy', () => ({ generateBrandingStyles: () => '' }));
// Keep locale registration and resolution real; stub only the recipient lookup.
vi.mock('../../../lib/quote/publicQuoteRequest', () => ({ resolvePublicQuoteRequest }));
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));
vi.mock('@alga-psa/core/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Client side of the provider: PostHog itself is off (usage stats disabled), as when posthog-js is blocked.
vi.mock('@alga-psa/analytics/client', () => ({ isPostHogEnabled: () => false, posthogConfig: { features: {}, defaultConfig: {} } }));
vi.mock('posthog-js', () => ({ default: { init: vi.fn() } }));
vi.mock('posthog-js/react', () => ({
  PostHogProvider: ({ children }: { children: ReactNode }) => children,
  usePostHog: () => null,
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/msp/projects', useSearchParams: () => new URLSearchParams() }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null }) }));

import RootLayout from '../../../app/layout';
import { PostHogProvider } from '../../../components/providers/PostHogProvider';
import { registerFeatureFlagChecker } from '@alga-psa/core/features';
import { useCapability } from '@alga-psa/ui/hooks';
import { clearCapabilityCache, resetCapabilityRegistry } from '@alga-psa/core/capability/testing';

function Probe() {
  const capability = useCapability('co-managed');
  return <output data-testid="probe">{JSON.stringify({ capability })}</output>;
}

function findElement(node: ReactNode, type: unknown): ReactElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, type);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  if (node.type === type) return node;
  return findElement((node.props as { children?: ReactNode }).children, type);
}

async function renderLayoutProvider(expectedLocale = 'en'): Promise<{ capability: Record<string, boolean> }> {
  const tree = await RootLayout({ children: null });
  expect(tree.props.lang).toBe(expectedLocale);
  const provider = findElement(tree, PostHogProvider);
  expect(provider, 'RootLayout must render PostHogProvider').not.toBeNull();
  const { children: _layoutChildren, ...props } = provider!.props as { children?: ReactNode };
  render(createElement(PostHogProvider, props as any, <Probe />));
  return JSON.parse(screen.getByTestId('probe').textContent!);
}

describe('root layout -> PostHogProvider bootstrap wiring', () => {
  beforeEach(() => {
    env.tenant = 'internal';
    env.pathname = '/msp/projects';
    resolvePublicQuoteRequest.mockClear();
    delete process.env.FORCE_CAPABILITIES;
    delete process.env.DISABLE_FEATURE_FLAGS;
    delete process.env.NEXT_PUBLIC_DISABLE_FEATURE_FLAGS;
    flagChecker.mockClear();
    registerFeatureFlagChecker(flagChecker);
    resetCapabilityRegistry();
    clearCapabilityCache();
  });
  afterEach(() => {
    delete process.env.FORCE_CAPABILITIES;
    (globalThis as any)[Symbol.for('alga.core.featureFlagChecker')] = undefined;
    resetCapabilityRegistry();
  });

  it('a signed-in tenant: the capability is resolved (closed today) and no capability release flag is evaluated', async () => {
    const state = await renderLayoutProvider();
    expect(state.capability).toEqual({ enabled: false, admitted: false, resolved: true });
    // RootLayout bootstraps the asset-checkout rollout flag; the only capability flag read is ticket-conversations'
    // own (through its gate), and its raw value is never bootstrapped.
    expect(flagChecker.mock.calls.every(([flagKey]) => ['asset-checkout', 'alga-pay', 'ticket-conversations', 'marketplace-core', 'marketplace-subscriptions'].includes(flagKey))).toBe(true);
  });

  it("hands the browser this deployment's PostHog project, read at request time", async () => {
    vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com');
    vi.stubEnv('POSTHOG_KEY', 'phc_eu');
    try {
      const provider = findElement(await RootLayout({ children: null }), PostHogProvider);
      expect((provider!.props as any).connection).toEqual({
        key: 'phc_eu',
        host: 'https://eu.i.posthog.com',
        uiHost: 'https://eu.posthog.com',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('FORCE_CAPABILITIES=co-managed:on reaches the client hook through the layout', async () => {
    process.env.FORCE_CAPABILITIES = 'co-managed:on';
    const state = await renderLayoutProvider();
    expect(state.capability).toEqual({ enabled: true, admitted: true, resolved: true });
  });

  it('no tenant (signed out): empty bootstrap, the capability is unresolved and closed', async () => {
    env.tenant = null;
    const state = await renderLayoutProvider();
    expect(state.capability).toEqual({ enabled: false, admitted: false, resolved: false });
    expect(flagChecker).not.toHaveBeenCalled();
  });

  it('uses the public quote recipient language while preserving the signed-in tenant bootstrap', async () => {
    const token = 'a'.repeat(43);
    env.pathname = `/quote/${token}`;
    const state = await renderLayoutProvider('de');
    expect(resolvePublicQuoteRequest).toHaveBeenCalledWith(token);
    expect(state.capability).toEqual({ enabled: false, admitted: false, resolved: true });
    expect(flagChecker.mock.calls.every(([flagKey]) => ['asset-checkout', 'alga-pay', 'ticket-conversations', 'marketplace-core', 'marketplace-subscriptions'].includes(flagKey))).toBe(true);
  });
});
