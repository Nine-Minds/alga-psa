/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'react-hot-toast';
import type { AssetCheckoutRecord } from '@alga-psa/types';
import { ClientDrawerContext, ContactDrawerContext } from '@alga-psa/ui';

const mockGetAssetCheckouts = vi.fn();
const mockMutate = vi.fn();
const mockApprove = vi.fn();
const mockReject = vi.fn();
const mockRequestCheckin = vi.fn();
const mockResend = vi.fn();
const mockMarkAccepted = vi.fn();
const featureFlag = vi.hoisted(() => ({ enabled: false }));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: featureFlag.enabled, loading: false }),
}));

vi.mock('swr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('swr')>();
  return {
    ...actual,
    useSWRConfig: () => ({ mutate: mockMutate }),
  };
});

vi.mock('../../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: (...args: unknown[]) => mockGetAssetCheckouts(...args),
  checkOutAsset: vi.fn(),
  checkInAsset: vi.fn(),
  approveAssetCheckout: (...args: unknown[]) => mockApprove(...args),
  rejectAssetCheckout: (...args: unknown[]) => mockReject(...args),
  requestAssetCheckin: (...args: unknown[]) => mockRequestCheckin(...args),
  resendAssetCheckoutAcceptance: (...args: unknown[]) => mockResend(...args),
  markAssetCheckoutAccepted: (...args: unknown[]) => mockMarkAccepted(...args),
}));

vi.mock('react-hot-toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer, id }: any) =>
    isOpen ? (
      <div id={id} role="dialog">
        {children}
        <div>{footer}</div>
      </div>
    ) : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/TextArea', () => ({
  TextArea: ({ id, value, onChange, label: _l, ...props }: any) => (
    <textarea id={id} value={value} onChange={onChange} {...props} />
  ),
}));

vi.mock('./CheckOutDialog', () => ({
  CheckOutDialog: ({
    isOpen,
    id,
    transfer,
    ownership,
    clientName,
  }: {
    isOpen: boolean;
    id?: string;
    transfer?: boolean;
    ownership?: 'client' | 'msp';
    clientName?: string | null;
  }) =>
    isOpen ? (
      <div
        data-testid="mock-checkout-dialog"
        id={id}
        data-transfer={String(Boolean(transfer))}
        data-ownership={ownership ?? 'client'}
        data-client-name={clientName ?? ''}
      />
    ) : null,
}));

vi.mock('./CheckInDialog', () => ({
  CheckInDialog: ({ isOpen, id, checkoutId }: { isOpen: boolean; id?: string; checkoutId: string }) =>
    isOpen ? <div data-testid="mock-checkin-dialog" id={id} data-checkout-id={checkoutId} /> : null,
}));

vi.mock('./EditExpectedCheckinDialog', () => ({
  EditExpectedCheckinDialog: ({
    isOpen,
    id,
    checkoutId,
    currentExpectedCheckinAt,
  }: {
    isOpen: boolean;
    id?: string;
    checkoutId: string;
    currentExpectedCheckinAt?: string | null;
  }) =>
    isOpen ? (
      <div
        data-testid="mock-edit-expected-dialog"
        id={id}
        data-checkout-id={checkoutId}
        data-current={currentExpectedCheckinAt ?? ''}
      />
    ) : null,
}));

const stableT = (key: string, options?: Record<string, unknown>) => {
  let text = String(options?.defaultValue ?? key);
  for (const [name, value] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    text = text.replace(`{{${name}}}`, String(value));
  }
  return text;
};
const stableTranslation = { t: stableT };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => stableTranslation }));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));

import { AssetHolderRow } from './AssetHolderRow';
import { AssetSurfaceAccessProvider } from '../../context/AssetSurfaceAccessContext';

const ASSET_ID = '11111111-1111-4111-8111-111111111111';
const CLIENT_ID = '22222222-2222-4222-8222-222222222222';
const HOLDER_UUID = '33333333-3333-4333-8333-333333333333';

