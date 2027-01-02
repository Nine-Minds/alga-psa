/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabContent } from '@alga-psa/ui/components/CustomTabs';
import type { ClientPulse } from '../../../lib/commandCenterTypes';
import ClientCommandCenter from './ClientCommandCenter';

const getClientPulseMock = vi.fn();
const listClientTimelineMock = vi.fn();
const pushMock = vi.fn();
const openContactQuickViewMock = vi.fn();

vi.mock('../../../actions/clientPulseActions', () => ({
  getClientPulse: (...args: unknown[]) => getClientPulseMock(...args),
}));

vi.mock('../../../actions/clientTimelineActions', () => ({
  listClientTimeline: (...args: unknown[]) => listClientTimelineMock(...args),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

vi.mock('../../contacts/bento/useContactQuickViewDrawer', () => ({
  useContactQuickViewDrawer: () => openContactQuickViewMock,
}));

vi.mock('@alga-psa/ui/lib', () => ({
  useCurrencyFormat: () => ({ money: (cents: number) => `$${cents / 100}` }),
}));

vi.mock('@alga-psa/ui/components/ContactAvatar', () => ({
  __esModule: true,
  default: ({ contactName }: { contactName: string }) => <span>{contactName[0]}</span>,
}));

vi.mock('@alga-psa/ui/components/Drawer', () => ({
  __esModule: true,
  default: ({ id, isOpen, onClose, title, closeButtonId, children }: any) =>
    (isOpen ? (
      <div id={id}>
        <h2>{title}</h2>
        <button id={closeButtonId} type="button" onClick={onClose} />
        {children}
      </div>
    ) : null),
  DrawerHeader: ({ title, back, media, badges, actions }: any) => <div>{back}{media}{title}{badges}{actions}</div>,
  DrawerFooter: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ id, isOpen, onConfirm, title, confirmLabel }: {
    id: string;
    isOpen: boolean;
    onConfirm: () => void;
    title: string;
    confirmLabel: string;
  }) => (isOpen ? (
    <div id={id}>
      <span>{title}</span>
      <button type="button" onClick={onConfirm}>{confirmLabel}</button>
    </div>
  ) : null),
}));

vi.mock('@alga-psa/ui/components/bento', async () => {
  const actual = await vi.importActual<typeof import('@alga-psa/ui/components/bento')>(
    '@alga-psa/ui/components/bento',
  );
  return {
    ...actual,
    BentoTile: ({ id, title, action, children }: {
      id: string;
      title?: string;
      action?: React.ReactNode;
      children: React.ReactNode;
    }) => (
      <section id={id}>
        {title ? <h3>{title}</h3> : null}
        {action}
        {children}
      </section>
    ),
    BentoTileSkeleton: ({ id }: { id: string }) => <div id={id} />,
  };
});

const t = (key: string, options?: Record<string, unknown>) => {
  const count = typeof options?.count === 'number' ? options.count : null;
  const plural = count === 1 ? options?.defaultValue_one : options?.defaultValue_other;
  const value = options?.defaultValue ?? plural ?? key;
  return String(value).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? ''));
};

const pulse = (overrides: Partial<ClientPulse> = {}): ClientPulse => ({
  generatedAt: new Date().toISOString(),
  permissions: { tickets: true, billing: true, inventory: true, assets: true, documents: true },
  attention: [],
  service: { openCount: 1, oldestOpenDays: 2, overdueCount: 0, topOpen: [] },
  money: {
    aging: { currentCents: 0, d30Cents: 0, d60Cents: 0, d90PlusCents: 0 },
    outstandingTotalCents: 0,
    unpaidInvoiceCount: 0,
    draftInvoices: [],
    draftInvoiceCount: 0,
    activeContractCount: 1,
    currencyCode: 'USD',
  },
  installBase: { managedAssetCount: 3, soldUnitCount: 2, openRmaCount: 0, recentUnits: [] },
  people: { totalCount: 0, top: [] },
  locations: [],
  documents: { totalCount: 0, recent: [] },
  notes: { hasNotes: false, previewLines: [], lastEditedAt: null },
  record: {
    clientName: 'Acme Corp', url: 'example.com', accountManagerName: null, defaultContactName: null, defaultContactId: null,
    inboundDomains: [], taxRegion: null, clientSince: null, isInactive: false,
  },
  ...overrides,
});

const tab = (id: string, label: string): TabContent => ({ id, label, content: <div>{label} view</div> });

