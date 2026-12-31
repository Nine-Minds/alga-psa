/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  search: '',
  useFeatureFlag: vi.fn(() => ({ enabled: false, loading: false, error: null, resolved: false })),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'authenticated' }) }));
// Answers like an install that cannot reach PostHog: every flag reads as off.
vi.mock('@alga-psa/ui/hooks', () => ({ useFeatureFlag: mocks.useFeatureFlag }));

async function renderSecuritySettings(edition: string, search = '') {
  mocks.search = search;
  // The edition is read once at module scope, so each case imports a fresh copy.
  vi.stubEnv('NEXT_PUBLIC_EDITION', edition);
  vi.resetModules();
  const { default: SecuritySettingsPage } = await import(
    '@/components/settings/security/SecuritySettingsPage'
  );
  const { ProductProvider } = await import('@/context/ProductContext');
  render(<ProductProvider productCode="psa"><SecuritySettingsPage /></ProductProvider>);
}

const isSelected = (name: string) =>
  screen.getByRole('tab', { name }).getAttribute('aria-selected') === 'true';

describe('SecuritySettingsPage user provisioning tab', () => {
  beforeEach(() => {
    mocks.useFeatureFlag.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('lists the tab on Enterprise without consulting a feature flag', async () => {
    await renderSecuritySettings('enterprise');

    expect(screen.getByRole('tab', { name: 'User provisioning' })).toBeTruthy();
    expect(isSelected('Roles')).toBe(true);
    expect(mocks.useFeatureFlag).not.toHaveBeenCalled();
  });

  it('selects the tab from the URL on Enterprise', async () => {
    await renderSecuritySettings('enterprise', 'tab=user-provisioning');

    expect(isSelected('User provisioning')).toBe(true);
    expect(isSelected('Roles')).toBe(false);
    expect(mocks.useFeatureFlag).not.toHaveBeenCalled();
  });

  it('does not list the tab on Community', async () => {
    await renderSecuritySettings('community');

    expect(screen.queryByRole('tab', { name: 'User provisioning' })).toBeNull();
    expect(isSelected('Roles')).toBe(true);
  });

  it('falls back to Roles for the tab URL on Community', async () => {
    await renderSecuritySettings('community', 'tab=user-provisioning');

    expect(screen.queryByRole('tab', { name: 'User provisioning' })).toBeNull();
    expect(isSelected('Roles')).toBe(true);
  });
});
