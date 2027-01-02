import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

const getCurrentProductPrincipalMock = vi.fn();
const getClientByIdMock = vi.fn();
const canManageEntraSyncMock = vi.fn();
const getClientLogoChangeAccessMock = vi.fn();
const checkCurrentUserPermissionMock = vi.fn();
const getClientPulseMock = vi.fn();
const listClientTimelineMock = vi.fn();
const getClientSoftwareSummaryMock = vi.fn();
const hasInventoryReadAccessMock = vi.fn();
const hasAssetAuditReadAccessMock = vi.fn();
const getSurveyClientSummaryMock = vi.fn();
const notFoundMock = vi.fn(() => {
  throw new Error('NEXT_NOT_FOUND');
});

function ClientDetailsMock() {
  return null;
}

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: (fn: unknown) => fn,
}));

vi.mock('next/navigation', () => ({
  notFound: notFoundMock,
}));

vi.mock('@/lib/productAccess', () => ({
  getCurrentProductPrincipal: getCurrentProductPrincipalMock,
}));

// The submit-on-behalf door has its own coverage (service-requests/mspSubmitAccess.test.tsx); here it is closed.
vi.mock('@/lib/service-requests/mspSubmitAccess', () => ({
  currentUserCanSubmitOnBehalf: async () => false,
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getClientById: getClientByIdMock,
  canManageEntraSync: canManageEntraSyncMock,
  getClientLogoChangeAccess: getClientLogoChangeAccessMock,
}));

vi.mock('@alga-psa/auth/actions/permissionActions', () => ({
  checkCurrentUserPermission: checkCurrentUserPermissionMock,
}));

vi.mock('@alga-psa/clients/actions/clientPulseActions', () => ({
  getClientPulse: getClientPulseMock,
}));

vi.mock('@alga-psa/clients/actions/clientTimelineActions', () => ({
  listClientTimeline: listClientTimelineMock,
}));

vi.mock('@alga-psa/assets/actions/softwareActions', () => ({
  getClientSoftwareSummary: getClientSoftwareSummaryMock,
}));

vi.mock('@alga-psa/inventory/actions', () => ({
  hasInventoryReadAccess: hasInventoryReadAccessMock,
}));

vi.mock('@alga-psa/assets/actions/assetAuditActions', () => ({
  hasAssetAuditReadAccess: hasAssetAuditReadAccessMock,
}));

vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({
  getSurveyClientSummary: getSurveyClientSummaryMock,
}));

vi.mock('@alga-psa/clients/components/clients/ClientDetails', () => ({
  default: ClientDetailsMock,
}));

vi.mock('@product/chat/context', () => ({
  AIChatContextBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@alga-psa/core/features', () => ({
  isEnterprise: false,
}));

vi.mock('@enterprise/lib/actions/integrations/huduDataActions', () => ({
  getHuduClientContext: vi.fn(),
}));

vi.mock('@alga-psa/clients/lib/credentialsVaultProbe', () => ({
  probeCredentialsVaultTierOk: vi.fn(),
}));

vi.mock('@enterprise/lib/actions/coManagedSeatTrialRecovery', () => ({
  hasSeatTrialRecoveryAction: vi.fn(),
}));

const { default: ClientPage } = await import('server/src/app/msp/clients/[id]/page');

describe('MSP client detail page product composition', () => {
  const findElementByType = (node: unknown, targetType: unknown): React.ReactElement | null => {
    if (!node || typeof node !== 'object') return null;
    const element = node as React.ReactElement<{ children?: unknown }>;
    if (element.type === targetType) return element;

    const children = element.props?.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const match = findElementByType(child, targetType);
        if (match) return match;
      }
      return null;
    }
    return findElementByType(children, targetType);
  };

  const getRenderedClientDetailProps = async () => {
    const result = await ClientPage({ params: Promise.resolve({ id: 'client-1' }) });
    const details = findElementByType(result, ClientDetailsMock);
    if (!details) {
      throw new Error('Expected client details element in render tree');
    }
    return details.props as Record<string, unknown>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getClientByIdMock.mockResolvedValue({ client_id: 'client-1', client_name: 'Acme' });
    canManageEntraSyncMock.mockResolvedValue(false);
    getClientLogoChangeAccessMock.mockResolvedValue(true);
    checkCurrentUserPermissionMock.mockResolvedValue(true);
    getClientPulseMock.mockResolvedValue({});
    listClientTimelineMock.mockResolvedValue({ items: [], nextCursor: null });
    getClientSoftwareSummaryMock.mockResolvedValue({ items: [], total: 0 });
    hasInventoryReadAccessMock.mockResolvedValue(false);
    hasAssetAuditReadAccessMock.mockResolvedValue(false);
    getSurveyClientSummaryMock.mockResolvedValue({ score: null });
  });

  it('routes AlgaDesk tenants through AlgaDesk-safe client detail mode', async () => {
    getCurrentProductPrincipalMock.mockResolvedValue({ productCode: 'algadesk' });

    const props = await getRenderedClientDetailProps();

    expect(props.isAlgaDeskMode).toBe(true);
    expect(props.initialSoftware).toBeUndefined();
    expect(getClientSoftwareSummaryMock).not.toHaveBeenCalled();
    expect(getSurveyClientSummaryMock).not.toHaveBeenCalled();
    expect(hasAssetAuditReadAccessMock).not.toHaveBeenCalled();
  });

  it('keeps PSA client detail composition for PSA tenants', async () => {
    getCurrentProductPrincipalMock.mockResolvedValue({ productCode: 'psa' });

    const props = await getRenderedClientDetailProps();

    expect(props.isAlgaDeskMode).toBe(false);
    expect(props.initialSoftware).toBeDefined();
    expect(props.initialCanChangeLogo).toBeDefined();
    await expect(props.initialCanChangeLogo).resolves.toBe(true);
    expect(getClientLogoChangeAccessMock).toHaveBeenCalledWith('client-1');
    expect(getClientSoftwareSummaryMock).toHaveBeenCalledWith({
      clientId: 'client-1',
      page: 1,
      sortBy: 'assets',
      sortDir: 'desc',
    });
    expect(getSurveyClientSummaryMock).toHaveBeenCalledWith('client-1');
  });

  it('calls notFound without firing streamed tile or probe queries when the client does not exist', async () => {
    getCurrentProductPrincipalMock.mockResolvedValue({ productCode: 'psa' });
    getClientByIdMock.mockResolvedValue(null);

    await expect(ClientPage({ params: Promise.resolve({ id: 'missing-client' }) })).rejects.toThrow('NEXT_NOT_FOUND');

    expect(notFoundMock).toHaveBeenCalledTimes(1);
    expect(getClientPulseMock).not.toHaveBeenCalled();
    expect(listClientTimelineMock).not.toHaveBeenCalled();
    expect(getClientSoftwareSummaryMock).not.toHaveBeenCalled();
    expect(getSurveyClientSummaryMock).not.toHaveBeenCalled();
    expect(getClientLogoChangeAccessMock).not.toHaveBeenCalled();
  });
});
