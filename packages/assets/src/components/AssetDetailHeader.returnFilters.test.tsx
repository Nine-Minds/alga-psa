/* @vitest-environment jsdom */

/**
 * The record page carries the list's `returnFilters` (encoded twice in the link, once after Next
 * reads it) to Edit, and back to the list when the asset is deleted.
 */

import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { AssetDetailHeader } from './AssetDetailHeader';

const nav = vi.hoisted(() => ({ push: vi.fn(), search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, back: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock('swr', () => ({ useSWRConfig: () => ({ mutate: vi.fn() }) }));
vi.mock('@alga-psa/ui/lib/i18n/client', () => {
  const t = (key: string, options?: Record<string, unknown>) => String(options?.defaultValue ?? key);
  const value = { t };
  return { useTranslation: () => value };
});
vi.mock('@alga-psa/ui/components/Button', () => ({
  Button: ({ children, variant: _v, size: _s, ...props }: any) => <button {...props}>{children}</button>,
}));
vi.mock('@alga-psa/ui/components/PrintButton', () => ({ usePrintAction: () => ({ triggerPrint: vi.fn(), isPreparing: false }) }));
vi.mock('@alga-psa/ui/components/BackNav', () => ({ default: () => null }));
vi.mock('@alga-psa/ui', () => ({
  DeleteEntityDialog: ({ isOpen, onConfirmDelete }: any) => (isOpen ? <button id="confirm-delete" onClick={onConfirmDelete} /> : null),
  useClientDrawer: () => null,
}));
vi.mock('@alga-psa/ui/components/ConfirmationDialog', () => ({ ConfirmationDialog: () => null }));
vi.mock('@alga-psa/ui/components/IconPicker', () => ({ getIconComponent: () => () => null }));
vi.mock('@alga-psa/ui/components/DropdownMenu', () => ({
  DropdownMenu: ({ children }: any) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: any) => <div>{children}</div>,
  DropdownMenuSeparator: () => null,
}));
vi.mock('./shared/StatusBadge', () => ({ StatusBadge: () => null }));
vi.mock('./shared/useAssetTypeOptions', () => ({ useAssetTypeLabel: () => (type: string) => type }));
vi.mock('./RemoteAccessButton', () => ({ RemoteAccessButton: () => null }));
vi.mock('../context/AssetCrossFeatureContext', () => ({ useAssetCrossFeature: () => ({ renderQuickAddTicket: () => null }) }));
vi.mock('../actions/remoteAccessLinkActions', () => ({ hasRemoteAccessLinks: vi.fn(async () => false) }));
vi.mock('../actions/assetActions', () => ({ deleteAsset: vi.fn(async () => ({ success: true })) }));
vi.mock('../lib/rmmProviderDisplay', () => ({ getRmmProviderDisplayName: () => 'RMM' }));
vi.mock('@alga-psa/auth/lib/preCheckDeletion', () => ({ preCheckDeletion: vi.fn(async () => ({ canDelete: true, dependencies: [], alternatives: [] })) }));
vi.mock('@alga-psa/ui/components/labels/LabelPrintDialog', () => ({
  LabelPrintDialog: (props: any) => (
    <div data-testid="label-dialog" data-label-class={props.labelClass} data-ids={JSON.stringify(props.ids)} />
  ),
}));

const QUERY = 'search=50%25%20%26%20a&status=active&page=3';
const LINK = `returnFilters=${encodeURIComponent(encodeURIComponent(QUERY))}`;
const asset = { asset_id: 'asset-123', asset_type: 'workstation', name: 'WS-1', asset_tag: 'T1', status: 'active' } as any;

describe('AssetDetailHeader returnFilters', () => {
  beforeEach(() => { nav.push.mockClear(); nav.search = LINK; });
  afterEach(cleanup);

  it('opens the edit page with returnFilters still encoded twice', async () => {
    render(<AssetDetailHeader asset={asset} />);
    await userEvent.click(document.getElementById('edit-asset-action')!);
    expect(nav.push).toHaveBeenCalledWith(`/msp/assets/asset-123/edit?${LINK}`);
  });

  it('opens the plain edit page when the record was not opened from a list', async () => {
    nav.search = '';
    render(<AssetDetailHeader asset={asset} />);
    await userEvent.click(document.getElementById('edit-asset-action')!);
    expect(nav.push).toHaveBeenCalledWith('/msp/assets/asset-123/edit');
  });

  it('goes back to the list as the user left it after a delete', async () => {
    render(<AssetDetailHeader asset={asset} />);
    await userEvent.click(document.getElementById('delete-asset-action')!);
    await userEvent.click(await waitFor(() => { const b = document.getElementById('confirm-delete'); if (!b) throw new Error('no dialog'); return b; }));
    await waitFor(() => expect(nav.push).toHaveBeenCalledWith(`/msp/assets?${QUERY}`));
  });
});
