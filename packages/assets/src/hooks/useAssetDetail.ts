import useSWR from 'swr';
import { useState, useCallback } from 'react';
import { getAsset, getAssetSummaryMetrics, getAvailableAssetFacts } from '@alga-psa/assets/actions/assetActions';
import { toast } from 'react-hot-toast';
import { AssetActionResultError, unwrapAssetActionResult } from '@alga-psa/assets/actions/assetActionErrors';
import { useAssetCrossFeature } from '../context/AssetCrossFeatureContext';

async function unwrapAssetFetcher<T>(resultPromise: Promise<T>): Promise<T> {
  return unwrapAssetActionResult(await resultPromise);
}

/**
 * Only a returned action error carries text for the user. Next.js masks what a server action throws in production
 * ("Minified React error #441"), so a refused RMM command shows the caller's own wording instead.
 */
function rmmFailureText(error: unknown, fallback: string): string {
  return error instanceof AssetActionResultError ? error.message : fallback;
}

export function useAssetDetail(assetId: string) {
  const { rmm } = useAssetCrossFeature();
  const {
    data: asset,
    error: assetError,
    isLoading: assetLoading,
    mutate: mutateAsset,
  } = useSWR(assetId ? ['asset', assetId] : null, ([_, id]) => unwrapAssetFetcher(getAsset(id)));

  const {
    data: metrics,
    error: metricsError,
    isLoading: metricsLoading,
  } = useSWR(assetId ? ['asset', assetId, 'summary'] : null, ([_, id]) => unwrapAssetFetcher(getAssetSummaryMetrics(id)));

  const {
    data: rmmData,
    error: rmmError,
    isLoading: rmmLoading,
    mutate: mutateRmmData,
  } = useSWR(assetId ? ['asset', assetId, 'rmm'] : null, ([_, id]) => rmm.getAssetRmmData(id));
  const {
    data: assetFacts,
    error: assetFactsError,
    isLoading: assetFactsLoading,
  } = useSWR(assetId ? ['asset', assetId, 'facts'] : null, ([_, id]) => unwrapAssetFetcher(getAvailableAssetFacts(id)));

  const [isRefreshing, setIsRefreshing] = useState(false);

  const refreshRmmData = useCallback(
    async () => {
      if (!assetId) return;

      try {
        setIsRefreshing(true);
        const [updatedData, updatedAsset] = await Promise.all([
          rmm.refreshAssetRmmData(assetId),
          unwrapAssetFetcher(getAsset(assetId)),
        ]);

        await mutateRmmData(updatedData, false);
        await mutateAsset(updatedAsset, false);

        toast.success('RMM data refreshed');
      } catch (error) {
        console.error('Error refreshing RMM data:', error);
        toast.error(rmmFailureText(error, 'Failed to refresh RMM data'));
      } finally {
        setIsRefreshing(false);
      }
    },
    [assetId, mutateAsset, mutateRmmData, rmm]
  );

  const [isRebooting, setIsRebooting] = useState(false);

  const rebootDevice = useCallback(
    async () => {
      if (!assetId) return;

      try {
        setIsRebooting(true);
        const result = await rmm.triggerRmmReboot(assetId);
        if (result.success) {
          toast.success(result.message);
        } else {
          toast.error(result.message);
        }
      } catch (error) {
        console.error('Error sending reboot command:', error);
        toast.error(rmmFailureText(error, 'Failed to send reboot command'));
      } finally {
        setIsRebooting(false);
      }
    },
    [assetId, rmm]
  );

  return {
    asset,
    metrics,
    rmmData,
    assetFacts,
    isLoading: assetLoading || metricsLoading || rmmLoading || assetFactsLoading,
    isRefreshing,
    refreshRmmData,
    isRebooting,
    rebootDevice,
    errors: {
      asset: assetError,
      metrics: metricsError,
      rmm: rmmError,
      facts: assetFactsError,
    },
    mutateAsset,
  };
}
