/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetCheckoutRecord } from '@alga-psa/types';
import { ClientDrawerContext, ContactDrawerContext } from '@alga-psa/ui';

const mockGetAssetCheckouts = vi.fn();
const mockMutate = vi.fn();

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
    mockGetAssetCheckouts.mockReset();
    mockMutate.mockReset();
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
