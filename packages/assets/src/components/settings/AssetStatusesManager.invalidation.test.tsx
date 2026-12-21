// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  listAssetStatuses: vi.fn(),
  createAssetStatus: vi.fn(),
  updateAssetStatus: vi.fn(),
  reorderAssetStatuses: vi.fn(),
  archiveAssetStatus: vi.fn(),
  restoreAssetStatus: vi.fn(),
  invalidateAssetStatusCache: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
  toast: { error: hoisted.toastError, success: hoisted.toastSuccess },
}));

vi.mock('@alga-psa/ui/lib/i18n/client', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

vi.mock('../../actions/assetStatusActions', () => ({
  listAssetStatuses: hoisted.listAssetStatuses,
  createAssetStatus: hoisted.createAssetStatus,
  updateAssetStatus: hoisted.updateAssetStatus,
  reorderAssetStatuses: hoisted.reorderAssetStatuses,
  archiveAssetStatus: hoisted.archiveAssetStatus,
  restoreAssetStatus: hoisted.restoreAssetStatus,
}));

vi.mock('../shared/useAssetStatusOptions', () => ({
  invalidateAssetStatusCache: hoisted.invalidateAssetStatusCache,
}));

vi.mock('@alga-psa/ui/components/Dialog', () => ({
  Dialog: ({ isOpen, children, footer }: any) => (isOpen ? <div>{children}{footer}</div> : null),
  DialogContent: ({ children }: any) => <div>{children}</div>,
}));

vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({
  ConfirmationDialog: ({ isOpen, onConfirm, confirmLabel }: any) =>
    isOpen ? <button type="button" data-testid="confirm-archive" onClick={onConfirm}>{confirmLabel}</button> : null,
}));

vi.mock('@alga-psa/ui/components/CustomSelect', () => ({
  default: ({ id, value, onValueChange, options }: any) => (
    <select id={id} value={value} onChange={(e) => onValueChange(e.target.value)}>
      {(options ?? []).map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ id, disabled, onClick, children }: any) => (
    <button id={id} type="button" disabled={disabled} onClick={onClick}>{children}</button>
  ),
}));