const baseProps = {
  idPrefix: 'cc',
  clientId: 'client-1',
  onTabUrlChange: vi.fn(),
  hasUnsavedRecordChanges: false,
  onDiscardRecordChanges: vi.fn(),
  onNewTicket: vi.fn(),
  onManageLocations: vi.fn(),
  surveySummary: null,
  renderSurveySummaryCard: () => null,
  t,
};

const renderCenter = (props: Partial<React.ComponentProps<typeof ClientCommandCenter>> = {}) =>
  render(<ClientCommandCenter {...baseProps} tabs={[tab('details', 'Details')]} {...props} />);

describe('ClientCommandCenter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getClientPulseMock.mockResolvedValue(pulse());
    listClientTimelineMock.mockResolvedValue({ events: [], nextCursor: null });
  });

  it('renders mixed drafts and materials in their own minor units alongside EUR aging', async () => {
    getClientPulseMock.mockResolvedValue(pulse({
      money: {
        ...pulse().money!, currencyCode: 'EUR',
        wip: {
          unbilledHours: 0, unbilledEntryCount: 0, unbilledMaterialCount: 1, oldestUnbilledDays: 1,
          unbilledMaterialsCents: 1200, materialsByCurrency: [{ currencyCode: 'USD', amountCents: 1200 }],
        },
      },
      attention: [{
        kind: 'draft_invoices', severity: 'amber', count: 2, refLabel: 'INV-1',
        amountsByCurrency: [{ currencyCode: 'JPY', amountCents: 10000 }, { currencyCode: 'KWD', amountCents: 1500 }],
      }],
    }));
    renderCenter();
    expect(await screen.findByText(/2 draft invoices.*10,000.*1\.500 unbilled/)).toBeInTheDocument();
    expect(screen.getByText(/\$12\.00 materials/)).toBeInTheDocument();
  });

  it('surfaces a pulse load failure instead of an empty page', async () => {
    getClientPulseMock.mockRejectedValue(new Error('boom'));
    renderCenter();

    await waitFor(() => {
      expect(document.getElementById('cc-pulse-error')).toHaveTextContent('Could not load the client snapshot.');
    });
  });

  // The action degrades a section it could not load to a missing key rather
  // than failing the whole snapshot, so the mosaic has to survive one.
  it('renders the rest of the mosaic when a pulse section is unavailable', async () => {
    const { money, ...withoutMoney } = pulse();
    getClientPulseMock.mockResolvedValue(withoutMoney);
    renderCenter();

    await waitFor(() => expect(document.getElementById('cc-card-record')).not.toBeNull());
    expect(document.getElementById('cc-card-money')).toBeNull();
    expect(document.getElementById('cc-card-service')).not.toBeNull();
    expect(document.getElementById('cc-card-install-base')).not.toBeNull();
    expect(document.getElementById('cc-card-people')).not.toBeNull();
    expect(document.getElementById('cc-pulse-error')).toBeNull();
  });

  it('formats the default location phone with its country and extension in the identity strip', async () => {
    getClientPulseMock.mockResolvedValue(pulse({ locations: [{
      location_id: 'loc-1', location_name: 'HQ', address_line1: null, city: null,
      phone: '+13202521658', phone_extension: '42', country_code: 'US', email: null,
      is_default: true, is_billing: false, is_shipping: false, contact_count: 0,
    }] }));
    renderCenter();
    expect(await screen.findAllByText('+1 320 252 1658 ext. 42')).toHaveLength(2);
    expect(document.getElementById('cc-identity')).toHaveTextContent('+1 320 252 1658 ext. 42');
  });

  describe('record card permission gating', () => {
    it('shows the Edit action and clickable client name row when canUpdateClient is true', async () => {
      const onTabUrlChange = vi.fn();
      renderCenter({ canUpdateClient: true, onTabUrlChange });

      const nameButton = await screen.findByRole('button', { name: 'Acme Corp' });
      expect(document.getElementById('cc-card-record-open')).toHaveTextContent('Edit');

      fireEvent.click(nameButton);
      expect(await screen.findByText('Details view')).toBeInTheDocument();
      expect(onTabUrlChange).toHaveBeenCalledWith('details');
    });

    it('hides RecordCard edit triggers when canUpdateClient is false', async () => {
      renderCenter({ canUpdateClient: false });

      await waitFor(() => expect(document.getElementById('cc-card-record')).not.toBeNull());
      expect(document.getElementById('cc-card-record-open')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Acme Corp' })).toBeNull();
      expect(screen.getByText('Acme Corp')).toBeInTheDocument();
    });
  });

  describe('deep links', () => {
    it('waits for an asynchronously registered tab before consuming ?tab=', async () => {
      const { rerender } = render(
        <ClientCommandCenter {...baseProps} tabs={[tab('details', 'Details')]} initialTabId="equipment" />,
      );

      await waitFor(() => expect(getClientPulseMock).toHaveBeenCalled());
      expect(screen.queryByText('Equipment view')).toBeNull();

      rerender(
        <ClientCommandCenter
          {...baseProps}
          tabs={[tab('details', 'Details'), tab('equipment', 'Equipment')]}
          initialTabId="equipment"
        />,
      );

      expect(await screen.findByText('Equipment view')).toBeInTheDocument();
    });

    it('consumes the deep link exactly once', async () => {
      const tabs = [tab('details', 'Details')];
      const { rerender } = render(
        <ClientCommandCenter {...baseProps} tabs={tabs} initialTabId="details" />,
      );

      expect(await screen.findByText('Details view')).toBeInTheDocument();

      fireEvent.click(document.getElementById('cc-focus-close')!);
      expect(screen.queryByText('Details view')).toBeNull();

      // A re-render with the same initialTabId must not re-open the focus view.
      rerender(<ClientCommandCenter {...baseProps} tabs={[...tabs]} initialTabId="details" />);
      expect(screen.queryByText('Details view')).toBeNull();
    });
  });

  describe('unsaved-record guard', () => {
    it('confirms before discarding pending record-form edits', async () => {
      const onDiscardRecordChanges = vi.fn();
      const onTabUrlChange = vi.fn();
      render(
        <ClientCommandCenter
          {...baseProps}
          tabs={[tab('details', 'Details')]}
          initialTabId="details"
          hasUnsavedRecordChanges
          onDiscardRecordChanges={onDiscardRecordChanges}
          onTabUrlChange={onTabUrlChange}
        />,
      );

      expect(await screen.findByText('Details view')).toBeInTheDocument();
      fireEvent.click(document.getElementById('cc-focus-close')!);

      expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
      expect(onDiscardRecordChanges).not.toHaveBeenCalled();
      expect(screen.getByText('Details view')).toBeInTheDocument();

      fireEvent.click(screen.getByText('Discard changes'));

      expect(onDiscardRecordChanges).toHaveBeenCalledTimes(1);
      expect(onTabUrlChange).toHaveBeenLastCalledWith(null);
      expect(screen.queryByText('Details view')).toBeNull();
    });

    it('does not guard focus views that do not edit the record buffer', async () => {
      render(
        <ClientCommandCenter
          {...baseProps}
          tabs={[tab('tickets', 'Tickets')]}
          initialTabId="tickets"
          hasUnsavedRecordChanges
        />,
      );

      expect(await screen.findByText('Tickets view')).toBeInTheDocument();
      fireEvent.click(document.getElementById('cc-focus-close')!);

      expect(screen.queryByText('Unsaved changes')).toBeNull();
      expect(screen.queryByText('Tickets view')).toBeNull();
    });
  });

  describe('service summary opener', () => {
    it('links the Service card to the Service summary view when the tab is registered', async () => {
      const onTabUrlChange = vi.fn();
      renderCenter({
        tabs: [tab('details', 'Details'), tab('service-summary', 'Service summary')],
        onTabUrlChange,
      });

      await waitFor(() => expect(document.getElementById('cc-card-service')).not.toBeNull());
      const link = document.getElementById('cc-card-service-link-service-summary');
      expect(link).toHaveTextContent('Service summary');

      fireEvent.click(link!);
      expect(await screen.findByText('Service summary view')).toBeInTheDocument();
      expect(onTabUrlChange).toHaveBeenLastCalledWith('service-summary');
    });

    it('offers no Service summary link when the tab is not registered', async () => {
      renderCenter();

      await waitFor(() => expect(document.getElementById('cc-card-service')).not.toBeNull());
      expect(document.getElementById('cc-card-service-link-service-summary')).toBeNull();
    });
  });

  describe('refetching', () => {
    it('refetches the pulse when refreshNonce bumps', async () => {
      const { rerender } = renderCenter();
      await waitFor(() => expect(getClientPulseMock).toHaveBeenCalledTimes(1));

      rerender(<ClientCommandCenter {...baseProps} tabs={[tab('details', 'Details')]} refreshNonce={1} />);
      await waitFor(() => expect(getClientPulseMock).toHaveBeenCalledTimes(2));
    });

    it('refetches the pulse after a contact quick view saves changes', async () => {
      getClientPulseMock.mockResolvedValue(pulse({
        people: {
          totalCount: 1,
          top: [{ contact_name_id: 'c-1', full_name: 'Ada Lovelace', role: null, email: null, phone: null, phone_extension: null, is_default: false, avatarUrl: null }],
        },
      }));
      renderCenter();

      fireEvent.click(await screen.findByText('Ada Lovelace'));
      expect(openContactQuickViewMock).toHaveBeenCalledWith('c-1', expect.objectContaining({
        onChangesSaved: expect.any(Function),
      }));

      await waitFor(() => expect(getClientPulseMock).toHaveBeenCalledTimes(1));
      openContactQuickViewMock.mock.calls[0][1].onChangesSaved();
      await waitFor(() => expect(getClientPulseMock).toHaveBeenCalledTimes(2));
    });
  });

  describe('AlgaDesk mode', () => {
    it('drops the billing and inventory tiles', async () => {
      renderCenter({ isAlgaDeskMode: true });

      // Gate on a pulse-dependent card so the snapshot has actually loaded before
      // asserting tile presence — the 'Service' label alone races the async pulse
      // fetch under load and can resolve before the mosaic finishes rendering.
      await waitFor(() => expect(document.getElementById('cc-card-record')).not.toBeNull());
      expect(document.getElementById('cc-card-money')).toBeNull();
      expect(document.getElementById('cc-card-install-base')).toBeNull();
      expect(document.getElementById('cc-card-people')).not.toBeNull();
    });

    it('keeps them for PSA tenants', async () => {
      renderCenter();

      await waitFor(() => expect(document.getElementById('cc-card-money')).not.toBeNull());
      expect(document.getElementById('cc-card-install-base')).not.toBeNull();
    });
  });

  describe('flag routing', () => {
    const routed = async (
      refType: string,
      refId: string,
      tabs: TabContent[] = [tab('details', 'Details')],
      extra: Partial<React.ComponentProps<typeof ClientCommandCenter>> = {},
    ) => {
      getClientPulseMock.mockResolvedValue(pulse({
        attention: [{ kind: 'ticket_overdue', severity: 'amber', count: 1, refType: refType as never, refId, refLabel: '#1' }],
      }));
      renderCenter({ tabs, ...extra });
      const button = await screen.findByText(/overdue ticket/);
      fireEvent.click(button.closest('button')!);
    };

    it('navigates to an invoice', async () => {
      await routed('invoice', 'inv-1');
      expect(pushMock).toHaveBeenCalledWith('/msp/invoices/inv-1');
    });

    it('navigates to the sales order list', async () => {
      await routed('sales_order', 'so-1');
      expect(pushMock).toHaveBeenCalledWith('/msp/inventory/sales-orders');
    });

    it('navigates to the RMA list', async () => {
      await routed('rma', 'rma-1');
      expect(pushMock).toHaveBeenCalledWith('/msp/inventory/rma');
    });

    it('navigates to a ticket when no drawer is composed in', async () => {
      await routed('ticket', 'tk-1');
      expect(pushMock).toHaveBeenCalledWith('/msp/tickets/tk-1');
    });

    it('prefers the composed ticket drawer over navigation', async () => {
      const onOpenTicketDetails = vi.fn();
      await routed('ticket', 'tk-1', [tab('details', 'Details')], { onOpenTicketDetails });

      expect(onOpenTicketDetails).toHaveBeenCalledWith('tk-1');
      expect(pushMock).not.toHaveBeenCalled();
    });

    it('opens the equipment focus view for a stock unit', async () => {
      await routed('stock_unit', 'u-1', [tab('details', 'Details'), tab('equipment', 'Equipment')]);
      expect(await screen.findByText('Equipment view')).toBeInTheDocument();
    });

    it('opens the interactions focus view for an interaction', async () => {
      await routed('interaction', 'i-1', [tab('details', 'Details'), tab('interactions', 'Interactions')]);
      expect(await screen.findByText('Interactions view')).toBeInTheDocument();
    });
  });
});