function makeCheckout(overrides: Partial<AssetCheckoutRecord> = {}): AssetCheckoutRecord {
  return {
    checkout_id: 'co-1',
    item_kind: 'asset',
    item_id: ASSET_ID,
    quantity: 1,
    holder_kind: 'contact',
    holder_id: HOLDER_UUID,
    holder_name: 'Jane Doe',
    holder_client_id: CLIENT_ID,
    client_id: CLIENT_ID,
    checked_out_at: '2026-11-01T12:00:00.000Z',
    checked_out_by: 'u-1',
    checked_out_by_name: 'Tech Alice',
    expected_checkin_at: null,
    checked_in_at: null,
    checked_in_by: null,
    checked_in_by_name: null,
    checkout_note: null,
    checkin_note: null,
    source: 'manual',
    state: 'open',
    acceptance_state: 'not_required',
    acceptance_request_id: null,
    is_overdue: false,
    ...overrides,
  };
}

function renderRow(
  props: Partial<React.ComponentProps<typeof AssetHolderRow>> = {},
  options: {
    access?: any;
    contactDrawer?: { openContactDrawer: (id: string, opts?: any) => void };
    clientDrawer?: { openClientDrawer: (id: string) => void | Promise<void> };
  } = {}
) {
  return render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <ContactDrawerContext value={options.contactDrawer}>
        <ClientDrawerContext value={options.clientDrawer as any}>
          <AssetSurfaceAccessProvider access={options.access}>
            <AssetHolderRow
              assetId={ASSET_ID}
              clientId={CLIENT_ID}
              assetName="MacBook Pro"
              assetTag="AST-100"
              currentStatus="active"
              {...props}
            />
          </AssetSurfaceAccessProvider>
        </ClientDrawerContext>
      </ContactDrawerContext>
    </SWRConfig>
  );
}

