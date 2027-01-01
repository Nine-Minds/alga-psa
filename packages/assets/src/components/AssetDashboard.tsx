'use client';

import type { ComponentProps } from 'react';
import AssetDashboardClient from './AssetDashboardClient';

export default function AssetDashboard(props: ComponentProps<typeof AssetDashboardClient>) {
  return <AssetDashboardClient {...props} />;
}
