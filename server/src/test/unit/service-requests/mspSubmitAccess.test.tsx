/**
 * @vitest-environment jsdom
 *
 * alga-2026-0003313: the submit-on-behalf door (helper, client page, contact page) is closed wherever the
 * product surface closes /msp/service-requests (AlgaDesk, co_managed, co-managed seats), even for a user
 * holding ticket:create + client:read + contact:read. The real helper and route registry run; only the
 * principal, grants and the page data loaders are mocked. Child components are stubs that render the
 * "Submit service request" button exactly when they receive a submit href.
 */
import React, { useEffect, useState } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let principal: { productCode: 'psa' | 'algadesk' | 'co_managed'; surfaceKind?: string } = { productCode: 'psa' };
let grantedKeys: string[] = [];
const TECHNICIAN_GRANTS = ['ticket:create', 'client:read', 'contact:read'];

let principalReads = 0;

vi.mock('@/lib/productAccess', () => ({
  getCurrentProductPrincipal: async () => {
    principalReads += 1;
    return principal;
  },
  getCurrentTenantProduct: async () => principal.productCode,
}));

vi.mock('../../../lib/auth/currentUserGrants', () => ({
  resolveCurrentUserGrants: async (keys: string[]) => keys.filter((key) => grantedKeys.includes(key)),
}));

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound'); } }));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? _k }),
}));
vi.mock('@product/chat/context', () => ({ AIChatContextBoundary: ({ children }: any) => <>{children}</> }));
vi.mock('@alga-psa/ui/components/Alert', () => ({
  Alert: ({ children }: any) => <div>{children}</div>,
  AlertDescription: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@/components/marketing/ContactMarketingGate', () => ({ ContactMarketingGate: () => null }));
vi.mock('@alga-psa/assets/components/ContactAssetsSection', () => ({ ContactAssetsSection: () => null }));
vi.mock('@alga-psa/tickets/lib/createTicketRoute', () => ({ buildCreateTicketHref: () => '/msp/tickets/new' }));
vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getDocumentByClientId: async () => [],
  getDocumentsByEntity: async () => [],
}));
vi.mock('@alga-psa/surveys/actions/survey-actions/surveyDashboardActions', () => ({
  getSurveyClientSummary: async () => null,
}));
vi.mock('@alga-psa/tags/actions', () => ({ findTagsByEntityIds: async () => [], isTagActionError: () => false }));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: async () => ({ user_id: 'u1' }) }));
vi.mock('@alga-psa/auth/actions', () => ({
  getContactPortalPermissions: async () => ({}),
  checkCurrentUserPermission: async () => false,
}));
vi.mock('@alga-psa/auth/actions/permissionActions', () => ({ checkCurrentUserPermission: async () => false }));
vi.mock('@alga-psa/inventory/actions', () => ({ hasInventoryReadAccess: async () => false }));
vi.mock('@alga-psa/assets/actions/assetAuditActions', () => ({ hasAssetAuditReadAccess: async () => false }));
vi.mock('@alga-psa/assets/actions/softwareActions', () => ({ getClientSoftwareSummary: async () => ({}) }));
vi.mock('@alga-psa/clients/actions/clientPulseActions', () => ({ getClientPulse: async () => ({}) }));
vi.mock('@alga-psa/clients/actions/clientTimelineActions', () => ({ listClientTimeline: async () => ({ events: [] }) }));
vi.mock('@enterprise/lib/actions/integrations/huduDataActions', () => ({ getHuduClientContext: async () => ({ connected: false, mapped: false }) }));
vi.mock('@alga-psa/clients/lib/credentialsVaultProbe', () => ({ probeCredentialsVaultTierOk: async () => false }));
vi.mock('@enterprise/lib/actions/coManagedSeatTrialRecovery', () => ({ hasSeatTrialRecoveryAction: async () => false }));
vi.mock('@alga-psa/ui/lib/errorHandling', () => ({ isActionPermissionError: () => false }));
vi.mock('@alga-psa/clients/actions', () => ({
  getClientById: async () => ({ client_id: 'c1', client_name: 'Acme' }),
  canManageEntraSync: async () => false,
  getClientLogoChangeAccess: async () => false,
  getContactsByClient: async () => [],
  getContactByContactNameId: async () => ({
    contact_name_id: 'p1',
    full_name: 'Pat',
    client_id: 'c1',
  }),
  getContactPortalSummary: async () => null,
  getContactRelatedWork: async () => null,
  getContactStats: async () => null,
  getContactTicketsSummary: async () => null,
  getInteractionsForEntity: async () => [],
}));
function ClientDetailsStub({
  submitServiceRequestHref,
}: {
  submitServiceRequestHref?: string | PromiseLike<string | undefined>;
}) {
  const [href, setHref] = useState<string | undefined>(
    typeof submitServiceRequestHref === 'string' ? submitServiceRequestHref : undefined,
  );
  useEffect(() => {
    if (typeof submitServiceRequestHref === 'string' || submitServiceRequestHref === undefined) {
      setHref(submitServiceRequestHref);
      return;
    }
    let active = true;
    void Promise.resolve(submitServiceRequestHref).then((v) => {
      if (active) setHref(v);
    });
    return () => { active = false; };
  }, [submitServiceRequestHref]);
  return href ? <a href={href}>Submit service request</a> : null;
}

