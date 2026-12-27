'use client';

import React from 'react';
import { SettingsPageFrame } from '@alga-psa/ui/components/SettingsPageFrame';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

type Translate = ReturnType<typeof useTranslation>['t'];

// OSS stub implementation for Settings Extensions feature
function EnterpriseFeatureStub({ feature }: { feature: (t: Translate) => string }) {
  const { t } = useTranslation('msp/extensions');

  return (
    <div className="flex items-center justify-center h-64">
      <div className="text-center">
        <p className="text-lg font-medium text-[rgb(var(--color-text-900))]">
          {t('enterpriseFeature.title', { defaultValue: 'Pro feature' })}
        </p>
        <p className="mt-help text-sm text-muted-foreground">
          {t('enterpriseFeature.description', {
            defaultValue: '{{feature}} require Pro. Please upgrade to access this feature.',
            feature: feature(t)
          })}
        </p>
      </div>
    </div>
  );
}

/** The stub of a whole page, with the page's title. */
function EnterpriseFeaturePage({ title, feature }: { title: (t: Translate) => string; feature: (t: Translate) => string }) {
  const { t } = useTranslation('msp/extensions');

  return (
    <SettingsPageFrame title={title(t)}>
      <EnterpriseFeatureStub feature={feature} />
    </SettingsPageFrame>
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
  <EnterpriseFeaturePage
    title={(t) => t('list.heading', { defaultValue: 'Extensions' })}
    feature={(t) => t('settings.featureNames.management', { defaultValue: 'Extensions management' })}
  />
);
export const InstallerPanel = () => (
  <EnterpriseFeatureStub feature={(t) => t('settings.featureNames.installer', { defaultValue: 'Extension installer' })} />
);
export const ExtensionDetails = () => (
  <EnterpriseFeaturePage
    title={(t) => t('details.fallbackTitle', { defaultValue: 'Extension details' })}
    feature={(t) => t('settings.featureNames.details', { defaultValue: 'Extension details' })}
  />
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
