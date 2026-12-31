/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { Form } from '@alga-psa/ui/components/Form';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientStockPoolsResult } from '../actions/clientStockPoolActions';

const mocks = vi.hoisted(() => ({
  getClientStockPools: vi.fn(),
  checkOutClientStockProduct: vi.fn(),
  getClientStockPoolPendingRequests: vi.fn(),
  approveClientStockProductCheckout: vi.fn(),
  rejectClientStockProductCheckout: vi.fn(),
  flagEnabled: false,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  lastDialogProps: null as any,
}));

vi.mock('../actions/clientStockPoolActions', () => ({
  getClientStockPools: (...args: unknown[]) => mocks.getClientStockPools(...args),
  checkOutClientStockProduct: (...args: unknown[]) => mocks.checkOutClientStockProduct(...args),
  getClientStockPoolPendingRequests: (...args: unknown[]) => mocks.getClientStockPoolPendingRequests(...args),
  approveClientStockProductCheckout: (...args: unknown[]) => mocks.approveClientStockProductCheckout(...args),
  rejectClientStockProductCheckout: (...args: unknown[]) => mocks.rejectClientStockProductCheckout(...args),
}));

vi.mock('@alga-psa/ui/hooks/useFeatureFlag', () => ({
  useFeatureFlag: () => ({ enabled: mocks.flagEnabled, loading: false }),
}));

vi.mock('react-hot-toast', () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}));