vi.mock('@alga-psa/ui/components/DataTable', () => ({
  DataTable: ({ data, columns }: any) => (
    <table>
      <tbody>
        {(data ?? []).map((row: any, rowIndex: number) => (
          <tr key={row.status_id}>
            {(columns ?? []).map((col: any, colIndex: number) => (
              <td key={col.id ?? col.dataIndex ?? colIndex}>
                {col.render ? col.render(row[col.dataIndex], row, rowIndex) : String(row[col.dataIndex] ?? '')}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));

import AssetStatusesManager from './AssetStatusesManager';

const sampleRows = [
  {
    tenant: 't1',
    status_id: 'st-1',
    slug: 'ready',
    label: 'Ready',
    kind: 'deployable',
    is_builtin: false,
    is_active: true,
    display_order: 0,
    in_use_count: 0,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  },
  {
    tenant: 't1',
    status_id: 'st-2',
    slug: 'retired',
    label: 'Retired',
    kind: 'archived',
    is_builtin: false,
    is_active: false,
    display_order: 1,
    in_use_count: 0,
    created_at: '2026-01-01',
    updated_at: '2026-01-01',
  },
];

describe('AssetStatusesManager cache invalidation (W3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.listAssetStatuses.mockResolvedValue(sampleRows);
    hoisted.createAssetStatus.mockResolvedValue({ success: true, status: sampleRows[0] });
    hoisted.updateAssetStatus.mockResolvedValue({ success: true, status: sampleRows[0] });
    hoisted.reorderAssetStatuses.mockResolvedValue({ success: true, statuses: sampleRows });
    hoisted.archiveAssetStatus.mockResolvedValue({ success: true, status: sampleRows[0] });
    hoisted.restoreAssetStatus.mockResolvedValue({ success: true, status: sampleRows[1] });
  });

  afterEach(() => {
    cleanup();
  });

  it('invalidates cache on successful create and update, and skips invalidation on failure/denial', async () => {
    render(<AssetStatusesManager />);
    await waitFor(() => expect(document.getElementById('asset-status-rename-st-1')).toBeInTheDocument());

    // 1. Create success
    fireEvent.click(document.getElementById('asset-status-add')!);
    fireEvent.change(document.getElementById('asset-status-label-input')!, { target: { value: 'Staging' } });
    fireEvent.click(document.getElementById('asset-status-save')!);
    await waitFor(() => expect(hoisted.createAssetStatus).toHaveBeenCalledTimes(1));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(1);

    // 2. Update success
    fireEvent.click(document.getElementById('asset-status-rename-st-1')!);
    fireEvent.change(document.getElementById('asset-status-label-input')!, { target: { value: 'Ready 2' } });
    fireEvent.click(document.getElementById('asset-status-save')!);
    await waitFor(() => expect(hoisted.updateAssetStatus).toHaveBeenCalledTimes(1));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(2);

    // Failed create must NOT invalidate
    hoisted.createAssetStatus.mockResolvedValueOnce({ success: false, error: { code: 'duplicate_slug' } });
    fireEvent.click(document.getElementById('asset-status-add')!);
    fireEvent.change(document.getElementById('asset-status-label-input')!, { target: { value: 'Ready' } });
    fireEvent.click(document.getElementById('asset-status-save')!);
    await waitFor(() => expect(hoisted.createAssetStatus).toHaveBeenCalledTimes(2));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(2);

    // Permission-denied update must NOT invalidate
    hoisted.updateAssetStatus.mockResolvedValueOnce({ permissionError: 'denied' });
    fireEvent.click(document.getElementById('asset-status-rename-st-1')!);
    fireEvent.click(document.getElementById('asset-status-save')!);
    await waitFor(() => expect(hoisted.updateAssetStatus).toHaveBeenCalledTimes(2));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(2);
  });

  it('invalidates cache on successful reorder, archive, and restore, and skips invalidation on failures', async () => {
    render(<AssetStatusesManager />);
    await waitFor(() => expect(document.getElementById('asset-status-drag-handle-st-1')).toBeInTheDocument());

    // 3. Reorder success (keyboard ArrowDown on first row)
    fireEvent.keyDown(document.getElementById('asset-status-drag-handle-st-1')!, { key: 'ArrowDown' });
    await waitFor(() => expect(hoisted.reorderAssetStatuses).toHaveBeenCalledTimes(1));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(1);

    // Failed reorder must NOT invalidate
    hoisted.reorderAssetStatuses.mockResolvedValueOnce({ permissionError: 'denied' });
    fireEvent.keyDown(document.getElementById('asset-status-drag-handle-st-1')!, { key: 'ArrowDown' });
    await waitFor(() => expect(hoisted.reorderAssetStatuses).toHaveBeenCalledTimes(2));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(1);

    // 4. Archive success
    fireEvent.click(document.getElementById('asset-status-archive-st-1')!);
    fireEvent.click(screen.getByTestId('confirm-archive'));
    await waitFor(() => expect(hoisted.archiveAssetStatus).toHaveBeenCalledWith('st-1'));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(2);

    // Failed archive must NOT invalidate
    hoisted.archiveAssetStatus.mockResolvedValueOnce({ success: false, error: { code: 'status_in_use', inUseCount: 2 } });
    fireEvent.click(document.getElementById('asset-status-archive-st-1')!);
    fireEvent.click(screen.getByTestId('confirm-archive'));
    await waitFor(() => expect(hoisted.archiveAssetStatus).toHaveBeenCalledTimes(2));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(2);

    // 5. Restore success
    fireEvent.click(document.getElementById('asset-status-restore-st-2')!);
    await waitFor(() => expect(hoisted.restoreAssetStatus).toHaveBeenCalledWith('st-2'));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(3);

    // Permission-denied restore must NOT invalidate
    hoisted.restoreAssetStatus.mockResolvedValueOnce({ permissionError: 'denied' });
    fireEvent.click(document.getElementById('asset-status-restore-st-2')!);
    await waitFor(() => expect(hoisted.restoreAssetStatus).toHaveBeenCalledTimes(2));
    expect(hoisted.invalidateAssetStatusCache).toHaveBeenCalledTimes(3);
  });
});
