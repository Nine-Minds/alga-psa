'use client';

import AssetDashboardClient from './AssetDashboardClient';
import type { AssetListResponse } from '@alga-psa/types';
import type { AssetListUrlState } from '../lib/assetListUrlState';

interface AssetDashboardProps {
  initialAssets: AssetListResponse;
  initialListState?: AssetListUrlState;
}

export default function AssetDashboard({ initialAssets, initialListState }: AssetDashboardProps) {
  return <AssetDashboardClient initialAssets={initialAssets} initialListState={initialListState} />;
}
