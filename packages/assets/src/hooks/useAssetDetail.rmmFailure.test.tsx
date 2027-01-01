/* @vitest-environment jsdom */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const rmm = vi.hoisted(() => ({ getAssetRmmData: vi.fn(), refreshAssetRmmData: vi.fn(), triggerRmmReboot: vi.fn() }));
const getAsset = vi.hoisted(() => vi.fn());

vi.mock('react-hot-toast', () => ({ toast }));
vi.mock('../context/AssetCrossFeatureContext', () => ({ useAssetCrossFeature: () => ({ rmm }) }));
vi.mock('@alga-psa/assets/actions/assetActions', () => ({
  getAsset,
  getAssetSummaryMetrics: async () => null,
  getAvailableAssetFacts: async () => null,
}));

import { useAssetDetail } from './useAssetDetail';

/** What the browser receives in production when a server action throws. */
const maskedServerError = () => Object.assign(
  new Error('Minified React error #441; visit https://react.dev/errors/441 for the full message'),
  { digest: '2947997572' },
);

describe('useAssetDetail RMM failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getAsset.mockResolvedValue({ asset_id: 'asset-1' });
    rmm.getAssetRmmData.mockResolvedValue(null);
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('shows readable text when a refused reboot or refresh throws', async () => {
    rmm.triggerRmmReboot.mockRejectedValue(maskedServerError());
    rmm.refreshAssetRmmData.mockRejectedValue(maskedServerError());
    const { result } = renderHook(() => useAssetDetail('asset-1'));

    await act(() => result.current.rebootDevice());
    expect(toast.error).toHaveBeenLastCalledWith('Failed to send reboot command');
    await act(() => result.current.refreshRmmData());
    expect(toast.error).toHaveBeenLastCalledWith('Failed to refresh RMM data');
  });

  it('keeps the text of returned failures', async () => {
    rmm.triggerRmmReboot.mockResolvedValue({ success: false, message: 'Unable to contact the agent' });
    rmm.refreshAssetRmmData.mockResolvedValue(null);
    const { result } = renderHook(() => useAssetDetail('asset-1'));

    await act(() => result.current.rebootDevice());
    expect(toast.error).toHaveBeenLastCalledWith('Unable to contact the agent');
    getAsset.mockResolvedValue({ actionError: 'Asset not found. It may have been deleted.' });
    await act(() => result.current.refreshRmmData());
    expect(toast.error).toHaveBeenLastCalledWith('Asset not found. It may have been deleted.');
  });
});
