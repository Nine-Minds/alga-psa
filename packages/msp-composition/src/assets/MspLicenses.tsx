'use client';

import { LicensesList } from '@alga-psa/assets/components/licenses/LicensesList';
import { LicenseDetail } from '@alga-psa/assets/components/licenses/LicenseDetail';
import { MspAssetCrossFeatureProvider } from './MspAssetCrossFeatureProvider';

/** Assets → Licenses list. The provider injects the user directory the seat check-out dialog needs. */
export function MspLicenses() {
  return <MspAssetCrossFeatureProvider><LicensesList /></MspAssetCrossFeatureProvider>;
}

export function MspLicenseDetail({ licenseId }: { licenseId: string }) {
  return <MspAssetCrossFeatureProvider><LicenseDetail licenseId={licenseId} /></MspAssetCrossFeatureProvider>;
}
