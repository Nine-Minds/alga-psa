/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetCheckoutRecord } from '@alga-psa/types';

const mockGetAssetCheckouts = vi.fn();

const mockApprove = vi.fn();
const mockReject = vi.fn();

vi.mock('../../actions/assetCheckoutActions', () => ({
  getAssetCheckouts: (...args: unknown[]) => mockGetAssetCheckouts(...args),
  approveAssetCheckout: (...args: unknown[]) => mockApprove(...args),
  rejectAssetCheckout: (...args: unknown[]) => mockReject(...args),
  requestAssetCheckin: vi.fn(),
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

const stableT = (key: string, options?: Record<string, unknown>) => {
  let text = String(options?.defaultValue ?? key);
  for (const [name, value] of Object.entries(options ?? {})) {
    if (name === 'defaultValue') continue;
    text = text.replace(`{{${name}}}`, String(value));
  }
  return text;
};
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('@alga-psa/ui', () => ({
  useContactDrawer: () => null,
  useClientDrawer: () => null,
}));

import { AssetCheckoutsPanel } from './AssetCheckoutsPanel';

const ASSET_ID = 'asset-panel-1';
const HOLDER_UUID_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const HOLDER_UUID_2 = 'bbbbbbbb-2222-4222-8222-222222222222';

function makeRecord(overrides: Partial<AssetCheckoutRecord> = {}): AssetCheckoutRecord {
  return {
    checkout_id: 'co-1',
    item_kind: 'asset',
    item_id: ASSET_ID,
    quantity: 1,
    holder_kind: 'user',
    holder_id: HOLDER_UUID_1,
    holder_name: 'Sam Engineer',
    holder_client_id: null,
    client_id: 'client-1',
    checked_out_at: '2026-11-10T10:00:00.000Z',
    checked_out_by: 'actor-1',
    checked_out_by_name: 'Alice Admin',
    expected_checkin_at: '2026-11-05T00:00:00.000Z',
    checked_in_at: null,
    checked_in_by: null,
    checked_in_by_name: null,
    checkout_note: 'Issued for on-site audit',
    checkin_note: null,
    source: 'manual',
    state: 'open',
    acceptance_state: 'pending',
    acceptance_request_id: null,
    is_overdue: true,
    ...overrides,
  };
}

describe('AssetCheckoutsPanel (F021)', () => {
  beforeEach(() => {
    mockGetAssetCheckouts.mockReset();
  });

  afterEach(cleanup);

  it('renders empty state when the asset has no checkouts', async () => {
    mockGetAssetCheckouts.mockResolvedValue({ open_checkout: null, checkouts: [] });

    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <AssetCheckoutsPanel assetId={ASSET_ID} />
      </SWRConfig>
    );

    expect(await screen.findByText('No checkouts recorded for this asset yet.')).toBeInTheDocument();
    expect(document.getElementById('asset-bento-checkouts-empty')).not.toBeNull();
  });

  it('renders error state when getAssetCheckouts resolves to an AssetActionError', async () => {
    mockGetAssetCheckouts.mockResolvedValue({ permissionError: 'Permission denied: Cannot read assets' });

    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <AssetCheckoutsPanel assetId={ASSET_ID} />
      </SWRConfig>
    );

    expect(await screen.findByText('Unable to load checkout history.')).toBeInTheDocument();
    expect(document.getElementById('asset-bento-checkouts-error')).not.toBeNull();
    expect(document.getElementById('asset-bento-checkouts-empty')).toBeNull();
  });

  it('renders open and closed stays with badges, notes, actors, source, and no raw UUIDs', () => {
    const openStay = makeRecord({
      checkout_id: 'co-open',
      holder_kind: 'user',
      holder_id: HOLDER_UUID_1,
      holder_name: 'Sam Engineer',
      is_overdue: true,
      acceptance_state: 'pending',
    });
    const closedStay = makeRecord({
      checkout_id: 'co-closed',
      holder_kind: 'contact',
      holder_id: HOLDER_UUID_2,
      holder_name: 'Taylor Client',
      holder_client_id: 'client-1',
      checked_out_at: '2026-10-01T10:00:00.000Z',
      checked_in_at: '2026-10-15T14:00:00.000Z',
      checked_in_by: 'actor-2',
      checked_in_by_name: 'Bob Manager',
      checkout_note: 'Onboarding laptop',
      checkin_note: 'Returned clean',
      source: 'rmm',
      state: 'closed',
      acceptance_state: 'accepted',
      is_overdue: false,
    });

    render(<AssetCheckoutsPanel assetId={ASSET_ID} checkoutsOverride={[openStay, closedStay]} />);

    const panel = document.getElementById('asset-bento-checkouts')!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain('Sam Engineer');
    expect(panel.textContent).toContain('Taylor Client');
    expect(panel.textContent).toContain('by Alice Admin');
    expect(panel.textContent).toContain('by Bob Manager');
    expect(panel.textContent).toContain('Overdue');
    expect(panel.textContent).toContain('Open');
    expect(panel.textContent).toContain('Acceptance pending');
    expect(panel.textContent).toContain('Accepted');
    expect(panel.textContent).toContain('Manual');
    expect(panel.textContent).toContain('RMM');
    expect(panel.textContent).toContain('Issued for on-site audit');
    expect(panel.textContent).toContain('Returned clean');
    expect(panel.textContent).not.toContain(HOLDER_UUID_1);
    expect(panel.textContent).not.toContain(HOLDER_UUID_2);
  });

  it('collapses long ledgers to 5 rows with a Show all toggle', () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      makeRecord({
        checkout_id: `co-${i + 1}`,
        holder_name: `Holder ${i + 1}`,
        state: 'closed',
        checked_in_at: '2026-10-02T00:00:00.000Z',
        is_overdue: false,
        acceptance_state: 'not_required',
      })
    );

    render(<AssetCheckoutsPanel assetId={ASSET_ID} checkoutsOverride={rows} />);

    expect(screen.getByText('Holder 1')).toBeInTheDocument();
    expect(screen.queryByText('Holder 7')).not.toBeInTheDocument();

    const toggle = document.getElementById('asset-bento-checkouts-toggle-all')!;
    expect(toggle).toHaveTextContent('Show all (7)');

    fireEvent.click(toggle);
    expect(screen.getByText('Holder 7')).toBeInTheDocument();
    expect(toggle).toHaveTextContent('Show less');
  });

  it('renders a client holder row and multi-stay MSP user -> cross-client contact transfer history', () => {
    const openClientStay = makeRecord({
      checkout_id: 'co-client',
      holder_kind: 'client',
      holder_id: HOLDER_UUID_2,
      holder_name: 'Acme Lending Corp',
      holder_client_id: HOLDER_UUID_2,
      checked_out_at: '2026-11-12T10:00:00.000Z',
      checked_in_at: null,
      state: 'open',
      is_overdue: false,
      acceptance_state: 'not_required',
      checkout_note: 'Company loaner',
    });
    const closedContactStay = makeRecord({
      checkout_id: 'co-contact',
      holder_kind: 'contact',
      holder_id: 'cccccccc-3333-4333-8333-333333333333',
      holder_name: 'Bob Borrower',
      holder_client_id: HOLDER_UUID_2,
      checked_out_at: '2026-11-11T10:00:00.000Z',
      checked_in_at: '2026-11-12T10:00:00.000Z',
      state: 'closed',
      is_overdue: false,
      acceptance_state: 'not_required',
      checkout_note: 'Loaner transferred to customer contact',
    });
    const closedUserStay = makeRecord({
      checkout_id: 'co-user',
      holder_kind: 'user',
      holder_id: HOLDER_UUID_1,
      holder_name: 'Sam Engineer',
      holder_client_id: null,
      checked_out_at: '2026-11-10T10:00:00.000Z',
      checked_in_at: '2026-11-11T10:00:00.000Z',
      state: 'closed',
      is_overdue: false,
      acceptance_state: 'not_required',
      checkout_note: 'Issued to MSP tech',
    });

    render(
      <AssetCheckoutsPanel
        assetId={ASSET_ID}
        checkoutsOverride={[openClientStay, closedContactStay, closedUserStay]}
      />
    );

    const clientChip = document.getElementById('asset-checkout-row-holder-co-client')!;
    expect(clientChip).toHaveAttribute('data-holder-kind', 'client');
    expect(clientChip).toHaveAttribute('href', `/msp/clients/${HOLDER_UUID_2}`);
    expect(clientChip.textContent).toContain('Acme Lending Corp');
    expect(clientChip.textContent).not.toContain(HOLDER_UUID_2);

    const panel = document.getElementById('asset-bento-checkouts')!;
    expect(panel.textContent).toContain('Bob Borrower');
    expect(panel.textContent).toContain('Sam Engineer');
    expect(panel.textContent).toContain('Company loaner');
    expect(panel.textContent).toContain('Loaner transferred to customer contact');
    expect(panel.textContent).toContain('Issued to MSP tech');
  });
});


