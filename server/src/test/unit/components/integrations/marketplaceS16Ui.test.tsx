/**
 * @vitest-environment jsdom
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const useSearchParamsMock = vi.hoisted(() => vi.fn());
const useFeatureFlagMock = vi.hoisted(() => vi.fn());
const checkCurrentUserPermissionsMock = vi.hoisted(() => vi.fn());
const routerPushMock = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useSearchParams: useSearchParamsMock,
  useRouter: () => ({ push: routerPushMock, replace: vi.fn(), prefetch: vi.fn() }),
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (
      key: string,
      opts?: { defaultValue?: string; defaultValue_one?: string; [k: string]: unknown }
    ) => {
      const raw = (opts?.count === 1 ? opts.defaultValue_one : undefined) ?? opts?.defaultValue ?? key;
      return raw.replace(/\{\{(\w+)\}\}/g, (_, k) =>
        opts && opts[k] !== undefined ? String(opts[k]) : `{{${k}}}`
      );
    },
    i18n: { language: 'en' },
  }),
  useI18n: () => ({ locale: 'en' }),
  useFormatters: () => ({
    locale: 'en',
    formatDate: (value: string) => value,
    formatCalendarDate: (value: string) => value.slice(0, 10),
  }),
}));

vi.mock('@alga-psa/ui/hooks', async () => {
  const actual = await vi.importActual<object>('@alga-psa/ui/hooks');
  return {
    ...actual,
    useFeatureFlag: useFeatureFlagMock,
  };
});

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: useFeatureFlagMock,
}));

vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermissions: checkCurrentUserPermissionsMock,
}));

vi.mock('@alga-psa/auth/hooks/useAccountingCapabilities', () => ({
  useAccountingCapabilities: () => ({ loaded: true, exportsExecute: false }),
}));
// Billing-area narrowing has its own permission check and tests; keep it out of the marketplace permission counts here.
vi.mock('@alga-psa/billing/components/billing-dashboard/useBillingAreaAccess', () => ({
  useBillingAreaAccess: () => ({ narrowed: false, permittedAreas: [] }),
}));

// Stub heavy sibling tabs inside BillingDashboard so we focus purely on tab gating & slot rendering.
vi.mock('@alga-psa/billing/components/billing-dashboard/quotes/QuotesTab', () => ({
  default: () => <div data-testid="quotes-tab">Quotes Tab</div>,
}));
vi.mock('@alga-psa/billing/components/billing-dashboard/contracts/ClientContractsTab', () => ({
  default: () => <div data-testid="client-contracts-tab">Client Contracts Tab</div>,
}));
vi.mock('@alga-psa/billing/components/billing-dashboard/contracts/ContractCadenceFrequencyAuditPanel', () => ({
  ContractCadenceFrequencyAuditPanel: () => null,
}));

// Stub heavy sibling panels in IntegrationsSettingsPage
vi.mock('../../../../../../packages/integrations/src/components/settings/integrations/AccountingIntegrationsSetup', () => ({
  default: () => <div data-testid="accounting-setup">Accounting Setup</div>,
}));
vi.mock('../../../../../../packages/integrations/src/components/settings/integrations/RmmIntegrationsSetup', () => ({
  default: () => <div data-testid="rmm-setup">RMM Setup</div>,
}));
vi.mock('../../../../../../packages/integrations/src/components/email/EmailProviderConfiguration', () => ({
  EmailProviderConfiguration: () => <div data-testid="email-setup">Email Setup</div>,
}));
vi.mock('../../../../../../packages/integrations/src/components/settings/integrations/ProviderCredentialsWorkbench', () => ({
  ProviderCredentialsWorkbench: () => <div data-testid="providers-setup">Providers Setup</div>,
}));
vi.mock('../../../../../../packages/integrations/src/components/settings/integrations/CalendarEnterpriseIntegrationSettings', () => ({
  CalendarEnterpriseIntegrationSettings: () => <div data-testid="calendar-setup">Calendar Setup</div>,
}));
vi.mock('../../../../../../packages/integrations/src/components/settings/integrations/TeamsEnterpriseIntegrationSettings', () => ({
  TeamsEnterpriseIntegrationSettings: () => <div data-testid="teams-setup">Teams Setup</div>,
}));
vi.mock('@alga-psa/integrations/entra/components/entry', () => ({
  EntraIntegrationSummaryCard: () => <div data-testid="entra-summary">Entra Summary</div>,
}));
vi.mock('@enterprise/components/settings/integrations/MarketplaceIntegrationSettings', () => ({
  default: () => <div data-testid="marketplace-settings-mounted">Marketplace Panel Mounted</div>,
}));
vi.mock('@enterprise/components/settings/integrations/HuduIntegrationSettings', () => ({
  default: () => <div data-testid="hudu-settings-mounted">Hudu Panel Mounted</div>,
}));
vi.mock('@alga-psa/ui/components/CustomTabs', () => ({
  __esModule: true,
  default: ({
    tabs,
    defaultTab,
  }: {
    tabs: Array<{ id: string; label: string; content: React.ReactNode }>;
    defaultTab: string;
  }) => {
    const selected = tabs.find((tab) => tab.id === defaultTab) ?? tabs[0];
    return (
      <div data-testid="custom-tabs-mock">
        <div>
          {tabs.map((tab) => (
            <span key={tab.id} data-testid={`tab-label-${tab.id}`}>
              {tab.label}
            </span>
          ))}
        </div>
        <div data-testid="active-tab-content">{selected?.content}</div>
      </div>
    );
  },
}));
vi.mock('../../../../../../packages/integrations/src/lib/calendarAvailability', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../../../../packages/integrations/src/lib/calendarAvailability')
  >();
  const isCalendarEnterpriseEdition = (env: NodeJS.ProcessEnv = process.env) =>
    (env.NEXT_PUBLIC_EDITION ?? '').toLowerCase() === 'enterprise';
  return {
    ...actual,
    isCalendarEnterpriseEdition,
    getVisibleIntegrationCategoryIds: (
      isEE = isCalendarEnterpriseEdition(),
      includeMarketplace = false
    ) => actual.getVisibleIntegrationCategoryIds(isEE, includeMarketplace),
    resolveIntegrationSettingsCategory: (
      requested: string | null | undefined,
      isEE = isCalendarEnterpriseEdition(),
      includeMarketplace = false
    ) => actual.resolveIntegrationSettingsCategory(requested, isEE, includeMarketplace),
  };
});

import IntegrationsSettingsPage from '../../../../../../packages/integrations/src/components/settings/integrations/IntegrationsSettingsPage';
import BillingDashboard from '../../../../../../packages/billing/src/components/billing-dashboard/BillingDashboard';
import MarketplaceIntegrationSettings from '@ee/components/settings/integrations/MarketplaceIntegrationSettings';
import MarketplaceBillingIssueQueueTab from '@ee/components/billing/MarketplaceBillingIssueQueueTab';
import CeMarketplaceBillingStub from '@alga-psa/ee-stubs/components/billing/MarketplaceBillingIssueQueueTab';

const CONN_UUID = '11111111-1111-4111-8111-111111111111';
const SOURCE_UUID = '22222222-2222-4222-8222-222222222222';
const PAGE_UUID = '33333333-3333-4333-8333-333333333333';
const ISSUE_UUID = '44444444-4444-4444-8444-444444444444';
const REVIEW_UUID = '55555555-5555-4555-8555-555555555555';
const CLIENT_UUID = '66666666-6666-4666-8666-666666666666';
const CONTRACT_UUID = '77777777-7777-4777-8777-777777777777';
const SERVICE_UUID = '88888888-8888-4888-8888-888888888888';
const INVOICE_UUID = '99999999-9999-4999-8999-999999999999';

describe('S16 Feature-Flag & Edition Gating (Integration Settings & Billing Dashboard)', () => {
  beforeEach(() => {
    vi.stubEnv('EDITION', 'enterprise');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'enterprise');
    useSearchParamsMock.mockReset();
    useFeatureFlagMock.mockReset();
    checkCurrentUserPermissionsMock.mockReset();
    useSearchParamsMock.mockReturnValue(new URLSearchParams());
    useFeatureFlagMock.mockReturnValue({ enabled: false, loading: false });
    checkCurrentUserPermissionsMock.mockResolvedValue([
      { resource: 'billing', action: 'read', granted: true },
      { resource: 'invoice', action: 'read', granted: true },
      { resource: 'billing', action: 'update', granted: true },
      { resource: 'invoice', action: 'update', granted: true },
    ]);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('hides Marketplace category in Integration Settings when marketplace-core flag is off and falls back ?category=marketplace', () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('category=marketplace'));
    useFeatureFlagMock.mockReturnValue({ enabled: false, loading: false });

    render(<IntegrationsSettingsPage />);

    expect(screen.queryByTestId('tab-label-marketplace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('marketplace-settings-mounted')).not.toBeInTheDocument();
    expect(screen.getByTestId('accounting-setup')).toBeInTheDocument();
  });

  it('hides Marketplace category in CE builds even when marketplace-core flag is true', () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    useSearchParamsMock.mockReturnValue(new URLSearchParams('category=marketplace'));
    useFeatureFlagMock.mockReturnValue({ enabled: true, loading: false });

    render(<IntegrationsSettingsPage />);

    expect(screen.queryByTestId('tab-label-marketplace')).not.toBeInTheDocument();
    expect(screen.queryByTestId('marketplace-settings-mounted')).not.toBeInTheDocument();
  });

  it('renders Marketplace category in EE when marketplace-core flag is enabled', async () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('category=marketplace'));
    useFeatureFlagMock.mockImplementation((flag: string) =>
      flag === 'marketplace-core'
        ? { enabled: true, loading: false }
        : { enabled: false, loading: false }
    );

    render(<IntegrationsSettingsPage />);

    expect(screen.getByTestId('tab-label-marketplace')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId('marketplace-settings-mounted')).toBeInTheDocument();
    });
  });

  it('hides Issue Queue tab in BillingDashboard when marketplace-core flag is off and makes zero marketplace permission checks', () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=marketplace-issues'));
    useFeatureFlagMock.mockReturnValue({ enabled: false, loading: false });

    render(
      <BillingDashboard
        initialServices={[]}
        marketplaceIssuesSlot={<div data-testid="marketplace-issues-slot">Issue Queue</div>}
      />
    );

    expect(screen.queryByTestId('marketplace-issues-slot')).not.toBeInTheDocument();
    expect(checkCurrentUserPermissionsMock).not.toHaveBeenCalled();
  });

  it('hides Issue Queue tab in CE builds even when marketplace-core flag is true', () => {
    vi.stubEnv('EDITION', 'community');
    vi.stubEnv('NEXT_PUBLIC_EDITION', 'community');
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=marketplace-issues'));
    useFeatureFlagMock.mockReturnValue({ enabled: true, loading: false });

    render(
      <BillingDashboard
        initialServices={[]}
        marketplaceIssuesSlot={<div data-testid="marketplace-issues-slot">Issue Queue</div>}
      />
    );

    expect(screen.queryByTestId('marketplace-issues-slot')).not.toBeInTheDocument();
  });

  it('renders Issue Queue tab in BillingDashboard in EE when marketplace-core flag is on and user has billing:read', async () => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams('tab=marketplace-issues'));
    useFeatureFlagMock.mockImplementation((flag: string) =>
      flag === 'marketplace-core'
        ? { enabled: true, loading: false }
        : { enabled: false, loading: false }
    );

    render(
      <BillingDashboard
        initialServices={[]}
        marketplaceIssuesSlot={<div data-testid="marketplace-issues-slot">Issue Queue Mounted</div>}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('marketplace-issues-slot')).toBeInTheDocument();
    });
  });

  it('renders inert Community Edition placeholder stubs cleanly', async () => {
    const actualSettingsStub = (
      await vi.importActual<{ default: React.ComponentType }>(
        '../../../../../../packages/ee/src/components/settings/integrations/MarketplaceIntegrationSettings'
      )
    ).default;
    const { unmount } = render(React.createElement(actualSettingsStub));
    expect(screen.getByText(/Enterprise Edition feature/i)).toBeInTheDocument();
    unmount();

    render(<CeMarketplaceBillingStub />);
    expect(screen.getByText(/Enterprise Edition feature/i)).toBeInTheDocument();
  });
});

describe('S16 T016 Interactive UI Flows (Sync Health & Billing Issue Queue)', () => {
  beforeEach(() => {
    useSearchParamsMock.mockReturnValue(new URLSearchParams());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('F032 / T016: inspects a failed staged page & stale/partial coverage, retries the failed page, and verifies recovered state', async () => {
    let retried = false;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/integrations/marketplace/health')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              providers: [],
              connections: [
                {
                  connectionId: CONN_UUID,
                  providerKey: 'synthetic-dist',
                  providerDisplayName: 'Synthetic Distributor',
                  providerRegistered: true,
                  contractVersion: '1.0',
                  displayName: 'Primary Distributor Feed',
                  status: 'active',
                  credentialSecretRefSlots: [{ key: 'client_secret', refName: 'dist/oauth-ref' }],
                  disabledAt: null,
                  createdAt: '2026-12-01T00:00:00.000Z',
                  updatedAt: '2026-12-10T00:00:00.000Z',
                  lastSuccessfulSyncAt: '2026-12-10T00:00:00.000Z',
                  affectedBindingsCount: 2,
                  openIssueCount: retried ? 0 : 1,
                  openReviewCount: 0,
                  staleSourceCount: retried ? 0 : 1,
                  failingSourceCount: retried ? 0 : 1,
                  sources: [
                    {
                      sourceId: SOURCE_UUID,
                      connectionId: CONN_UUID,
                      accountScope: 'reseller-east',
                      providerNamespace: 'prod',
                      readerKind: 'procurement',
                      streamKey: 'subscriptions',
                      streamDisplayName: 'Distributor Subscriptions',
                      feedMode: 'snapshot',
                      removalSemantics: 'complete_snapshot_absence',
                      status: 'active',
                      lastSuccessfulSyncAt: '2026-12-10T00:00:00.000Z',
                      latestCommittedAt: '2026-12-10T00:00:00.000Z',
                      coverageStatus: retried ? 'complete' : 'partial',
                      periodCoveredStart: '2026-12-01T00:00:00.000Z',
                      periodCoveredEnd: '2026-12-31T00:00:00.000Z',
                      lastCompleteWindowStart: null,
                      lastCompleteWindowEnd: null,
                      isStale: !retried,
                      stalenessReasons: retried ? [] : ['stale_age_exceeded'],
                      ageSinceLastCompleteMs: null,
                      latestRun: {
                        runId: 'run-1',
                        status: retried ? 'completed' : 'failed_retryable',
                        startedAt: '2026-12-10T00:00:00.000Z',
                        completedAt: '2026-12-10T00:01:00.000Z',
                        pagesProcessed: retried ? 2 : 1,
                        recordsAccepted: retried ? 4 : 2,
                        recordsDeduplicated: 0,
                        recordsRejected: 1,
                        failureCode: retried ? null : 'retryable',
                        failureMessage: retried ? null : 'Page 2 timed out',
                      },
                      failedPageCount: retried ? 0 : 1,
                      rowRejectionCount: 1,
                      affectedBindingsCount: 2,
                      openIssueCount: retried ? 0 : 1,
                      checkpoint: { cursor: retried ? 'p2' : 'p1', version: '2', hasActiveLease: false },
                      health: { isStale: !retried, stalenessReasons: retried ? [] : ['stale_age_exceeded'] },
                      inspectHref: `/msp/settings/integrations?category=marketplace&connectionId=${CONN_UUID}&sourceId=${SOURCE_UUID}`,
                    },
                  ],
                },
              ],
              summary: {
                registeredProviders: 0,
                totalConnections: 1,
                activeConnections: 1,
                totalSources: 1,
                staleSources: retried ? 0 : 1,
                failingSources: retried ? 0 : 1,
                totalAffectedBindings: 2,
                openIssues: retried ? 0 : 1,
                openReviews: 0,
              },
              permissions: { canRead: true, canUpdate: true },
            },
          }),
          { status: 200 }
        );
      }

      if (url.includes(`/sources/${SOURCE_UUID}/retry`) && init?.method === 'POST') {
        retried = true;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              runResult: { status: 'completed', recordsAccepted: 2 },
              inspection: {
                connection: {
                  connectionId: CONN_UUID,
                  displayName: 'Primary Distributor Feed',
                  providerKey: 'synthetic-dist',
                  providerDisplayName: 'Synthetic Distributor',
                  providerRegistered: true,
                  status: 'active',
                },
                source: {
                  sourceId: SOURCE_UUID,
                  accountScope: 'reseller-east',
                  providerNamespace: 'prod',
                  readerKind: 'procurement',
                  streamKey: 'subscriptions',
                  streamDisplayName: 'Distributor Subscriptions',
                  feedMode: 'snapshot',
                  removalSemantics: 'complete_snapshot_absence',
                  status: 'active',
                },
                health: { isStale: false, stalenessReasons: [] },
                runs: [
                  {
                    runId: 'run-2',
                    status: 'completed',
                    feedMode: 'snapshot',
                    startingCheckpoint: 'p1',
                    committedCheckpoint: 'p2',
                    pagesProcessed: 1,
                    recordsAccepted: 2,
                    recordsDeduplicated: 0,
                    recordsRejected: 0,
                    attemptCount: 1,
                    failureCode: null,
                    failureMessage: null,
                    startedAt: '2026-12-10T01:00:00.000Z',
                    completedAt: '2026-12-10T01:00:05.000Z',
                  },
                ],
                selectedRunId: 'run-2',
                stagedPages: [
                  {
                    stagedPageId: 'page-2-ok',
                    runId: 'run-2',
                    pageSequence: 2,
                    status: 'committed',
                    feedMode: 'snapshot',
                    completeness: 'complete',
                    requestedCheckpoint: 'p1',
                    nextCheckpoint: 'p2',
                    recordCount: 2,
                    acceptedCount: 2,
                    deduplicatedCount: 0,
                    rejectedCount: 0,
                    abortReason: null,
                    windowStart: '2026-12-01T00:00:00.000Z',
                    windowEnd: '2026-12-31T00:00:00.000Z',
                    stagedAt: '2026-12-10T01:00:01.000Z',
                    committedAt: '2026-12-10T01:00:02.000Z',
                    abortedAt: null,
                  },
                ],
                rowRejections: [],
                recentObservations: [],
                affectedBindings: [],
              },
            },
          }),
          { status: 200 }
        );
      }

      if (url.includes(`/sources/${SOURCE_UUID}`)) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              connection: {
                connectionId: CONN_UUID,
                displayName: 'Primary Distributor Feed',
                providerKey: 'synthetic-dist',
                providerDisplayName: 'Synthetic Distributor',
                providerRegistered: true,
                status: 'active',
              },
              source: {
                sourceId: SOURCE_UUID,
                accountScope: 'reseller-east',
                providerNamespace: 'prod',
                readerKind: 'procurement',
                streamKey: 'subscriptions',
                streamDisplayName: 'Distributor Subscriptions',
                feedMode: 'snapshot',
                removalSemantics: 'complete_snapshot_absence',
                status: 'active',
              },
              health: { isStale: true, stalenessReasons: ['stale_age_exceeded'] },
              runs: [
                {
                  runId: 'run-1',
                  status: 'failed_retryable',
                  feedMode: 'snapshot',
                  startingCheckpoint: null,
                  committedCheckpoint: 'p1',
                  pagesProcessed: 1,
                  recordsAccepted: 2,
                  recordsDeduplicated: 0,
                  recordsRejected: 1,
                  attemptCount: 2,
                  failureCode: 'retryable',
                  failureMessage: 'Page 2 timed out',
                  startedAt: '2026-12-10T00:00:00.000Z',
                  completedAt: '2026-12-10T00:01:00.000Z',
                },
                {
                  runId: 'run-older',
                  status: 'completed',
                  feedMode: 'snapshot',
                  startingCheckpoint: null,
                  committedCheckpoint: 'p1',
                  pagesProcessed: 1,
                  recordsAccepted: 2,
                  recordsDeduplicated: 0,
                  recordsRejected: 1,
                  attemptCount: 2,
                  failureCode: null,
                  failureMessage: null,
                  startedAt: '2026-12-09T00:00:00.000Z',
                  completedAt: '2026-12-09T00:01:00.000Z',
                },
              ],
              selectedRunId: url.endsWith('?runId=run-older') ? 'run-older' : 'run-1',
              stagedPages: url.endsWith('?runId=run-older') ? [] : [
                {
                  stagedPageId: PAGE_UUID,
                  runId: 'run-1',
                  pageSequence: 2,
                  status: 'aborted',
                  feedMode: 'snapshot',
                  completeness: 'partial',
                  requestedCheckpoint: 'p1',
                  nextCheckpoint: 'p2',
                  recordCount: 2,
                  acceptedCount: 0,
                  deduplicatedCount: 0,
                  rejectedCount: 0,
                  abortReason: 'Upstream HTTP 503 on page 2',
                  windowStart: '2026-12-01T00:00:00.000Z',
                  windowEnd: '2026-12-31T00:00:00.000Z',
                  stagedAt: '2026-12-10T00:00:30.000Z',
                  committedAt: null,
                  abortedAt: '2026-12-10T00:01:00.000Z',
                },
              ],
              rowRejections: url.endsWith('?runId=run-older') ? [] : [
                {
                  rejectionId: 'rej-1',
                  runId: 'run-1',
                  stagedPageId: PAGE_UUID,
                  sourceEvidenceRef: 'page-1:row-9',
                  externalId: 'sub-bad',
                  entityFamily: 'subscription_term',
                  reason: 'Negative seat balance',
                  field: 'quantityValue',
                  createdAt: '2026-12-10T00:00:15.000Z',
                },
              ],
              recentObservations: [],
              affectedBindings: [],
              permissions: { canRead: true, canUpdate: true },
            },
          }),
          { status: 200 }
        );
      }

      return new Response(JSON.stringify({ success: false, error: 'unexpected url' }), { status: 404 });
    });

    render(<MarketplaceIntegrationSettings />);

    // Zero-providers clean notice + connection health shown
    await waitFor(() => {
      expect(screen.getByText('Primary Distributor Feed')).toBeInTheDocument();
    });
    expect(screen.getByText(/No marketplace provider adapters are registered yet/i)).toBeInTheDocument();
    expect(screen.getByText('Distributor Subscriptions')).toBeInTheDocument();
    expect(screen.getByText('Partial')).toBeInTheDocument();
    expect(screen.getByText('Stale')).toBeInTheDocument();
    expect(screen.getByText(/1 failed\/aborted page/i)).toBeInTheDocument();

    // Inspect the failed page
    fireEvent.click(screen.getByRole('button', { name: /Inspect/i }));
    await waitFor(() => {
      expect(screen.getByText('Upstream HTTP 503 on page 2')).toBeInTheDocument();
      expect(screen.getByText('Negative seat balance')).toBeInTheDocument();
    });

    const olderRun = screen.getByRole('button', { name: /^completed /i, pressed: false });
    fireEvent.click(olderRun);
    await screen.findByRole('button', { name: /^completed /i, pressed: true });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/sources/${SOURCE_UUID}?runId=run-older`),
      expect.anything()
    );
    fireEvent.click(screen.getByRole('button', { name: /Page 2 timed out/i, pressed: false }));
    await screen.findByRole('button', { name: /Page 2 timed out/i, pressed: true });

    // Retry the failed page
    fireEvent.click(screen.getByRole('button', { name: /Retry page/i }));
    await waitFor(() => {
      expect(screen.getByText(/Retry finished with status "Completed"/)).toBeInTheDocument();
      expect(screen.getAllByText('Complete').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText('Fresh')).toBeInTheDocument();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/sources/${SOURCE_UUID}/retry`),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ stagedPageId: PAGE_UUID }),
      })
    );
  });

  it('F035 / T016: separates expected pool residual from actionable exceptions, renders human-readable names (no raw UUIDs), and runs Map/Acknowledge/Resolve flows', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/billing/marketplace/issues/map') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              reEvaluation: {
                evaluatedBindingIds: ['binding-a'],
                resolvedIssues: [{ issue_id: ISSUE_UUID }],
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/issues/${ISSUE_UUID}/acknowledge`) && init?.method === 'POST') {
        return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
      }
      if (url.includes(`/issues/${ISSUE_UUID}/resolve`) && init?.method === 'POST') {
        return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
      }
      if (url.includes(`/issues/${ISSUE_UUID}`)) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              issue: {
                issueId: ISSUE_UUID,
                clientName: 'Acme Corp',
                serviceName: 'Microsoft 365 Business Premium',
                status: 'open',
                firstOccurredAt: '2026-12-01T00:00:00.000Z',
                reopenCount: 1,
              },
              history: [
                {
                  historyId: 'h1',
                  sequenceNumber: 1,
                  eventType: 'opened',
                  fromStatus: null,
                  toStatus: 'open',
                  actor: 'reconciliation',
                  reason: 'Missing wholesale cost evidence',
                  resolutionKind: null,
                  evidenceRefs: ['ev-1'],
                  occurredAt: '2026-12-01T00:00:00.000Z',
                },
              ],
              expectedVariances: [],
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/billing/marketplace/issues')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              issues: [
                {
                  issueId: ISSUE_UUID,
                  bindingId: 'binding-a',
                  clientId: CLIENT_UUID,
                  clientName: 'Acme Corp',
                  clientContractId: CONTRACT_UUID,
                  contractName: 'Acme Managed IT 2026',
                  contractLineId: 'line-a',
                  serviceId: SERVICE_UUID,
                  serviceName: 'Microsoft 365 Business Premium',
                  serviceSku: 'M365-BP',
                  subjectMappingId: null,
                  subjectDisplayName: null,
                  subjectExternalIdentityId: null,
                  subjectFamily: null,
                  subjectConnectionId: null,
                  supplierOfferId: null,
                  offerDisplayName: null,
                  providerKey: 'synthetic-dist',
                  providerDisplayName: 'Synthetic Distributor',
                  connectionId: CONN_UUID,
                  connectionDisplayName: 'Primary Distributor Feed',
                  sourceId: SOURCE_UUID,
                  sourceLabel: 'reseller-east / subscriptions',
                  periodStart: '2026-12-01T00:00:00.000Z',
                  periodEnd: '2027-01-01T00:00:00.000Z',
                  measure: 'assigned_seats',
                  unitOfMeasure: 'seat',
                  quantityAuthority: 'assigned',
                  issueCode: 'missing_price_evidence',
                  severity: 'blocking',
                  scope: 'pricing',
                  status: 'open',
                  summary: 'Wholesale cost evidence missing for derived pricing.',
                  blocksBilling: true,
                  affectsQuantityMutation: false,
                  affectsDerivedCharge: true,
                  quantities: {
                    procured: '40',
                    assigned: '20',
                    contracted: '20',
                    billed: '18',
                    unitOfMeasure: 'seat',
                  },
                  pricing: {
                    currencyCode: 'EUR',
                    unitCost: null,
                    sellUnitRateMinorUnits: 2200,
                  },
                  firstOccurredAt: '2026-12-01T00:00:00.000Z',
                  openedAt: '2026-12-01T00:00:00.000Z',
                  lastOccurredAt: '2026-12-10T00:00:00.000Z',
                  occurrenceCount: 2,
                  reopenCount: 1,
                  acknowledgedAt: null,
                  acknowledgedBy: null,
                  acknowledgedReason: null,
                  resolvedAt: null,
                  resolvedBy: null,
                  resolutionKind: null,
                  resolutionReason: null,
                  evidenceRefs: ['ev-1'],
                  lastGoodEvidence: {},
                  links: {
                    sourceEvidenceHref: `/msp/settings/integrations?category=marketplace&connectionId=${CONN_UUID}&sourceId=${SOURCE_UUID}`,
                    contractHref: `/msp/billing?tab=client-contracts&clientContractId=${CONTRACT_UUID}`,
                    affectedDraftInvoices: [
                      {
                        invoiceId: INVOICE_UUID,
                        invoiceNumber: 'INV-DRAFT-1001',
                        status: 'draft',
                        currencyCode: 'EUR',
                        totalAmountMinorUnits: 44000,
                        billingPeriodStart: '2026-12-01',
                        billingPeriodEnd: '2027-01-01',
                        href: `/msp/billing?tab=invoicing&subtab=drafts&invoiceId=${INVOICE_UUID}`,
                      },
                    ],
                  },
                  historyCount: 1,
                },
              ],
              mappingReviews: [
                {
                  reviewId: REVIEW_UUID,
                  subjectKind: 'offer',
                  reviewStatus: 'unmapped',
                  connectionId: CONN_UUID,
                  connectionDisplayName: 'Primary Distributor Feed',
                  providerDisplayName: 'Synthetic Distributor',
                  externalIdentityId: null,
                  supplierOfferId: 'offer-1',
                  subjectMappingId: null,
                  accountScope: 'reseller-east',
                  subjectDisplayName: 'M365 BP Annual Offer',
                  externalSku: 'DIST-M365-BP-ANN',
                  reasonCode: 'no_product_match',
                  reasonDetail: 'No Alga product matched SKU DIST-M365-BP-ANN.',
                  candidates: [],
                  occurrenceCount: 1,
                  firstSeenAt: '2026-12-01T00:00:00.000Z',
                  lastSeenAt: '2026-12-01T00:00:00.000Z',
                  resolvedTargetKind: null,
                  resolvedTargetDisplayName: null,
                  resolvedBy: null,
                  resolvedAt: null,
                  resolutionNote: null,
                  retainedEvidenceRefs: [],
                  affectedContracts: [
                    {
                      clientContractId: CONTRACT_UUID,
                      clientName: 'Acme Corp',
                      contractName: 'Acme Managed IT 2026',
                      contractHref: `/msp/billing?tab=client-contracts&clientContractId=${CONTRACT_UUID}`,
                    },
                  ],
                  affectedDraftInvoices: [],
                  sourceEvidenceHref: `/msp/settings/integrations?category=marketplace&connectionId=${CONN_UUID}`,
                },
              ],
              expectedVariances: [
                {
                  bindingId: 'binding-b',
                  clientName: 'Beta Industries',
                  contractName: 'Beta Managed Services',
                  serviceName: 'Microsoft 365 Business Premium',
                  periodStart: '2026-12-01T00:00:00.000Z',
                  periodEnd: '2027-01-01T00:00:00.000Z',
                  code: 'expected_pool_residual',
                  category: 'expected_unused_capacity',
                  message: '4 unused seats remain at shared pool scope.',
                  procuredQuantity: '40',
                  assignedQuantity: '36',
                  poolResidualQuantity: '4',
                  contractedQuantity: '16',
                  billedQuantity: '16',
                  unitOfMeasure: 'seat',
                  contractHref: '/msp/billing?tab=client-contracts&clientContractId=contract-beta',
                },
              ],
              lookupOptions: {
                products: [
                  {
                    serviceId: SERVICE_UUID,
                    name: 'Microsoft 365 Business Premium',
                    sku: 'M365-BP',
                    unitOfMeasure: 'seat',
                  },
                ],
                supplierOffers: [],
                clients: [{ clientId: CLIENT_UUID, name: 'Acme Corp' }],
              },
              summary: {
                openIssuesCount: 1,
                acknowledgedIssuesCount: 0,
                resolvedIssuesCount: 0,
                blockingHoldsCount: 1,
                openMappingReviewsCount: 1,
                expectedVariancesCount: 1,
              },
              permissions: { canRead: true, canMutate: true },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    const { container } = render(<MarketplaceBillingIssueQueueTab />);

    await waitFor(() => {
      expect(screen.getByText('Acme Corp')).toBeInTheDocument();
    });

    // Human-readable names & deep links rendered; raw UUIDs never appear in visible text
    expect(screen.getByText('Acme Managed IT 2026')).toBeInTheDocument();
    expect(screen.getByText(/Draft INV-DRAFT-1001/i)).toBeInTheDocument();
    expect(screen.getByText(/Held derived charge/i)).toBeInTheDocument();
    expect(screen.getByText(/Unused pool capacity: 4 seat/i)).toBeInTheDocument();
    expect(container.textContent).not.toContain(CLIENT_UUID);
    expect(container.textContent).not.toContain(CONTRACT_UUID);
    expect(container.textContent).not.toContain(ISSUE_UUID);

    // Inspect History
    fireEvent.click(screen.getByRole('button', { name: /History \(1\)/i }));
    await waitFor(() => {
      expect(screen.getByText('Missing wholesale cost evidence')).toBeInTheDocument();
    });

    // Acknowledge with required reason (verifying hold preservation notice)
    fireEvent.click(screen.getByRole('button', { name: /^Acknowledge$/i }));
    const holdWarning = document.getElementById('marketplace-acknowledge-hold-warning');
    expect(holdWarning).toHaveTextContent(/does not clear active billing holds/i);
    fireEvent.change(screen.getByLabelText(/Reason \(required\)/i), {
      target: { value: 'Awaiting updated distributor cost sheet' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Confirm acknowledgement/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining(`/issues/${ISSUE_UUID}/acknowledge`),
        expect.objectContaining({ method: 'POST' })
      );
    });

    // Map unmapped subject review
    fireEvent.click(screen.getByRole('button', { name: /^Map$/i }));
    fireEvent.click(screen.getByRole('button', { name: /Save mapping & re-evaluate/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/billing/marketplace/issues/map',
        expect.objectContaining({ method: 'POST' })
      );
      expect(screen.getByText(/unrelated clients and drafts were not modified/i)).toBeInTheDocument();
    });
  });

  it('hides mutation controls in read-only mode on both Sync Health and Billing Issue Queue screens', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/integrations/marketplace/health')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              providers: [],
              connections: [],
              summary: {
                registeredProviders: 0,
                totalConnections: 0,
                activeConnections: 0,
                totalSources: 0,
                staleSources: 0,
                failingSources: 0,
                totalAffectedBindings: 0,
                openIssues: 0,
                openReviews: 0,
              },
              permissions: { canRead: true, canUpdate: false },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            issues: [],
            mappingReviews: [],
            expectedVariances: [],
            lookupOptions: { products: [], supplierOffers: [], clients: [] },
            summary: {
              openIssuesCount: 0,
              acknowledgedIssuesCount: 0,
              resolvedIssuesCount: 0,
              blockingHoldsCount: 0,
              openMappingReviewsCount: 0,
              expectedVariancesCount: 0,
            },
            permissions: { canRead: true, canMutate: false },
          },
        }),
        { status: 200 }
      );
    });

    const { unmount } = render(<MarketplaceIntegrationSettings />);
    await waitFor(() => {
      expect(screen.getByText(/read-only access to marketplace sync health/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Add connection/i })).not.toBeInTheDocument();
    unmount();

    render(<MarketplaceBillingIssueQueueTab />);
    await waitFor(() => {
      expect(screen.getByText(/Read-only view:/i)).toBeInTheDocument();
    });
  });

  it('auto-opens inspection for failing/stale source on connectionId-only deep link in MarketplaceIntegrationSettings', async () => {
    useSearchParamsMock.mockReturnValue(
      new URLSearchParams(`category=marketplace&connectionId=${CONN_UUID}`)
    );
    const HEALTHY_SOURCE_UUID = '22222222-2222-4222-8222-222222222221';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/integrations/marketplace/health')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              providers: [],
              connections: [
                {
                  connectionId: CONN_UUID,
                  providerKey: 'synthetic-dist',
                  providerDisplayName: 'Synthetic Distributor',
                  providerRegistered: true,
                  contractVersion: '1.0',
                  displayName: 'Primary Distributor Feed',
                  status: 'active',
                  credentialSecretRefSlots: [],
                  disabledAt: null,
                  createdAt: '2026-12-01T00:00:00.000Z',
                  updatedAt: '2026-12-10T00:00:00.000Z',
                  lastSuccessfulSyncAt: '2026-12-10T00:00:00.000Z',
                  affectedBindingsCount: 1,
                  openIssueCount: 1,
                  openReviewCount: 1,
                  staleSourceCount: 1,
                  failingSourceCount: 1,
                  sources: [
                    {
                      sourceId: HEALTHY_SOURCE_UUID,
                      connectionId: CONN_UUID,
                      accountScope: 'reseller-east',
                      providerNamespace: 'prod',
                      readerKind: 'procurement',
                      streamKey: 'offers',
                      streamDisplayName: 'Distributor Offers',
                      feedMode: 'snapshot',
                      removalSemantics: 'complete_snapshot_absence',
                      status: 'active',
                      lastSuccessfulSyncAt: '2026-12-10T00:00:00.000Z',
                      latestCommittedAt: '2026-12-10T00:00:00.000Z',
                      coverageStatus: 'complete',
                      periodCoveredStart: null,
                      periodCoveredEnd: null,
                      lastCompleteWindowStart: null,
                      lastCompleteWindowEnd: null,
                      isStale: false,
                      stalenessReasons: [],
                      ageSinceLastCompleteMs: null,
                      latestRun: {
                        runId: 'run-ok',
                        status: 'completed',
                        startedAt: '2026-12-10T00:00:00.000Z',
                        completedAt: '2026-12-10T00:00:01.000Z',
                        pagesProcessed: 1,
                        recordsAccepted: 1,
                        recordsDeduplicated: 0,
                        recordsRejected: 0,
                        failureCode: null,
                        failureMessage: null,
                      },
                      failedPageCount: 0,
                      rowRejectionCount: 0,
                      affectedBindingsCount: 0,
                      openIssueCount: 0,
                      checkpoint: null,
                      health: { isStale: false, stalenessReasons: [] },
                      inspectHref: `/msp/settings/integrations?category=marketplace&connectionId=${CONN_UUID}&sourceId=${HEALTHY_SOURCE_UUID}`,
                    },
                    {
                      sourceId: SOURCE_UUID,
                      connectionId: CONN_UUID,
                      accountScope: 'reseller-east',
                      providerNamespace: 'prod',
                      readerKind: 'procurement',
                      streamKey: 'subscriptions',
                      streamDisplayName: 'Distributor Subscriptions',
                      feedMode: 'snapshot',
                      removalSemantics: 'complete_snapshot_absence',
                      status: 'active',
                      lastSuccessfulSyncAt: null,
                      latestCommittedAt: null,
                      coverageStatus: 'partial',
                      periodCoveredStart: null,
                      periodCoveredEnd: null,
                      lastCompleteWindowStart: null,
                      lastCompleteWindowEnd: null,
                      isStale: true,
                      stalenessReasons: ['never_completed'],
                      ageSinceLastCompleteMs: null,
                      latestRun: {
                        runId: 'run-fail',
                        status: 'failed_retryable',
                        startedAt: '2026-12-10T00:00:00.000Z',
                        completedAt: '2026-12-10T00:00:05.000Z',
                        pagesProcessed: 1,
                        recordsAccepted: 0,
                        recordsDeduplicated: 0,
                        recordsRejected: 0,
                        failureCode: 'retryable',
                        failureMessage: 'Timed out',
                      },
                      failedPageCount: 1,
                      rowRejectionCount: 0,
                      affectedBindingsCount: 1,
                      openIssueCount: 1,
                      checkpoint: null,
                      health: { isStale: true, stalenessReasons: ['never_completed'] },
                      inspectHref: `/msp/settings/integrations?category=marketplace&connectionId=${CONN_UUID}&sourceId=${SOURCE_UUID}`,
                    },
                  ],
                },
              ],
              summary: {
                registeredProviders: 0,
                totalConnections: 1,
                activeConnections: 1,
                totalSources: 2,
                staleSources: 1,
                failingSources: 1,
                totalAffectedBindings: 1,
                openIssues: 1,
                openReviews: 1,
              },
              permissions: { canRead: true, canUpdate: true },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes(`/sources/${SOURCE_UUID}`)) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              connection: {
                connectionId: CONN_UUID,
                displayName: 'Primary Distributor Feed',
                providerKey: 'synthetic-dist',
                providerDisplayName: 'Synthetic Distributor',
                providerRegistered: true,
                status: 'active',
              },
              source: {
                sourceId: SOURCE_UUID,
                accountScope: 'reseller-east',
                providerNamespace: 'prod',
                readerKind: 'procurement',
                streamKey: 'subscriptions',
                streamDisplayName: 'Distributor Subscriptions',
                feedMode: 'snapshot',
                removalSemantics: 'complete_snapshot_absence',
                status: 'active',
              },
              health: { isStale: true, stalenessReasons: ['never_completed'] },
              runs: [],
              selectedRunId: null,
              stagedPages: [],
              rowRejections: [],
              recentObservations: [],
              affectedBindings: [],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    render(<MarketplaceIntegrationSettings />);

    await waitFor(() => {
      expect(
        screen.getByText('Primary Distributor Feed — Distributor Subscriptions')
      ).toBeInTheDocument();
    });
    expect(screen.getByText('1 failed/aborted page')).toHaveClass('text-destructive');
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/connections/${CONN_UUID}/sources/${SOURCE_UUID}`),
      expect.anything()
    );
  });

  it('supports Map action via mode: subject_mapping on an issue with subjectMappingId and null supplierOfferId', async () => {
    const EXT_IDENTITY_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SUBJECT_MAPPING_UUID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/billing/marketplace/issues/map') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              reEvaluation: {
                evaluatedBindingIds: ['binding-a'],
                resolvedIssues: [{ issue_id: ISSUE_UUID }],
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/billing/marketplace/issues')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              issues: [
                {
                  issueId: ISSUE_UUID,
                  bindingId: 'binding-a',
                  clientId: CLIENT_UUID,
                  clientName: 'Acme Corp',
                  clientContractId: CONTRACT_UUID,
                  contractName: 'Acme Managed IT 2026',
                  contractLineId: 'line-a',
                  serviceId: SERVICE_UUID,
                  serviceName: 'Microsoft 365 Business Premium',
                  serviceSku: 'M365-BP',
                  subjectMappingId: SUBJECT_MAPPING_UUID,
                  subjectDisplayName: 'Shared M365 Pool',
                  subjectExternalIdentityId: EXT_IDENTITY_UUID,
                  subjectFamily: 'pool',
                  subjectConnectionId: CONN_UUID,
                  supplierOfferId: null,
                  offerDisplayName: null,
                  providerKey: 'synthetic-dist',
                  providerDisplayName: 'Synthetic Distributor',
                  connectionId: CONN_UUID,
                  connectionDisplayName: 'Primary Distributor Feed',
                  sourceId: SOURCE_UUID,
                  sourceLabel: 'reseller-east / subscriptions',
                  periodStart: '2026-10-27T00:00:00.000Z',
                  periodEnd: '2026-11-26T00:00:00.000Z',
                  measure: 'assigned_seats',
                  unitOfMeasure: 'seat',
                  quantityAuthority: 'assigned',
                  issueCode: 'missing_evidence',
                  severity: 'blocking',
                  scope: 'pool',
                  status: 'open',
                  summary: 'Pool subject mapping requires repair.',
                  blocksBilling: true,
                  affectsQuantityMutation: true,
                  affectsDerivedCharge: true,
                  quantities: {
                    procured: null,
                    assigned: null,
                    contracted: '20',
                    billed: null,
                    unitOfMeasure: 'seat',
                  },
                  pricing: { currencyCode: 'EUR', unitCost: null, sellUnitRateMinorUnits: null },
                  firstOccurredAt: '2026-11-01T00:00:00.000Z',
                  openedAt: '2026-11-01T00:00:00.000Z',
                  lastOccurredAt: '2026-11-05T00:00:00.000Z',
                  occurrenceCount: 1,
                  reopenCount: 0,
                  acknowledgedAt: null,
                  acknowledgedBy: null,
                  acknowledgedReason: null,
                  resolvedAt: null,
                  resolvedBy: null,
                  resolutionKind: null,
                  resolutionReason: null,
                  evidenceRefs: [],
                  lastGoodEvidence: {},
                  links: {
                    sourceEvidenceHref: null,
                    contractHref: `/msp/billing?tab=client-contracts&clientContractId=${CONTRACT_UUID}`,
                    affectedDraftInvoices: [],
                  },
                  historyCount: 1,
                },
              ],
              mappingReviews: [],
              expectedVariances: [],
              lookupOptions: {
                products: [
                  {
                    serviceId: SERVICE_UUID,
                    name: 'Microsoft 365 Business Premium',
                    sku: 'M365-BP',
                    unitOfMeasure: 'seat',
                  },
                ],
                supplierOffers: [],
                clients: [{ clientId: CLIENT_UUID, name: 'Acme Corp' }],
              },
              summary: {
                openIssuesCount: 1,
                acknowledgedIssuesCount: 0,
                resolvedIssuesCount: 0,
                blockingHoldsCount: 1,
                openMappingReviewsCount: 0,
                expectedVariancesCount: 0,
              },
              permissions: { canRead: true, canMutate: true },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ success: false }), { status: 404 });
    });

    render(<MarketplaceBillingIssueQueueTab />);

    await waitFor(() => {
      expect(screen.getByText('Acme Corp')).toBeInTheDocument();
    });

    const mapBtn = document.getElementById(`marketplace-issue-map-button-${ISSUE_UUID}`);
    expect(mapBtn).toBeInTheDocument();
    fireEvent.click(mapBtn!);

    expect(screen.getByText(/Map subject — Shared M365 Pool/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Save mapping & re-evaluate/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/billing/marketplace/issues/map',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            mode: 'subject_mapping',
            connectionId: CONN_UUID,
            externalIdentityId: EXT_IDENTITY_UUID,
            subjectKind: 'pool',
            serviceId: SERVICE_UUID,
            unitOfMeasure: 'seat',
            periodStart: '2026-10-27T00:00:00.000Z',
            periodEnd: '2026-11-26T00:00:00.000Z',
            resolutionNote: null,
          }),
        })
      );
    });
  });
});
