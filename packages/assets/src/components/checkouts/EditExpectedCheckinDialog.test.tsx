/* @vitest-environment jsdom */
/// <reference types="@testing-library/jest-dom/vitest" />
import '@testing-library/jest-dom/vitest';

import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpdate = vi.fn();
const mockMutate = vi.fn();
const toastSuccess = vi.fn();
const toastError = vi.fn();

vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: mockMutate }) }));
vi.mock('react-hot-toast', () => ({ toast: { success: (...a: unknown[]) => toastSuccess(...a), error: (...a: unknown[]) => toastError(...a) } }));
vi.mock('../../actions/assetCheckoutActions', () => ({
  updateAssetCheckoutExpectedCheckin: (...args: unknown[]) => mockUpdate(...args),
}));

const stableT = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
const stableTranslation = { t: stableT };
vi.mock('@alga-psa/ui/lib/i18n/client', () => ({ useTranslation: () => stableTranslation }));
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, title, children, footer }: any) => (isOpen ? <div role="dialog" aria-label={title}>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('@alga-psa/ui/components/DatePicker', () => ({
  DatePicker: ({ id, value, onChange }: { id: string; value?: Date; onChange: (d: Date | undefined) => void }) => (
    <div>
      <span data-testid="picker-value">{value ? `${value.getFullYear()}-${value.getMonth() + 1}-${value.getDate()}` : ''}</span>
      <button id={id} type="button" onClick={() => onChange(new Date(2026, 11, 27))}>pick</button>
      <button id={`${id}-clear`} type="button" onClick={() => onChange(undefined)}>clear</button>
    </div>
  ),
}));

import { EditExpectedCheckinDialog } from './EditExpectedCheckinDialog';

function renderDialog(props: Partial<React.ComponentProps<typeof EditExpectedCheckinDialog>> = {}) {
  const onClose = vi.fn();
  render(
    <EditExpectedCheckinDialog
      isOpen
      onClose={onClose}
      assetId="asset-1"
      checkoutId="co-1"
      currentExpectedCheckinAt="2026-12-20T00:00:00.000Z"
      {...props}
    />
  );
  return { onClose };
}

describe('EditExpectedCheckinDialog (F028)', () => {
  beforeEach(() => {
    mockUpdate.mockReset();
    mockMutate.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
  });
  afterEach(() => cleanup());

  it('starts on the current expected date and submits the picked calendar date for the checkout', async () => {
    mockUpdate.mockResolvedValue({ checkout_id: 'co-1' });
    const { onClose } = renderDialog();
    expect(screen.getByTestId('picker-value')).toHaveTextContent('2026-12-20');

    fireEvent.click(document.getElementById('asset-edit-expected-checkin-dialog-date')!);
    expect(screen.getByTestId('picker-value')).toHaveTextContent('2026-12-27');
    fireEvent.click(document.getElementById('asset-edit-expected-checkin-dialog-submit')!);

    await waitFor(() => expect(mockUpdate).toHaveBeenCalledWith('co-1', '2026-12-27'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(toastSuccess).toHaveBeenCalled();
    expect(mockMutate).toHaveBeenCalledTimes(1);
    const matcher = mockMutate.mock.calls[0][0] as (key: unknown) => boolean;
    expect(matcher(['asset', 'asset-1', 'checkouts'])).toBe(true);
  });

  it('requires a date and does not call the action without one', async () => {
    const { onClose } = renderDialog();
    fireEvent.click(document.getElementById('asset-edit-expected-checkin-dialog-date-clear')!);
    fireEvent.click(document.getElementById('asset-edit-expected-checkin-dialog-submit')!);

    expect(await screen.findByRole('alert')).toHaveTextContent('Choose an expected check-in date.');
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows a returned action error (e.g. checkout no longer open) and stays open', async () => {
    mockUpdate.mockResolvedValue({ actionError: 'Checkout "co-1" is not open' });
    const { onClose } = renderDialog();
    fireEvent.click(document.getElementById('asset-edit-expected-checkin-dialog-date')!);
    fireEvent.click(document.getElementById('asset-edit-expected-checkin-dialog-submit')!);

    expect(await screen.findByRole('alert')).toHaveTextContent('is not open');
    expect(toastError).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(mockMutate).not.toHaveBeenCalled();
  });
});