vi.mock('@alga-psa/clients/components/clients/ClientDetails', () => ({
  default: ClientDetailsStub,
}));
vi.mock('@alga-psa/clients', () => ({
  ClientDetails: ClientDetailsStub,
  ContactBentoLayout: ({ submitServiceRequestHref }: { submitServiceRequestHref?: string }) =>
    submitServiceRequestHref ? <a href={submitServiceRequestHref}>Submit service request</a> : null,
}));

import { currentUserCanSubmitOnBehalf } from '../../../lib/service-requests/mspSubmitAccess';
import ClientPage from '../../../app/msp/clients/[id]/page';
import ContactDetailPage from '../../../app/msp/contacts/[id]/page';

const BUTTON = /submit service request/i;

async function renderClientPage() {
  render(await ClientPage({ params: Promise.resolve({ id: 'c1' }) }));
}
async function renderContactPage() {
  render(await ContactDetailPage({ params: Promise.resolve({ id: 'p1' }) }));
}

describe('currentUserCanSubmitOnBehalf (alga-2026-0003313)', () => {
  beforeEach(() => {
    principal = { productCode: 'psa' };
    grantedKeys = [...TECHNICIAN_GRANTS];
    principalReads = 0;
  });
  afterEach(() => cleanup());

  it('PSA principal with the full submit set may submit, and both detail pages show the button', async () => {
    expect(await currentUserCanSubmitOnBehalf()).toBe(true);

    await renderClientPage();
    await waitFor(() =>
      expect(screen.getByText(BUTTON)).toHaveAttribute(
        'href',
        expect.stringContaining('/msp/service-requests/submit?clientId=c1')
      )
    );
    cleanup();
    await renderContactPage();
    expect(screen.getByText(BUTTON)).toHaveAttribute('href', expect.stringContaining('contactId=p1'));
  });

  it('co_managed principal with the full submit set may not submit; neither page shows the button', async () => {
    principal = { productCode: 'co_managed' };
    expect(await currentUserCanSubmitOnBehalf()).toBe(false);

    await renderClientPage();
    expect(screen.queryByText(BUTTON)).not.toBeInTheDocument();
    cleanup();
    await renderContactPage();
    expect(screen.queryByText(BUTTON)).not.toBeInTheDocument();
  });

  it('a co-managed seat principal (surfaceKind set) may not submit', async () => {
    principal = { productCode: 'psa', surfaceKind: 'co_managed_seat' };
    expect(await currentUserCanSubmitOnBehalf()).toBe(false);
    await renderClientPage();
    expect(screen.queryByText(BUTTON)).not.toBeInTheDocument();
  });

  it('an AlgaDesk principal may not submit', async () => {
    principal = { productCode: 'algadesk' };
    expect(await currentUserCanSubmitOnBehalf()).toBe(false);
  });

  it('a PSA principal missing ticket:create may not submit', async () => {
    grantedKeys = ['client:read', 'contact:read'];
    expect(await currentUserCanSubmitOnBehalf()).toBe(false);
    await renderClientPage();
    expect(screen.queryByText(BUTTON)).not.toBeInTheDocument();
  });

  it('checks permissions before reading tenant product data: a caller without the submit set never resolves the principal', async () => {
    grantedKeys = ['client:read'];
    expect(await currentUserCanSubmitOnBehalf()).toBe(false);
    expect(principalReads).toBe(0);

    grantedKeys = [...TECHNICIAN_GRANTS];
    expect(await currentUserCanSubmitOnBehalf()).toBe(true);
    expect(principalReads).toBe(1);
  });
});
