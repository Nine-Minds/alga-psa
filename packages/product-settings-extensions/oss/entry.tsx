'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type Translate = ReturnType<typeof useTranslation>['t'];

// OSS stub implementation for Settings Extensions feature
function EnterpriseFeatureStub({ feature }: { feature: (t: Translate) => string }) {
  const { t } = useTranslation('msp/extensions');

  return (
    <div className="flex items-center justify-center h-64">
      <div className="text-center">
        <h2 className="text-xl font-semibold mb-2">
          {t('enterpriseFeature.title', { defaultValue: 'Pro feature' })}
        </h2>
        <p className="text-gray-600">
          {t('enterpriseFeature.description', {
            defaultValue: '{{feature}} require Pro. Please upgrade to access this feature.',
            feature: feature(t)
          })}
        </p>
      </div>
    </div>
  );
}

export const ExtensionSettings = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.settings', { defaultValue: 'Extension settings' })} />
);
export const ExtensionDetailsModal = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.details', { defaultValue: 'Extension details' })} />
);
export const ExtensionPermissions = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.permissions', { defaultValue: 'Extension permissions' })} />
);
export const Extensions = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.management', { defaultValue: 'Extensions management' })} />
);
export const InstallerPanel = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.installer', { defaultValue: 'Extension installer' })} />
);
export const ExtensionDetails = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.details', { defaultValue: 'Extension details' })} />
);

// For compatibility with InstallExtensionSimple imports - alias to stub
export const InstallExtensionSimple = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.installer', { defaultValue: 'Extension installer' })} />
);

// Dynamic component stubs
export const DynamicExtensionsComponent = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.management', { defaultValue: 'Extensions management' })} />
);
export const DynamicInstallExtensionComponent = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.installer', { defaultValue: 'Extension installer' })} />
);
