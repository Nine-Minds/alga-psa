import React from 'react';
import type { Metadata } from 'next';
import { UpgradePrompt } from '@alga-psa/ui/components/UpgradePrompt';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

// OSS stub implementation for Extensions feature
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');

  return {
    title: t('detail.metadataTitle', { defaultValue: 'Extensions - Pro feature' }),
  };
}

type PageParams = { id: string };

export default async function Page({ params }: { params: PageParams | Promise<PageParams> }) {
  const { t } = await getServerTranslation(undefined, 'msp/extensions');
  const resolvedParams = await params;

  return (
    <div className="px-page-edge pt-page-top pb-page-edge">
      <UpgradePrompt
        featureName={t('page.title', { defaultValue: 'Extensions' })}
        pitch={t('settings.description', {
          defaultValue: 'Install, configure, and manage extensions to extend AlgaPSA functionality.',
        })}
        ctaId="upgrade-extension-runtime-button"
      >
        <p>
          {t('detail.extensionId', {
            defaultValue: 'Extension ID: {{id}}',
            id: resolvedParams.id,
          })}
        </p>
      </UpgradePrompt>
    </div>
  );
}

// Named exports for compatibility
export const ExtensionPage = Page;