describe('AssetHolderRow & CheckoutHolderChip (F018)', () => {
  beforeEach(() => {
    featureFlag.enabled = false;
    mockGetAssetCheckouts.mockReset();
    mockMutate.mockReset();
    mockResend.mockReset();
    mockMarkAccepted.mockReset();
  });

  afterEach(cleanup);

  it('renders available state with Check out action when unassigned', async () => {
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: null, checkouts: [] });
    renderRow();

    expect(await screen.findByText('Available')).toBeInTheDocument();
    const checkOutBtn = document.getElementById('asset-checkout-button') as HTMLButtonElement;
    expect(checkOutBtn).not.toBeNull();
    expect(document.getElementById('asset-checkin-button')).toBeNull();

    fireEvent.click(checkOutBtn);
    expect(screen.getByTestId('mock-checkout-dialog')).toBeInTheDocument();
  });

  it('renders contact holder chip opening contact drawer when mounted, and invalidates SWR cache on edit', async () => {
    const openContactDrawer = vi.fn();
    mockGetAssetCheckouts.mockResolvedValue({
      open_checkout: makeCheckout({ holder_kind: 'contact', holder_name: 'Dorothy Gale' }),
      checkouts: [],
    });

    renderRow({}, { contactDrawer: { openContactDrawer } });

    const chip = await waitFor(() => {
      const el = document.getElementById('asset-holder-chip');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(chip.tagName).toBe('BUTTON');
    expect(chip.textContent).toContain('Dorothy Gale');
    expect(chip.textContent).not.toContain(HOLDER_UUID);

    fireEvent.click(chip);
    expect(openContactDrawer).toHaveBeenCalledWith(
      HOLDER_UUID,
      expect.objectContaining({ onChangesSaved: expect.any(Function) })
    );

    // Invoke the drawer's onChangesSaved callback and verify matchAssetCacheKeys([ASSET_ID]) invalidation
    const { onChangesSaved } = openContactDrawer.mock.calls[0][1];
    onChangesSaved();
    expect(mockMutate).toHaveBeenCalledTimes(1);
    const matcher = mockMutate.mock.calls[0][0] as (key: unknown) => boolean;
    expect(matcher(['asset', ASSET_ID, 'checkouts'])).toBe(true);
    expect(matcher(['asset', 'other-asset', 'checkouts'])).toBe(false);
  });

  it('renders contact holder chip as a Link when no ContactDrawerContext is mounted', async () => {
    renderRow({
      openCheckoutOverride: makeCheckout({ holder_kind: 'contact', holder_name: 'Dorothy Gale' }),
    });

    const chip = document.getElementById('asset-holder-chip')!;
    expect(chip.tagName).toBe('A');
    expect(chip).toHaveAttribute('href', `/msp/contacts/${HOLDER_UUID}`);
  });

  it('renders user holder chip without emitting a dead link', () => {
    renderRow({
      openCheckoutOverride: makeCheckout({
        holder_kind: 'user',
        holder_name: 'Alex Tech',
        holder_client_id: null,
      }),
    });

    const chip = document.getElementById('asset-holder-chip')!;
    expect(chip.tagName).toBe('SPAN');
    expect(chip.getAttribute('href')).toBeNull();
    expect(chip.textContent).toContain('Alex Tech');
    expect(chip.textContent).not.toContain(HOLDER_UUID);
  });

  it('renders location holder chip linked to the client locations panel', () => {
    renderRow({
      openCheckoutOverride: makeCheckout({
        holder_kind: 'location',
        holder_name: 'HQ Board Room',
        holder_client_id: CLIENT_ID,
      }),
    });

    const chip = document.getElementById('asset-holder-chip')!;
    expect(chip.tagName).toBe('A');
    expect(chip).toHaveAttribute('href', `/msp/clients/${CLIENT_ID}?panel=locations`);
    expect(chip.textContent).toContain('HQ Board Room');
  });

  it('renders asset holder chip linked to /msp/assets/[id] without UUID text', () => {
    renderRow({
      openCheckoutOverride: makeCheckout({
        holder_kind: 'asset',
        holder_name: 'Workstation-42',
        holder_client_id: CLIENT_ID,
      }),
    });

    const chip = document.getElementById('asset-holder-chip')!;
    expect(chip.tagName).toBe('A');
    expect(chip).toHaveAttribute('href', `/msp/assets/${HOLDER_UUID}`);
    expect(chip.textContent).toContain('Workstation-42');
    expect(chip.textContent).not.toContain(HOLDER_UUID);
  });

  it('renders client holder chip opening client drawer when mounted, and Link fallback without drawer context', () => {
    const openClientDrawer = vi.fn();
    const { unmount } = renderRow(
      {
        openCheckoutOverride: makeCheckout({
          holder_kind: 'client',
          holder_name: 'Acme Lending Corp',
          holder_client_id: HOLDER_UUID,
        }),
      },
      { clientDrawer: { openClientDrawer } }
    );

    const buttonChip = document.getElementById('asset-holder-chip')!;
    expect(buttonChip.tagName).toBe('BUTTON');
    expect(buttonChip).toHaveAttribute('data-holder-kind', 'client');
    expect(buttonChip.textContent).toContain('Acme Lending Corp');
    expect(buttonChip.textContent).not.toContain(HOLDER_UUID);

    fireEvent.click(buttonChip);
    expect(openClientDrawer).toHaveBeenCalledWith(HOLDER_UUID);

    unmount();

    renderRow({
      openCheckoutOverride: makeCheckout({
        holder_kind: 'client',
        holder_name: 'Acme Lending Corp',
        holder_client_id: HOLDER_UUID,
      }),
    });

    const linkChip = document.getElementById('asset-holder-chip')!;
    expect(linkChip.tagName).toBe('A');
    expect(linkChip).toHaveAttribute('data-holder-kind', 'client');
    expect(linkChip).toHaveAttribute('href', `/msp/clients/${HOLDER_UUID}`);
    expect(linkChip.textContent).toContain('Acme Lending Corp');
    expect(linkChip.textContent).not.toContain(HOLDER_UUID);
  });

  it('renders Transfer button alongside Check in and opens CheckOutDialog with transfer={true} and ownership', () => {
    renderRow({
      ownership: 'msp',
      clientName: 'Own MSP Co',
      openCheckoutOverride: makeCheckout({
        holder_kind: 'user',
        holder_name: 'Alex Tech',
        holder_client_id: null,
      }),
    });

    const transferBtn = document.getElementById('asset-transfer-button');
    expect(transferBtn).not.toBeNull();
    expect(document.getElementById('asset-checkin-button')).not.toBeNull();

    fireEvent.click(transferBtn!);
    const dialog = screen.getByTestId('mock-checkout-dialog');
    expect(dialog).toHaveAttribute('data-transfer', 'true');
    expect(dialog).toHaveAttribute('data-ownership', 'msp');
    expect(dialog).toHaveAttribute('data-client-name', 'Own MSP Co');
  });

  it('renders expected check-in date, overdue badge, and Check in button opening CheckInDialog', () => {
    renderRow({
      openCheckoutOverride: makeCheckout({
        expected_checkin_at: '2026-10-15T00:00:00.000Z',
        is_overdue: true,
      }),
    });

    expect(document.getElementById('asset-holder-expected-checkin')).not.toBeNull();
    expect(document.getElementById('asset-holder-overdue-badge')).toHaveTextContent('Overdue');
    expect(document.getElementById('asset-holder-acceptance-badge')).toBeNull();

    const checkInBtn = document.getElementById('asset-checkin-button')!;
    fireEvent.click(checkInBtn);
    const dialog = screen.getByTestId('mock-checkin-dialog');
    expect(dialog).toHaveAttribute('data-checkout-id', 'co-1');
  });

  it('offers an edit affordance on an open checkout that opens the edit dialog with the current date (F028)', () => {
    renderRow({
      openCheckoutOverride: makeCheckout({ expected_checkin_at: '2026-12-20T00:00:00.000Z' }),
    });

    const editBtn = document.getElementById('asset-edit-expected-checkin-button');
    expect(editBtn).not.toBeNull();
    expect(editBtn).toHaveAttribute('aria-label', 'Edit expected check-in date');
    expect(screen.queryByTestId('mock-edit-expected-dialog')).toBeNull();

    fireEvent.click(editBtn!);
    const dialog = screen.getByTestId('mock-edit-expected-dialog');
    expect(dialog).toHaveAttribute('data-checkout-id', 'co-1');
    expect(dialog).toHaveAttribute('data-current', '2026-12-20T00:00:00.000Z');
  });

  it('offers "Set due date" when the open checkout has no expected check-in yet', () => {
    renderRow({ openCheckoutOverride: makeCheckout({ expected_checkin_at: null }) });
    expect(document.getElementById('asset-holder-expected-checkin')).toBeNull();
    expect(document.getElementById('asset-edit-expected-checkin-button')).toHaveTextContent('Set due date');
  });

  it('has no edit affordance when nothing is checked out or the surface is read-only', () => {
    const readOnly = { closedActions: ['create', 'update', 'delete'], closedOperations: [], closedFields: [] };
    const { unmount } = renderRow({ openCheckoutOverride: null });
    expect(document.getElementById('asset-edit-expected-checkin-button')).toBeNull();
    unmount();
    renderRow(
      { openCheckoutOverride: makeCheckout({ expected_checkin_at: '2026-12-20T00:00:00.000Z' }) },
      { access: readOnly }
    );
    expect(document.getElementById('asset-edit-expected-checkin-button')).toBeNull();
    expect(screen.queryByTestId('mock-edit-expected-dialog')).toBeNull();
  });

  it.each([
    ['pending', 'Acceptance pending'],
    ['accepted', 'Accepted'],
    ['declined', 'Declined'],
  ] as const)('renders acceptance badge for state %s', (state, expectedText) => {
    renderRow({
      openCheckoutOverride: makeCheckout({ acceptance_state: state }),
    });

    const badge = document.getElementById('asset-holder-acceptance-badge');
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent(expectedText);
  });

  it('renders shared workspace row without checkout actions (FR-E4)', () => {
    renderRow({
      sharedWorkspace: { group_id: 'g-1', name: 'Front Desk', user_count: 4 },
    });

    expect(document.getElementById('asset-shared-workspace-row')).toHaveTextContent('Front Desk · 4 people');
    expect(document.getElementById('asset-holder-row')).toBeNull();
    expect(document.getElementById('asset-checkout-button')).toBeNull();
    expect(document.getElementById('asset-checkin-button')).toBeNull();
    expect(mockGetAssetCheckouts).not.toHaveBeenCalled();
  });

  it('omits Check out and Check in buttons on read-only surfaces (canUpdate=false)', () => {
    const readOnly = { closedActions: ['create', 'update', 'delete'], closedOperations: [], closedFields: [] };

    const { rerender } = renderRow({ openCheckoutOverride: null }, { access: readOnly });
    expect(document.getElementById('asset-holder-unassigned')).toBeInTheDocument();
    expect(document.getElementById('asset-checkout-button')).toBeNull();

    rerender(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <AssetSurfaceAccessProvider access={readOnly}>
          <AssetHolderRow
            assetId={ASSET_ID}
            clientId={CLIENT_ID}
            openCheckoutOverride={makeCheckout()}
          />
        </AssetSurfaceAccessProvider>
      </SWRConfig>
    );
    expect(document.getElementById('asset-holder-chip')).toBeInTheDocument();
    expect(document.getElementById('asset-transfer-button')).toBeNull();
    expect(document.getElementById('asset-checkin-button')).toBeNull();
  });
});


