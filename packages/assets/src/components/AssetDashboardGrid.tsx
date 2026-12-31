import React from 'react';
import { RmmVitalsPanel } from './panels/RmmVitalsPanel';
import { HardwareSpecsPanel } from './panels/HardwareSpecsPanel';
import { SecurityPatchingPanel } from './panels/SecurityPatchingPanel';
import { AssetInfoPanel } from './panels/AssetInfoPanel';
import { AssetNotesPanel } from './panels/AssetNotesPanel';
import { CustomTypeDetailsPanel } from './panels/CustomTypeDetailsPanel';
import { HuduDocumentationCard } from './panels/HuduDocumentationCard';
import type { Asset, AssetFact, RmmCachedData, AssetSummaryMetrics } from '@alga-psa/types';

interface AssetDashboardGridProps {
  asset: Asset;
  rmmData: RmmCachedData | null | undefined;
  assetFacts: AssetFact[] | undefined;
  metrics: AssetSummaryMetrics | undefined;
  isLoading: boolean;
  onRefreshRmm: () => void;
  isRefreshingRmm: boolean;
}

export const AssetDashboardGrid: React.FC<AssetDashboardGridProps> = ({
  asset,
  rmmData,
  assetFacts,
  metrics,
  isLoading,
  onRefreshRmm,
  isRefreshingRmm
}) => {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-block mb-block">
      {/* Left Column (2/3 width on large screens) */}
      <div className="lg:col-span-2 flex flex-col gap-block">
        <RmmVitalsPanel 
          asset={asset}
          assetFacts={assetFacts}
          data={rmmData} 
          isLoading={isLoading} 
          onRefresh={onRefreshRmm}
          isRefreshing={isRefreshingRmm}
        />
        <HardwareSpecsPanel 
          data={rmmData} 
          asset={asset}
          isLoading={isLoading} 
        />
        <SecurityPatchingPanel 
          metrics={metrics} 
          asset={asset}
          isLoading={isLoading} 
        />
      </div>

      {/* Right Column (1/3 width on large screens) */}
      <div className="flex flex-col gap-block">
        <AssetInfoPanel
          asset={asset}
          isLoading={isLoading}
        />
        <CustomTypeDetailsPanel asset={asset} />
        <AssetNotesPanel
          assetId={asset.asset_id}
        />
        <HuduDocumentationCard asset={asset} />
      </div>
    </div>
  );
};
