// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { React?: typeof React }).React = React;

const getCurrentTenantProductMock = vi.fn();
const getCurrentUserMock = vi.fn();
const getContactByContactNameIdMock = vi.fn();
const getAllClientsMock = vi.fn();
const getClientByIdMock = vi.fn();
const getContactPortalPermissionsMock = vi.fn();
const checkCurrentUserPermissionMock = vi.fn();
const getDocumentsByEntityMock = vi.fn();
const getInteractionsForEntityMock = vi.fn();
const getContactStatsMock = vi.fn();
const getContactTicketsSummaryMock = vi.fn();
const getContactRelatedWorkMock = vi.fn();
const getContactPortalSummaryMock = vi.fn();
const findTagsByEntityIdsMock = vi.fn();


vi.mock('@/lib/productAccess', () => ({
  getCurrentTenantProduct: getCurrentTenantProductMock,
}));

// The submit-on-behalf door has its own coverage (service-requests/mspSubmitAccess.test.tsx); here it is closed.
vi.mock('@/lib/service-requests/mspSubmitAccess', () => ({
  currentUserCanSubmitOnBehalf: async () => false,
}));

vi.mock('@alga-psa/user-composition/actions', () => ({
  getCurrentUser: getCurrentUserMock,
}));

vi.mock('@alga-psa/clients/actions', () => ({
  getContactByContactNameId: getContactByContactNameIdMock,
  getAllClients: getAllClientsMock,
  getClientById: getClientByIdMock,
  getContactPortalSummary: getContactPortalSummaryMock,
  getContactRelatedWork: getContactRelatedWorkMock,
  getContactStats: getContactStatsMock,
  getContactTicketsSummary: getContactTicketsSummaryMock,
  getInteractionsForEntity: getInteractionsForEntityMock,
}));

vi.mock('@alga-psa/auth/actions', () => ({
  getContactPortalPermissions: getContactPortalPermissionsMock,
  checkCurrentUserPermission: checkCurrentUserPermissionMock,
}));

vi.mock('@alga-psa/documents/actions/documentActions', () => ({
  getDocumentsByEntity: getDocumentsByEntityMock,
}));

vi.mock('@alga-psa/tags/actions', () => ({
  findTagsByEntityIds: findTagsByEntityIdsMock,
  isTagActionError: (value: unknown) => Boolean(value && typeof value === 'object' && 'error' in value),
}));

vi.mock('@alga-psa/tickets/lib/createTicketRoute', () => ({
  buildCreateTicketHref: vi.fn(() => '/msp/tickets/new'),
}));

vi.mock('@alga-psa/clients', async () => ({
  ContactBentoLayout: (await import('../../../../../../../../packages/clients/src/components/contacts/bento/ContactBentoLayout')).default,
}));

vi.mock('@alga-psa/assets/components/ContactAssetsSection', () => ({ ContactAssetsSection: () => null }));
vi.mock('@/components/marketing/ContactMarketingGate', () => ({ ContactMarketingGate: () => null }));
vi.mock('@alga-psa/tags/components', () => ({ TagManager: () => null }));
vi.mock('@alga-psa/ui/keyboard-shortcuts', () => ({ usePageCreateShortcut: () => undefined }));
vi.mock('@alga-psa/ui/components/RecordCrumb', () => ({ useRecordCrumb: () => undefined, PageHeaderCrumb: () => null }));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => isOpen ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ default: () => null }));
vi.mock('@alga-psa/ui', () => {
  const toast = { toast: vi.fn() };
  const drawer = { openDrawer: vi.fn(), closeDrawer: vi.fn() };
  return { useToast: () => toast, useDrawer: () => drawer };
});
vi.mock('@alga-psa/core/context/DocumentsCrossFeatureContext', () => ({
  useDocumentsCrossFeature: () => ({ renderDocuments: () => null }),
}));
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, string | number> = {}) =>
      String(values.defaultValue ?? key).replace(/{{(\w+)}}/g, (_, name) => String(values[name])),
  }),
  useFormatters: () => ({
    formatDate: () => 'Dec 1, 2026',
    formatNumber: (value: number) => String(value),
  }),
}));
vi.mock('../../../../../../../../packages/clients/src/components/contacts/ContactAvatarUpload', () => ({ default: () => null }));
vi.mock('../../../../../../../../packages/clients/src/components/contacts/ContactDetailsEdit', () => ({ default: () => null }));
vi.mock('../../../../../../../../packages/clients/src/components/contacts/ContactPortalTab', () => ({ ContactPortalTab: () => null }));
vi.mock('../../../../../../../../packages/clients/src/components/contacts/ContactCredentialsSection', () => ({ ContactCredentialsSection: () => null }));
vi.mock('../../../../../../../../packages/clients/src/components/interactions/QuickAddInteraction', () => ({ QuickAddInteraction: () => null }));
vi.mock('../../../../../../../../packages/clients/src/components/interactions/InteractionDetails', () => ({ default: () => null }));

vi.mock('@product/chat/context', () => ({
  AIChatContextBoundary: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: vi.fn().mockResolvedValue({
    t: (_key: string, fallback?: { defaultValue?: string }) => fallback?.defaultValue ?? '',
  }),
}));

const { ContactBentoLayout } = await import('@alga-psa/clients');
const { default: ContactPage } = await import('server/src/app/msp/contacts/[id]/page');

afterEach(cleanup);