describe('AssetHolderRow requested checkouts and strict custody (S25 / F093)', () => {
  const VIEWER = 'viewer-user';
  const REQUESTER = 'requester-user';

  const requested = (overrides: Partial<AssetCheckoutRecord> = {}) =>
    makeCheckout({
      checkout_id: 'co-req',
      state: 'requested',
      holder_kind: 'user',
      holder_id: REQUESTER,
      holder_name: 'Tess Tech',
      holder_client_id: null,
      requested_by: REQUESTER,
      requested_by_name: 'Tess Tech',
      ...overrides,
    });

  const viewer = (overrides: Record<string, unknown> = {}) => ({
    user_id: VIEWER,
    can_approve: false,
    strict_custody: false,
    ...overrides,
  });

  beforeEach(() => {
    mockApprove.mockReset();
    mockReject.mockReset();
    mockRequestCheckin.mockReset();
    mockMutate.mockReset();
  });

  afterEach(cleanup);

  it('shows the Requested badge and requester name with no controls for a user without the permission', () => {
    renderRow({ openCheckoutOverride: null, pendingCheckoutOverride: requested(), viewerOverride: viewer() });

    expect(document.getElementById('asset-holder-requested-badge')).toHaveTextContent('Requested');
    expect(document.getElementById('asset-holder-requested-by')).toHaveTextContent('Requested by Tess Tech');
    expect(document.getElementById('asset-holder-approve-button')).toBeNull();
    expect(document.getElementById('asset-holder-reject-button')).toBeNull();
    expect(document.getElementById('asset-holder-request-pending')).toBeNull();
    expect(document.getElementById('asset-holder-chip')?.textContent).toContain('Tess Tech');
    expect(document.getElementById('asset-holder-unassigned')).toBeNull();
    expect(document.getElementById('asset-checkout-button')).toBeNull();
  });

  it('shows Approve and Reject to an approver who did not make the request, and Approve calls the action', async () => {
    mockApprove.mockResolvedValue({ checkout: {} });
    renderRow({
      openCheckoutOverride: null,
      pendingCheckoutOverride: requested(),
      viewerOverride: viewer({ can_approve: true }),
    });

    expect(document.getElementById('asset-holder-reject-button')).not.toBeNull();
    fireEvent.click(document.getElementById('asset-holder-approve-button')!);

    await waitFor(() => expect(mockApprove).toHaveBeenCalledWith('co-req'));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    const matcher = mockMutate.mock.calls[0][0] as (key: unknown) => boolean;
    expect(matcher(['asset', ASSET_ID, 'checkouts'])).toBe(true);
  });

  it('shows the pending state, not approve controls, to the requester even with the permission', () => {
    renderRow({
      openCheckoutOverride: null,
      pendingCheckoutOverride: requested({ requested_by: VIEWER, holder_id: VIEWER }),
      viewerOverride: viewer({ can_approve: true }),
    });

    expect(document.getElementById('asset-holder-request-pending')).toHaveTextContent(
      'Requested, awaiting approval'
    );
    expect(document.getElementById('asset-holder-approve-button')).toBeNull();
    expect(document.getElementById('asset-holder-reject-button')).toBeNull();
  });

  it('hides approve controls when the viewer is the user holder even if someone else requested', () => {
    renderRow({
      openCheckoutOverride: null,
      pendingCheckoutOverride: requested({ holder_id: VIEWER, requested_by: REQUESTER }),
      viewerOverride: viewer({ can_approve: true }),
    });
    expect(document.getElementById('asset-holder-approve-button')).toBeNull();
  });

  it('requires a note to reject and then calls rejectAssetCheckout with it', async () => {
    mockReject.mockResolvedValue({ checkout: {} });
    renderRow({
      openCheckoutOverride: null,
      pendingCheckoutOverride: requested(),
      viewerOverride: viewer({ can_approve: true }),
    });

    fireEvent.click(document.getElementById('asset-holder-reject-button')!);
    fireEvent.click(document.getElementById('asset-holder-reject-confirm')!);
    expect(await screen.findByText('Enter a reason for rejecting this request.')).toBeInTheDocument();
    expect(mockReject).not.toHaveBeenCalled();

    fireEvent.change(document.getElementById('asset-holder-reject-note')!, {
      target: { value: '  Not needed this week ' },
    });
    fireEvent.click(document.getElementById('asset-holder-reject-confirm')!);
    await waitFor(() => expect(mockReject).toHaveBeenCalledWith('co-req', { note: 'Not needed this week' }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
  });

  it('shows a server error from approve through the toast path without refreshing', async () => {
    mockApprove.mockResolvedValue({ permissionError: 'Permission denied: Cannot approve asset checkouts' });
    renderRow({
      openCheckoutOverride: null,
      pendingCheckoutOverride: requested(),
      viewerOverride: viewer({ can_approve: true }),
    });
    fireEvent.click(document.getElementById('asset-holder-approve-button')!);
    await waitFor(() => expect(mockApprove).toHaveBeenCalled());
    expect(mockMutate).not.toHaveBeenCalled();
  });

  describe('strict custody', () => {
    const open = (overrides: Partial<AssetCheckoutRecord> = {}) =>
      makeCheckout({
        checkout_id: 'co-open',
        holder_kind: 'user',
        holder_id: VIEWER,
        holder_name: 'Vic Viewer',
        holder_client_id: null,
        checkin_requested_by: null,
        ...overrides,
      });

    it('lets the holder request a check-in, and hides Check in and Transfer', async () => {
      mockRequestCheckin.mockResolvedValue({ checkout: {}, alreadyRequested: false });
      renderRow({ openCheckoutOverride: open(), viewerOverride: viewer({ strict_custody: true }) });

      expect(document.getElementById('asset-checkin-button')).toBeNull();
      expect(document.getElementById('asset-transfer-button')).toBeNull();
      fireEvent.click(document.getElementById('asset-holder-request-checkin-button')!);
      await waitFor(() => expect(mockRequestCheckin).toHaveBeenCalledWith('co-open'));
      await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    });

    it('shows the holder a waiting state once the check-in is requested', () => {
      renderRow({
        openCheckoutOverride: open({ checkin_requested_by: VIEWER, checkin_requested_by_name: 'Vic Viewer' }),
        viewerOverride: viewer({ strict_custody: true }),
      });
      expect(document.getElementById('asset-holder-request-checkin-button')).toBeNull();
      expect(document.getElementById('asset-holder-checkin-pending')).toHaveTextContent(
        'Check-in requested, awaiting an approver'
      );
    });

    it('shows an approver who is not the holder "Check-in requested by X" with a Check in button that opens the dialog', () => {
      renderRow({
        openCheckoutOverride: open({
          holder_id: 'someone-else',
          holder_name: 'Hal Holder',
          checkin_requested_by: 'someone-else',
          checkin_requested_by_name: 'Hal Holder',
        }),
        viewerOverride: viewer({ strict_custody: true, can_approve: true }),
      });

      expect(document.getElementById('asset-holder-checkin-requested')).toHaveTextContent(
        'Check-in requested by Hal Holder'
      );
      expect(document.getElementById('asset-checkin-button')).toBeNull();
      fireEvent.click(document.getElementById('asset-holder-checkin-requested-checkin-button')!);
      expect(screen.getByTestId('mock-checkin-dialog')).toHaveAttribute('data-checkout-id', 'co-open');
    });

    it('shows a non-approver the request text only, with no way to close it', () => {
      renderRow({
        openCheckoutOverride: open({
          holder_id: 'someone-else',
          checkin_requested_by: 'someone-else',
          checkin_requested_by_name: 'Hal Holder',
        }),
        viewerOverride: viewer({ strict_custody: true }),
      });
      expect(document.getElementById('asset-holder-checkin-requested')).toHaveTextContent(
        'Check-in requested by Hal Holder'
      );
      expect(document.getElementById('asset-checkin-button')).toBeNull();
      expect(document.getElementById('asset-holder-checkin-requested-checkin-button')).toBeNull();
    });

    it('changes nothing when strict custody is off', () => {
      renderRow({
        openCheckoutOverride: open({ checkin_requested_by: 'x', checkin_requested_by_name: 'X' }),
        viewerOverride: viewer({ strict_custody: false, can_approve: true }),
      });
      expect(document.getElementById('asset-checkin-button')).not.toBeNull();
      expect(document.getElementById('asset-transfer-button')).not.toBeNull();
      expect(document.getElementById('asset-holder-request-checkin-button')).toBeNull();
      expect(document.getElementById('asset-holder-checkin-requested')).toBeNull();
      expect(document.getElementById('asset-holder-checkin-pending')).toBeNull();
    });

    it('shows no requested or strict controls when the result carries no viewer', () => {
      renderRow({ openCheckoutOverride: open(), pendingCheckoutOverride: null });
      expect(document.getElementById('asset-holder-request-checkin-button')).toBeNull();
      expect(document.getElementById('asset-checkin-button')).not.toBeNull();
    });
  });
});

describe('AssetHolderRow acceptance actions (S31 / F035)', () => {
  const VIEWER_APPROVER = { user_id: 'u-9', can_approve: true, strict_custody: false };
  const pending = () => makeCheckout({ acceptance_state: 'pending', acceptance_request_id: 'req-1' });

  beforeEach(() => {
    featureFlag.enabled = true;
    mockMutate.mockReset();
    mockResend.mockReset();
    mockMarkAccepted.mockReset();
  });

  afterEach(cleanup);

  const rowWith = (checkout: AssetCheckoutRecord, viewer: any = VIEWER_APPROVER) =>
    renderRow({ openCheckoutOverride: checkout, pendingCheckoutOverride: null, viewerOverride: viewer });

  it('shows the badge plus Resend and Mark accepted when acceptance is pending or declined', () => {
    rowWith(pending());
    expect(document.getElementById('asset-holder-acceptance-badge')?.textContent).toBe('Acceptance pending');
    expect(document.getElementById('asset-holder-acceptance-resend-button')).not.toBeNull();
    expect(document.getElementById('asset-holder-acceptance-mark-button')).not.toBeNull();
    cleanup();

    rowWith(makeCheckout({ acceptance_state: 'declined', acceptance_request_id: 'req-1' }));
    expect(document.getElementById('asset-holder-acceptance-badge')?.textContent).toBe('Declined');
    expect(document.getElementById('asset-holder-acceptance-mark-button')).not.toBeNull();
  });

  it('offers no actions once accepted or when acceptance is not required, and none to non-approvers', () => {
    rowWith(makeCheckout({ acceptance_state: 'accepted', acceptance_request_id: 'req-1' }));
    expect(document.getElementById('asset-holder-acceptance-badge')?.textContent).toBe('Accepted');
    expect(document.getElementById('asset-holder-acceptance-resend-button')).toBeNull();
    cleanup();

    rowWith(makeCheckout());
    expect(document.getElementById('asset-holder-acceptance-badge')).toBeNull();
    expect(document.getElementById('asset-holder-acceptance-resend-button')).toBeNull();
    cleanup();

    rowWith(pending(), { ...VIEWER_APPROVER, can_approve: false });
    expect(document.getElementById('asset-holder-acceptance-resend-button')).toBeNull();
    expect(document.getElementById('asset-holder-acceptance-mark-button')).toBeNull();
  });

  it('is unchanged with the flag off: badge stays, new actions are absent', () => {
    featureFlag.enabled = false;
    rowWith(pending());
    expect(document.getElementById('asset-holder-acceptance-badge')?.textContent).toBe('Acceptance pending');
    expect(document.getElementById('asset-holder-acceptance-resend-button')).toBeNull();
    expect(document.getElementById('asset-holder-acceptance-mark-button')).toBeNull();
  });

  it('resends through the action, refreshes the asset cache and says the link was emailed', async () => {
    mockResend.mockResolvedValue({ requestId: 'req-1', linkExpiresAt: '2027-01-01T00:00:00.000Z', emailed: true });
    rowWith(pending());
    fireEvent.click(document.getElementById('asset-holder-acceptance-resend-button')!);
    await waitFor(() => expect(mockResend).toHaveBeenCalledWith('co-1'));
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith('New acceptance link emailed to the holder');
  });

  it('does not claim an email went out when the link was only issued', async () => {
    mockResend.mockResolvedValue({ requestId: 'req-1', linkExpiresAt: '2027-01-01T00:00:00.000Z', emailed: false });
    rowWith(pending());
    fireEvent.click(document.getElementById('asset-holder-acceptance-resend-button')!);
    await waitFor(() => expect(mockMutate).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith('New acceptance link issued, but not emailed');
  });

  it('requires a note to mark accepted, then submits it', async () => {
    mockMarkAccepted.mockResolvedValue({ created: true });
    rowWith(pending());
    fireEvent.click(document.getElementById('asset-holder-acceptance-mark-button')!);

    const submit = document.getElementById('asset-mark-accepted-dialog-submit') as HTMLButtonElement;
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(screen.getByText('common:form.missing.enterReason')).toBeInTheDocument();
    expect(mockMarkAccepted).not.toHaveBeenCalled();
    expect(document.getElementById('asset-mark-accepted-dialog-description')?.textContent).toContain('Jane Doe');
    expect(document.getElementById('asset-mark-accepted-dialog-description')?.textContent).not.toContain(HOLDER_UUID);

    fireEvent.change(document.getElementById('asset-mark-accepted-dialog-note')!, {
      target: { value: 'Signed at the desk' },
    });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(mockMarkAccepted).toHaveBeenCalledWith('co-1', 'Signed at the desk'));
  });
});