const stableT = (
  _key: string,
  defaultOrOpts?: string | Record<string, unknown>,
  opts?: Record<string, unknown>,
) => {
  const template =
    typeof defaultOrOpts === 'string'
      ? defaultOrOpts
      : String(defaultOrOpts?.defaultValue ?? _key);
  const params = typeof defaultOrOpts === 'object' ? defaultOrOpts : opts ?? {};
  return template.replace(/{{(\w+)}}/g, (_m, k) => String((params as any)[k] ?? ''));
};

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useOptionalI18n: () => undefined,
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ id, data, columns }: any) => (
    <table id={id}>
      <tbody>
        {data.map((row: any, idx: number) => (
          <tr key={`${row.location_id}-${row.service_id}-${idx}`}>
            {columns.map((col: any, cIdx: number) => (
              <td key={cIdx}>
                {col.render ? col.render(row[col.dataIndex], row) : row[col.dataIndex]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));

vi.mock('@alga-psa/ui/components/Badge', () => ({
  Badge: ({ children }: any) => <span>{children}</span>,
}));

vi.mock('@alga-psa/ui/components/EmptyState', () => ({
  EmptyState: ({ title, description }: any) => (
    <div data-testid="empty-state">
      <div>{title}</div>
      <div>{description}</div>
    </div>
  ),
}));

vi.mock('@alga-psa/ui/components/Input', () => ({
  Input: ({ label, ...props }: any) => (
    <div>
      {label ? <label htmlFor={props.id}>{label}</label> : null}
      <input {...props} />
    </div>
  ),
}));

vi.mock('@alga-psa/assets/components/checkouts/CheckOutDialog', () => ({
  CheckOutDialog: (props: any) => {
    mocks.lastDialogProps = props;
    const [err, setErr] = React.useState<string | null>(null);
    if (!props.isOpen) return null;
    const holder =
      props.defaultHolderKind === 'asset'
        ? { kind: 'asset', id: 'asset-srv-1' }
        : { kind: 'contact', id: 'contact-jane' };
    return (
      <div id={props.id} role="dialog" aria-label={props.title}>
        <div data-testid="dialog-summary">{props.itemSummary}</div>
        <div data-testid="dialog-holders">{props.allowedHolderKinds.join(',')}</div>
        <div data-testid="dialog-show-due">{String(props.showExpectedCheckin)}</div>
        {err ? <div role="alert">{err}</div> : null}
        <Form id="stock-test-form" onSubmit={async () => {
          try {
            setErr(null);
            await props.onConfirm({
              holder,
              expectedCheckinAt: props.showExpectedCheckin ? '2026-12-31' : null,
              note: 'Issued via pool',
            });
            props.onClose();
          } catch (e: any) {
            setErr(e?.message || 'error');
          }
        }}>
          {props.extraFields}
          <button id={`${props.id}-submit`} type="submit">{props.submitLabel}</button>
        </Form>
      </div>
    );
  },
}));

import { ClientStockPoolsSection } from './ClientStockPoolsSection';

const FULL_POOLS: ClientStockPoolsResult = {
  clientId: 'client-1',
  clientName: 'Acme Corp',
  canManageStock: true,
  locationCount: 1,
  items: [
    {
      service_id: 'svc-kb',
      service_name: 'USB-C Keyboard',
      sku: 'KB-001',
      asset_role: 'accessory',
      location_id: 'loc-1',
      location_name: 'Acme Closet',
      quantity_on_hand: 5,
      reserved_quantity: 0,
      held_quantity: 0,
      available: 5,
      checked_out: 1,
    },
    {
      service_id: 'svc-toner',
      service_name: 'Black Toner',
      sku: 'TON-99',
      asset_role: 'consumable',
      location_id: 'loc-1',
      location_name: 'Acme Closet',
      quantity_on_hand: 4,
      reserved_quantity: 0,
      held_quantity: 0,
      available: 4,
      checked_out: 0,
    },
    {
      service_id: 'svc-ram',
      service_name: '16GB DDR5 Module',
      sku: 'RAM-16',
      asset_role: 'component',
      location_id: 'loc-1',
      location_name: 'Acme Closet',
      quantity_on_hand: 2,
      reserved_quantity: 0,
      held_quantity: 0,
      available: 2,
      checked_out: 3,
    },
  ],
};

describe('ClientStockPoolsSection (F059)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lastDialogProps = null;
    mocks.flagEnabled = false;
    mocks.getClientStockPoolPendingRequests.mockResolvedValue([]);
  });

  afterEach(cleanup);

  it('omits the section cleanly when inventory:read permission is denied', async () => {
    mocks.getClientStockPools.mockResolvedValue({ permissionError: 'Permission denied' });
    const { container } = render(<ClientStockPoolsSection clientId="client-1" />);
    await waitFor(() => expect(mocks.getClientStockPools).toHaveBeenCalledWith('client-1'));
    expect(container.firstChild).toBeNull();
  });

  it('omits the section when client has no locations, and shows empty state when locations exist without stock', async () => {
    mocks.getClientStockPools.mockResolvedValue({
      clientId: 'client-1',
      clientName: 'Acme Corp',
      canManageStock: true,
      locationCount: 0,
      items: [],
    });
    const { container } = render(<ClientStockPoolsSection clientId="client-1" />);
    await waitFor(() => expect(mocks.getClientStockPools).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();

    cleanup();
    mocks.getClientStockPools.mockResolvedValue({
      clientId: 'client-1',
      clientName: 'Acme Corp',
      canManageStock: true,
      locationCount: 1,
      items: [],
    });
    render(<ClientStockPoolsSection clientId="client-1" />);
    expect(await screen.findByTestId('empty-state')).toHaveTextContent('No spare stock yet');
  });

  it('groups items by role, configures Check out / Issue / Install dialogs properly, validates quantity, and reloads live', async () => {
    const updatedPools: ClientStockPoolsResult = {
      ...FULL_POOLS,
      items: FULL_POOLS.items.map((it) =>
        it.service_id === 'svc-kb'
          ? { ...it, quantity_on_hand: 3, available: 3, checked_out: 3 }
          : it,
      ),
    };
    mocks.getClientStockPools
      .mockResolvedValueOnce(FULL_POOLS)
      .mockResolvedValueOnce(updatedPools);
    mocks.checkOutClientStockProduct.mockResolvedValue({ checkout: { checkout_id: 'co-1' }, previousCheckout: null });

    render(<ClientStockPoolsSection clientId="client-1" />);

    const accGroup = await screen.findByText('Accessories');
    expect(accGroup).toBeInTheDocument();
    expect(screen.getByText('Consumables')).toBeInTheDocument();
    expect(screen.getByText('Components')).toBeInTheDocument();

    // Verify no raw UUIDs appear
    const section = document.getElementById('client-stock-pools-section')!;
    expect(section).not.toHaveTextContent('svc-kb');
    expect(section).not.toHaveTextContent('loc-1');

    // 1) Accessory Check out: validates quantity bounds, calls action, reloads counts live
    fireEvent.click(document.getElementById('client-stock-pool-action-loc-1-svc-kb')!);
    expect(screen.getByTestId('dialog-holders')).toHaveTextContent('contact,user,location,client');
    expect(screen.getByTestId('dialog-show-due')).toHaveTextContent('true');
    expect(screen.getByTestId('dialog-summary')).toHaveTextContent('USB-C Keyboard — Acme Closet (5 available)');

    const qtyInput = document.getElementById('client-stock-pool-quantity') as HTMLInputElement;
    fireEvent.change(qtyInput, { target: { value: '9' } });
    const submit = document.getElementById('client-stock-pool-checkout-dialog-submit')!;
    expect(submit).toBeEnabled();
    expect(screen.queryByText(/Enter a whole number/)).not.toBeInTheDocument();
    fireEvent.click(submit);
    expect(screen.getByText(/Enter a whole number between 1 and 5/)).toBeInTheDocument();
    expect(mocks.checkOutClientStockProduct).not.toHaveBeenCalled();

    fireEvent.change(qtyInput, { target: { value: '2' } });
    expect(screen.queryByText(/Enter a whole number/)).not.toBeInTheDocument();
    fireEvent.click(document.getElementById('client-stock-pool-checkout-dialog-submit')!);

    await waitFor(() => {
      expect(mocks.checkOutClientStockProduct).toHaveBeenCalledWith({
        clientId: 'client-1',
        serviceId: 'svc-kb',
        stockLocationId: 'loc-1',
        quantity: 2,
        holder: { kind: 'contact', id: 'contact-jane' },
        expectedCheckinAt: '2026-12-31',
        note: 'Issued via pool',
      });
    });

    await waitFor(() => expect(mocks.getClientStockPools).toHaveBeenCalledTimes(2));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Accessory checked out.');

    // 2) Consumable Issue: hides expected check-in date
    fireEvent.click(document.getElementById('client-stock-pool-action-loc-1-svc-toner')!);
    expect(screen.getByTestId('dialog-holders')).toHaveTextContent('contact,user,location,client');
    expect(screen.getByTestId('dialog-show-due')).toHaveTextContent('false');
    expect(document.getElementById('client-stock-pool-checkout-dialog-submit')).toHaveTextContent('Issue');

    // 3) Component Install: restricts holder kinds to ['asset']
    fireEvent.click(document.getElementById('client-stock-pool-action-loc-1-svc-ram')!);
    expect(screen.getByTestId('dialog-holders')).toHaveTextContent('asset');
    expect(screen.getByTestId('dialog-show-due')).toHaveTextContent('true');
    expect(document.getElementById('client-stock-pool-checkout-dialog-submit')).toHaveTextContent('Install');
  });

  it('hides action buttons when canManageStock is false and surfaces ActionMessageError in the dialog', async () => {
    mocks.getClientStockPools.mockResolvedValue({ ...FULL_POOLS, canManageStock: false });
    render(<ClientStockPoolsSection clientId="client-1" />);
    await screen.findByText('Accessories');
    expect(document.getElementById('client-stock-pool-action-loc-1-svc-kb')).toBeNull();

    cleanup();
    mocks.getClientStockPools.mockResolvedValue(FULL_POOLS);
    mocks.checkOutClientStockProduct.mockResolvedValue({ actionError: 'Not enough available stock at this location.' });
    render(<ClientStockPoolsSection clientId="client-1" />);
    await screen.findByText('Accessories');

    fireEvent.click(document.getElementById('client-stock-pool-action-loc-1-svc-kb')!);
    fireEvent.click(document.getElementById('client-stock-pool-checkout-dialog-submit')!);
    expect(await screen.findByRole('alert')).toHaveTextContent('Not enough available stock at this location.');
  });
});

describe('ClientStockPoolsSection pending product requests (asset-checkout)', () => {
  const PENDING = [
    {
      checkout_id: 'co-1',
      service_id: 'svc-kb',
      location_id: 'loc-1',
      quantity: 1,
      requester_name: 'Dorothy Gale',
      requested_at: '2026-12-10T12:00:00.000Z',
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getClientStockPools.mockResolvedValue(FULL_POOLS);
    mocks.getClientStockPoolPendingRequests.mockResolvedValue(PENDING);
    mocks.approveClientStockProductCheckout.mockResolvedValue({ checkout: {} });
    mocks.rejectClientStockProductCheckout.mockResolvedValue({ checkout: {} });
  });
  afterEach(cleanup);

  it('flag off: renders no pending UI and never loads requests', async () => {
    mocks.flagEnabled = false;
    render(<ClientStockPoolsSection clientId="client-1" />);
    await screen.findByText('USB-C Keyboard');
    expect(mocks.getClientStockPoolPendingRequests).not.toHaveBeenCalled();
    expect(screen.queryByText('Pending requests')).toBeNull();
    expect(screen.queryByText('1 pending')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('flag on: shows the pending count and the request with Dorothy by name', async () => {
    mocks.flagEnabled = true;
    render(<ClientStockPoolsSection clientId="client-1" />);
    expect(await screen.findByText('1 pending')).toBeInTheDocument();
    expect(screen.getByText('Pending requests')).toBeInTheDocument();
    expect(screen.getByText(/Requested by Dorothy Gale/)).toBeInTheDocument();
    expect(screen.queryByText(/co-1/)).toBeNull();
  });

  it('flag on: Approve and Reject call the actions and reload', async () => {
    mocks.flagEnabled = true;
    render(<ClientStockPoolsSection clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mocks.approveClientStockProductCheckout).toHaveBeenCalledWith('co-1'));
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Request approved.'));
    expect(mocks.getClientStockPoolPendingRequests.mock.calls.length).toBeGreaterThan(1);

    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(mocks.rejectClientStockProductCheckout).toHaveBeenCalledWith('co-1'));
  });

  it('flag on: an engine refusal is shown, not swallowed', async () => {
    mocks.flagEnabled = true;
    mocks.approveClientStockProductCheckout.mockResolvedValue({ actionError: 'You cannot approve a request that you made.' });
    render(<ClientStockPoolsSection clientId="client-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('You cannot approve a request that you made.'));
  });
});