describe('MSP contact detail page product composition', () => {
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

  const getRenderedBentoLayoutProps = async () => {
    const result = await ContactPage({
      params: Promise.resolve({ id: 'contact-1' }),
    });
    const layout = findElementByType(result, ContactBentoLayout);
    if (!layout) {
      throw new Error('Expected contact bento layout element in render tree');
    }
    return layout.props as Record<string, unknown>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getCurrentUserMock.mockResolvedValue({ user_id: 'user-1' });
    getContactByContactNameIdMock.mockResolvedValue({ contact_name_id: 'contact-1', full_name: 'Test Contact' });
    getClientByIdMock.mockResolvedValue({ client_id: 'client-1', client_name: 'Acme' });
    getContactPortalPermissionsMock.mockResolvedValue({ canInvite: true, canUpdateRoles: true, canRead: true });
    checkCurrentUserPermissionMock.mockResolvedValue(true);
    getDocumentsByEntityMock.mockResolvedValue([{ document_id: 'doc-1' }]);
    getInteractionsForEntityMock.mockResolvedValue([]);
    getContactStatsMock.mockResolvedValue(null);
    getContactTicketsSummaryMock.mockResolvedValue(null);
    getContactRelatedWorkMock.mockResolvedValue(null);
    getContactPortalSummaryMock.mockResolvedValue(null);
    findTagsByEntityIdsMock.mockResolvedValue([]);
  });

  it('routes AlgaDesk tenants through AlgaDesk-safe contact detail mode', async () => {
    getCurrentTenantProductMock.mockResolvedValue('algadesk');

    const props = await getRenderedBentoLayoutProps();

    expect(props.showDocuments).toBe(false);
    expect(props.documents).toEqual([]);
    expect(getDocumentsByEntityMock).not.toHaveBeenCalled();
    expect(props.showRelatedWork).toBe(false);
    expect(props.relatedWork).toBeNull();
    expect(getContactRelatedWorkMock).not.toHaveBeenCalled();
  });

  it('loads only the contact\'s own client and never the full client list', async () => {
    getCurrentTenantProductMock.mockResolvedValue('psa');
    getContactByContactNameIdMock.mockResolvedValue({
      contact_name_id: 'contact-1',
      full_name: 'Test Contact',
      client_id: 'client-1',
    });

    await getRenderedBentoLayoutProps();

    expect(getClientByIdMock).toHaveBeenCalledWith('client-1');
    expect(getAllClientsMock).not.toHaveBeenCalled();
  });

  it('T024 renders real contact summaries for a contact reader without ticket access', async () => {
    getCurrentTenantProductMock.mockResolvedValue('psa');
    checkCurrentUserPermissionMock.mockImplementation(async (resource, action) => resource === 'contact' && action === 'read');
    const stats = {
      openTickets: 0, urgentTickets: 0, totalTickets: 0,
      lastInteraction: { title: 'Check-in', type: 'Call', date: '2026-12-01T12:00:00Z' },
      satisfaction: { average: 4.5, count: 2 },
    };
    getContactStatsMock.mockResolvedValue(stats);
    getInteractionsForEntityMock.mockResolvedValue([
      { interaction_id: 'interaction-1', title: 'Check-in', interaction_date: stats.lastInteraction.date },
    ]);
    getContactTicketsSummaryMock.mockImplementation(async () => {
      if (!(await checkCurrentUserPermissionMock('ticket', 'read'))) {
        throw new Error('Permission denied: Cannot read tickets');
      }
      return { rows: [{ ticket_id: 'restricted-ticket', title: 'Restricted ticket title' }], totalCount: 1 };
    });

    const page = await ContactPage({ params: Promise.resolve({ id: 'contact-1' }) });
    const layout = findElementByType(page, ContactBentoLayout);
    expect(layout?.props).toMatchObject({ stats, ticketsSummary: null });
    expect((layout?.props as { stats: unknown }).stats).toEqual(stats);

    render(page);
    expect(screen.getByText('Check-in')).toBeTruthy();
    expect(screen.getByText('Last touch Dec 1, 2026 · call')).toBeTruthy();
    expect(screen.getByText('Survey rating 4.5 (2 responses)')).toBeTruthy();
    expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('ticket', 'read');
    expect(screen.queryByText('Restricted ticket title')).toBeNull();
    const emptyTickets = screen.getByText('No tickets yet');
    const ticketsTile = emptyTickets.closest('section') ?? emptyTickets.closest('[id$="-tickets-tile"]');
    expect(ticketsTile).toBeTruthy();
    expect(within(ticketsTile as HTMLElement).getByText('View all 0')).toBeTruthy();
    expect(ticketsTile?.querySelector('a[href^="/msp/tickets/"]:not([href="/msp/tickets/new"])')).toBeNull();
  });

  it('keeps PSA contact detail composition for PSA tenants', async () => {
    getCurrentTenantProductMock.mockResolvedValue('psa');

    const props = await getRenderedBentoLayoutProps();

    expect(props.showDocuments).toBe(true);
    expect(props.documents).toEqual([{ document_id: 'doc-1' }]);
    expect(getDocumentsByEntityMock).toHaveBeenCalledWith('contact-1', 'contact');
    expect(props.showRelatedWork).toBe(true);
    expect(getContactRelatedWorkMock).toHaveBeenCalledWith('contact-1');
    expect(checkCurrentUserPermissionMock).toHaveBeenCalledWith('contact', 'update');
    expect(props.canUpdateContact).toBe(true);
  });
});
