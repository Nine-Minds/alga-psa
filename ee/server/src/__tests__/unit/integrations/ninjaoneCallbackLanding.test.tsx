// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';

const actions = vi.hoisted(() => ({
  getNinjaOneConnectionStatus: vi.fn(async () => ({
    provider: 'ninjaone',
    is_connected: false,
    is_active: false,
  })),
  getNinjaOneCredentialsStatus: vi.fn(async () => ({ hasCredentials: true, clientId: 'id' })),
}));

vi.mock('server-only', () => ({}));
vi.mock('../../../lib/actions/integrations/ninjaoneActions', () => actions);
// Only NinjaOne's screen is real; the other providers stay behind their loaders.
vi.mock('@enterprise/components/settings/integrations/NinjaOneIntegrationSettings', () =>
  import('../../../components/settings/integrations/NinjaOneIntegrationSettings'));
vi.mock('next/dynamic', async () => {
  const { lazy, Suspense, createElement } = await import('react');
  return {
    default: (load: () => Promise<{ default: React.ComponentType<any> }>) => {
      const Lazy = lazy(load);
      return (props: object) => createElement(Suspense, { fallback: null }, createElement(Lazy, props));
    },
  };
});
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@alga-psa/integrations/actions', () => ({
  getRmmIntegrationIdByProvider: vi.fn(async () => ({ success: false })),
}));
vi.mock('../../../../../../packages/integrations/src/actions/integrations/rmmIntegrationStatusActions', () => ({
  getRmmIntegrationStatuses: vi.fn(async () => ({ success: true, statuses: {} })),
}));
vi.mock('../../../components/settings/integrations/NinjaOneComplianceDashboard', () => ({
  default: () => null,
}));
vi.mock('../../../components/settings/integrations/ninjaone/OrganizationMappingManager', () => ({
  default: () => null,
}));
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const { createLocaleTranslationMock } = await import('@ee/__tests__/utils/localeTranslationMock');
  return createLocaleTranslationMock('msp/integrations');
});

import RmmIntegrationsSetup from '@alga-psa/integrations/components/settings/integrations/RmmIntegrationsSetup';
import { resolveIntegrationSettingsCategory } from '@alga-psa/integrations/lib/calendarAvailability';
import { GET as oauthCallback } from '../../../app/api/integrations/ninjaone/callback/route';

describe('NinjaOne OAuth callback landing URL', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    window.history.replaceState({}, '', '/');
  });

  it('opens the NinjaOne card on the settings page with the callback status', async () => {
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    // NinjaOne returning an error is the one outcome that needs no stored state.
    // The success URL shares its base and is checked by ninjaoneWebhookAuth.integration.
    const response = await oauthCallback(new NextRequest(
      'http://localhost/api/integrations/ninjaone/callback?error=access_denied'));
    const landing = new URL(response.headers.get('location')!);

    // A page of its own, so nothing depends on the legacy ?tab= redirect.
    const appDir = path.resolve(__dirname, '../../../../../../server/src/app');
    expect(fs.existsSync(path.join(appDir, landing.pathname, 'page.tsx'))).toBe(true);
    expect(landing.pathname).toBe('/msp/settings/integrations');
    expect(resolveIntegrationSettingsCategory(landing.searchParams.get('category'), true, false)).toBe('rmm');

    window.history.replaceState({}, '', `${landing.pathname}${landing.search}`);
    render(<RmmIntegrationsSetup />);

    await waitFor(() => {
      expect(actions.getNinjaOneConnectionStatus).toHaveBeenCalled();
      expect(document.getElementById('ninjaone-error-alert')?.textContent).toContain('access_denied');
    }, { timeout: 10_000 });
    // Still there once the connection status has loaded, which clears other errors.
    await waitFor(() => {
      expect(document.getElementById('ninjaone-integration-settings-card')).not.toBeNull();
    });
    expect(document.getElementById('ninjaone-error-alert')?.textContent).toContain('access_denied');
  });
});