describe('ClientCommandCenter software tile and quick links', () => {
  const softwareResponse = {
    rows: [
      { software_id: 's1', title: 'Google Chrome', versions: ['125'], asset_count: 4, assets: [], last_seen: null },
      { software_id: 's2', title: '7-Zip', versions: [], asset_count: 2, assets: [], last_seen: null },
    ],
    total: 12,
    page: 1,
    limit: 50,
  };
  const getSoftwareSummary = vi.fn();
  const allTabs = [tab('details', 'Details'), tab('contacts', 'Contacts'), tab('assets', 'Assets'), tab('software', 'Software')];

  beforeEach(() => {
    vi.clearAllMocks();
    getClientPulseMock.mockResolvedValue(pulse());
    listClientTimelineMock.mockResolvedValue({ events: [], nextCursor: null });
    getSoftwareSummary.mockResolvedValue(softwareResponse);
  });

  it('shows Contacts, Assets and Software quick links that open their focus views', async () => {
    const onTabUrlChange = vi.fn();
    renderCenter({ tabs: allTabs, getSoftwareSummary, onTabUrlChange });

    const nav = document.getElementById('cc-quick-links');
    expect(nav).not.toBeNull();
    expect(['contacts', 'assets', 'software'].map((k) => document.getElementById(`cc-quick-link-${k}`)?.textContent))
      .toEqual(['Contacts', 'Assets', 'Software']);

    fireEvent.click(document.getElementById('cc-quick-link-software')!);
    expect(await screen.findByText('Software view')).toBeInTheDocument();
    expect(onTabUrlChange).toHaveBeenCalledWith('software');
  });

  it('shows Opportunities as a quick link that opens its focus view', async () => {
    const onTabUrlChange = vi.fn();
    renderCenter({ tabs: [...allTabs, tab('opportunities', 'Opportunities')], getSoftwareSummary, onTabUrlChange });

    const link = document.getElementById('cc-open-opportunities');
    expect(document.getElementById('cc-quick-links')).toContainElement(link);
    expect(link).toHaveTextContent('Opportunities');

    fireEvent.click(link!);
    expect(await screen.findByText('Opportunities view')).toBeInTheDocument();
    expect(onTabUrlChange).toHaveBeenCalledWith('opportunities');
  });

  it('does not render the identity row when there are no identity items', async () => {
    getClientPulseMock.mockResolvedValue(pulse({ record: { ...pulse().record, url: null } }));
    renderCenter({ tabs: allTabs, getSoftwareSummary });

    await waitFor(() => expect(document.getElementById('cc-card-record')).not.toBeNull());
    expect(document.getElementById('cc-identity')).toBeNull();
    expect(document.getElementById('cc-command-center')!.firstElementChild).toBe(document.getElementById('cc-quick-links'));
  });

  it('only renders quick links for views that exist', () => {
    renderCenter({ tabs: [tab('details', 'Details'), tab('contacts', 'Contacts')] });
    expect(document.getElementById('cc-quick-link-contacts')).not.toBeNull();
    expect(document.getElementById('cc-quick-link-assets')).toBeNull();
    expect(document.getElementById('cc-quick-link-software')).toBeNull();
    expect(document.getElementById('cc-open-opportunities')).toBeNull();
  });

  it('renders the tile with top titles and the total, and opens the Software focus view', async () => {
    renderCenter({ tabs: allTabs, getSoftwareSummary });

    expect(await screen.findByText('Google Chrome')).toBeInTheDocument();
    expect(screen.getByText('7-Zip')).toBeInTheDocument();
    expect(screen.getByText('12')).toBeInTheDocument();
    expect(getSoftwareSummary).toHaveBeenCalledWith({ clientId: 'client-1', page: 1, sortBy: 'assets', sortDir: 'desc' });

    fireEvent.click(document.getElementById('cc-card-software-open')!);
    expect(await screen.findByText('Software view')).toBeInTheDocument();
  });

  it('hides the tile when no software reader is provided', async () => {
    renderCenter({ tabs: allTabs });
    await waitFor(() => expect(document.getElementById('cc-card-service')).not.toBeNull());
    expect(document.getElementById('cc-card-software')).toBeNull();
  });

  it('keeps existing deep links working alongside the software view', async () => {
    renderCenter({ tabs: allTabs, getSoftwareSummary, initialTabId: 'contacts' });
    expect(await screen.findByText('Contacts view')).toBeInTheDocument();
  });
});
