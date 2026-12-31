/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const useFeatureFlagMock = vi.hoisted(() => vi.fn());
const locale = vi.hoisted(() => ({ language: 'en' }));

vi.mock('next/navigation', () => ({
  useSearchParams: useSearchParamsMock,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

// Resolve integration category labels/descriptions against the real msp/settings
// translation bundle (the page calls t(key) without defaultValues).
vi.mock('@alga-psa/ui/lib/i18n/client', async () => {
  const path = await import('node:path');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const get = (obj: any, key: string) =>
    key.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
  const t = (key: string, options?: any) => {
    const settings = require(path.resolve(process.cwd(), 'public/locales', locale.language, 'msp/settings.json'));
    const template = get(settings, key) ?? options?.defaultValue ?? key;
    if (typeof template !== 'string') {
      return key;
    }
    return template.replace(/\{\{(\w+)\}\}/g, (match: string, name: string) =>
      options && options[name] != null ? String(options[name]) : match,
    );
  };
  return {
    useTranslation: () => ({ t, i18n: locale }),
    useFormatters: () => ({
      formatDate: (d: Date | string) => String(d),
      formatNumber: (n: number) => String(n),
      formatCurrency: (n: number) => String(n),
      formatRelativeTime: (d: Date | string) => String(d),
    }),
    useI18n: () => ({ locale: 'en' }),
    useOptionalI18n: () => ({ locale: 'en' }),
    detectClientLocale: () => 'en',
    I18nProvider: ({ children }: any) => children,
  };
});

// Drive edition exclusively via NEXT_PUBLIC_EDITION (the process-wide EDITION is
// 'enterprise' in the test env and would otherwise freeze isEnterprise true).
vi.mock('../../../../../../packages/integrations/src/lib/calendarAvailability', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../../packages/integrations/src/lib/calendarAvailability')>();
  const isCalendarEnterpriseEdition = (env: NodeJS.ProcessEnv = process.env) =>
    (env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';
  return {
    ...actual,
    isCalendarEnterpriseEdition,
    getVisibleIntegrationCategoryIds: (isEE = isCalendarEnterpriseEdition()) =>
      actual.getVisibleIntegrationCategoryIds(isEE),
    resolveIntegrationSettingsCategory: (requested: string | null | undefined, isEE = isCalendarEnterpriseEdition()) =>
      actual.resolveIntegrationSettingsCategory(requested, isEE),
    getVisibleUserProfileTabs: (isEE = isCalendarEnterpriseEdition()) =>
      actual.getVisibleUserProfileTabs(isEE),
    resolveUserProfileTab: (requested: string | null | undefined, isEE = isCalendarEnterpriseEdition()) =>
      actual.resolveUserProfileTab(requested, isEE),
  };
});

vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await vi.importActual<object>('@alga-psa/ui/hooks');
  return {
    ...actual,
    useFeatureFlag: useFeatureFlagMock,
  };
});

vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  __esModule: true,
  default: ({ tabs, defaultTab }: { tabs: Array<{ id: string; label: string; content: React.ReactNode }>; defaultTab: string }) => {
    // The page selects tabs by id (matches the real CustomTabs contract), not label.
    const selected = tabs.find((tab) => tab.id === defaultTab) ?? tabs[0];

    return (
      <div data-testid="custom-tabs-mock">
        <div>
          {tabs.map((tab) => (
            <span key={tab.id}>{tab.label}</span>
          ))}
        </div>
        <div>{selected?.content}</div>
      </div>
    );
  },
}));

vi.mock('@alga-psa/integrations/components/settings/integrations/AccountingIntegrationsSetup', () => ({
  __esModule: true,
  default: () => <div data-testid="accounting-integrations-setup-stub" />,
}));

vi.mock('@alga-psa/integrations/components/settings/integrations/RmmIntegrationsSetup', () => ({
  __esModule: true,
  default: () => <div data-testid="rmm-integrations-setup-stub" />,
}));

vi.mock('@alga-psa/integrations/components/settings/integrations/GoogleIntegrationSettings', () => ({
  __esModule: true,
  GoogleIntegrationSettings: () => <div data-testid="google-integration-settings-stub">Google Integration Settings</div>,
}));

vi.mock('@alga-psa/integrations/components/settings/integrations/MicrosoftIntegrationSettings', () => ({
  __esModule: true,
  MicrosoftIntegrationSettings: () => (
    <div data-testid="microsoft-integration-settings-stub">Microsoft Integration Settings</div>
  ),
}));

vi.mock('@alga-psa/integrations/components/settings/integrations/MspSsoLoginDomainsSettings', () => ({
  __esModule: true,
  MspSsoLoginDomainsSettings: () => <div data-testid="msp-sso-domains-stub">MSP SSO login domains</div>,
}));

vi.mock('@alga-psa/integrations/components', () => ({
  __esModule: true,
  EmailProviderConfiguration: () => <div data-testid="email-provider-config-stub">Inbound Email Settings</div>,
  CalendarIntegrationsSettings: () => <div data-testid="calendar-integrations-settings-stub" />,
}));
// The page imports EmailProviderConfiguration by relative path, so the
// barrel mock above never reaches it; stub the concrete module too, or the
// real component mounts and its provider load can outlive the test.
vi.mock('../../../../../../packages/integrations/src/components/email/EmailProviderConfiguration', () => ({
  EmailProviderConfiguration: () => <div data-testid="email-provider-config-stub">Inbound Email Settings</div>,
}));