describe('AssetCheckoutsPanel requested checkouts (S25 / F093)', () => {
  const requestedRow = () =>
    makeRecord({
      checkout_id: 'co-req',
      state: 'requested',
      holder_kind: 'user',
      holder_id: 'req-user',
      holder_name: 'Tess Tech',
      requested_by: 'req-user',
      requested_by_name: 'Tess Tech',
      expected_checkin_at: null,
      is_overdue: false,
      acceptance_state: 'not_required',
    });
  const viewer = (overrides: Record<string, unknown> = {}) => ({
    user_id: 'viewer-user',
    can_approve: false,
    strict_custody: false,
    ...overrides,
  });
  const renderPanel = (v: any) =>
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <AssetCheckoutsPanel assetId={ASSET_ID} checkoutsOverride={[requestedRow()]} viewerOverride={v} />
      </SWRConfig>
    );

  beforeEach(() => {
    mockApprove.mockReset();
    mockReject.mockReset();
  });

  afterEach(cleanup);

  it('shows the Requested badge and requester without controls for a user without the permission', () => {
    renderPanel(viewer());
    expect(document.getElementById('asset-checkout-row-requested-badge-co-req')).toHaveTextContent('Requested');
    expect(screen.getByText('Requested by Tess Tech')).toBeInTheDocument();
    expect(document.getElementById('asset-checkout-row-co-req-approve-button')).toBeNull();
    expect(screen.queryByText('Open')).toBeNull();
  });

  it('shows Approve and Reject to an approver who did not make the request', async () => {
    mockApprove.mockResolvedValue({ checkout: {} });
    renderPanel(viewer({ can_approve: true }));
    expect(document.getElementById('asset-checkout-row-co-req-reject-button')).not.toBeNull();
    fireEvent.click(document.getElementById('asset-checkout-row-co-req-approve-button')!);
    await vi.waitFor(() => expect(mockApprove).toHaveBeenCalledWith('co-req'));
  });

  it('shows the pending state to the requester', () => {
    renderPanel(viewer({ user_id: 'req-user', can_approve: true }));
    expect(document.getElementById('asset-checkout-row-co-req-request-pending')).toHaveTextContent(
      'Requested, awaiting approval'
    );
    expect(document.getElementById('asset-checkout-row-co-req-approve-button')).toBeNull();
  });
});

describe('AssetCheckoutsPanel rejected requests (S25 / F093)', () => {
  afterEach(cleanup);

  it('labels a rejected request as Rejected with the approver and reason, not as a check-in', () => {
    const rejected = makeRecord({
      checkout_id: 'co-rej',
      state: 'rejected',
      holder_kind: 'user',
      holder_id: 'req-user',
      holder_name: 'Tess Tech',
      requested_by: 'req-user',
      requested_by_name: 'Tess Tech',
      checked_in_at: '2026-12-13T12:00:00.000Z',
      checked_in_by_name: 'Mara Manager',
      rejection_note: 'No spare laptops this week',
      expected_checkin_at: null,
      is_overdue: false,
      acceptance_state: 'not_required',
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
        <AssetCheckoutsPanel assetId={ASSET_ID} checkoutsOverride={[rejected]} viewerOverride={null} />
      </SWRConfig>
    );
    expect(document.getElementById('asset-checkout-row-rejected-badge-co-rej')).toHaveTextContent('Rejected');
    expect(screen.getByText('by Mara Manager')).toBeInTheDocument();
    expect(document.getElementById('asset-checkout-row-rejection-note-co-rej')).toHaveTextContent(
      'Reason: No spare laptops this week'
    );
  });
});