vi.mock('@alga-psa/integrations/entra/components/entry', () => ({
  __esModule: true,
  EntraIntegrationSummaryCard: () => <div data-testid="entra-integration-settings-shell">Entra Settings Shell</div>,
}));

vi.mock('@alga-psa/ee-microsoft-teams/components', () => ({
  __esModule: true,
  TeamsIntegrationSettings: () => <div data-testid="teams-integration-settings-shell">Teams Integration Settings</div>,
}));

// The page renders Teams through the integrations-package enterprise wrapper, not
// the ee-microsoft-teams barrel.
vi.mock('../../../../../../packages/integrations/src/components/settings/integrations/TeamsEnterpriseIntegrationSettings', () => ({
  __esModule: true,
  TeamsEnterpriseIntegrationSettings: () =>
    process.env.NEXT_PUBLIC_EDITION === 'enterprise' ? (
      <div data-testid="teams-integration-settings-shell">Teams Integration Settings</div>
    ) : null,
}));

vi.mock('@product/billing/entry', () => ({
  __esModule: true,
  StripeConnectionSettings: () => <div data-testid="stripe-settings-shell">Stripe Settings Shell</div>,
}));

describe('IntegrationsSettingsPage Teams placement', () => {
  const originalEdition = process.env.NEXT_PUBLIC_EDITION;

  beforeEach(() => {
    locale.language = 'en';
    useSearchParamsMock.mockReturnValue({
      get: (key: string) => (key === 'category' ? 'communication' : null),
    });

    useFeatureFlagMock.mockImplementation((flagKey: string) => ({
      enabled: flagKey === 'teams-integration-ui',
      isLoading: false,
      error: null,
      value: flagKey === 'teams-integration-ui',
    }));
  });

  afterEach(() => {
    cleanup();
    if (originalEdition === undefined) {
      delete process.env.NEXT_PUBLIC_EDITION;
    } else {
      process.env.NEXT_PUBLIC_EDITION = originalEdition;
    }
    vi.clearAllMocks();
  });

  it.each([
    ['communication', 'Communication', /^Connectez des surfaces de boîte de réception/],
    ['rmm', 'RMM', /^Connectez des outils de surveillance/],
  ])('has one French title and the sentence of the open %s tab under it', async (category, tab, sentence) => {
    locale.language = 'fr';
    useSearchParamsMock.mockReturnValue(new URLSearchParams({ category }));
    const { default: IntegrationsSettingsPage } = await import(
      '@alga-psa/integrations/components/settings/integrations/IntegrationsSettingsPage'
    );

    render(<IntegrationsSettingsPage />);

    expect(screen.getByText(tab)).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Paramètres des intégrations' })).toBeVisible();
    expect(screen.getByText(sentence)).toBeVisible();
  });

  it('T027/T028/T036/T042/T071/T072/T073/T074/T395/T396/T417/T418/T419: omits Teams in CE communication settings while keeping Inbound Email visible', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';

    const { default: IntegrationsSettingsPage } = await import(
      '@alga-psa/integrations/components/settings/integrations/IntegrationsSettingsPage'
    );

    render(<IntegrationsSettingsPage />);

    expect(screen.getByText(/^Connect inbox and collaboration surfaces/)).toBeInTheDocument();
    expect(screen.getByTestId('email-provider-config-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('teams-integration-settings-shell')).not.toBeInTheDocument();
  });

  it('T062/T064/T068/T079/T080/T105/T106/T385/T386/T419: omits Teams from the Providers category while keeping Microsoft profiles visible in CE', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'community';
    useSearchParamsMock.mockReturnValue({
      get: (key: string) => (key === 'category' ? 'providers' : null),
    });

    const { default: IntegrationsSettingsPage } = await import(
      '@alga-psa/integrations/components/settings/integrations/IntegrationsSettingsPage'
    );

    render(<IntegrationsSettingsPage />);

    expect(screen.getByText('Google Integration Settings')).toBeInTheDocument();
    expect(screen.getByText('Microsoft Integration Settings')).toBeInTheDocument();
    // MSP SSO login-domain management moved to Settings -> Security (MspSsoAdvancedSection).
    expect(screen.queryByText('MSP SSO login domains')).not.toBeInTheDocument();
    expect(screen.queryByTestId('teams-integration-settings-shell')).not.toBeInTheDocument();
  });

  it('T040/T065/T066/T071/T072/T077/T078/T084/T097/T098/T389/T390/T391/T392/T395/T396/T403/T404/T417/T418/T420: renders Teams only in Communication when EE mode is enabled', async () => {
    process.env.NEXT_PUBLIC_EDITION = 'enterprise';

    const { default: IntegrationsSettingsPage } = await import(
      '@alga-psa/integrations/components/settings/integrations/IntegrationsSettingsPage'
    );

    render(<IntegrationsSettingsPage />);

    expect(screen.getByText(/^Connect inbox and collaboration surfaces/)).toBeInTheDocument();
    expect(screen.getByTestId('email-provider-config-stub')).toBeInTheDocument();
    expect(
      screen.queryByTestId('teams-integration-settings-shell') ||
        screen.queryByText('Loading Microsoft Teams settings...')
    ).toBeTruthy();
    expect(screen.queryByText('Microsoft Integration Settings')).not.toBeInTheDocument();
  });

});
