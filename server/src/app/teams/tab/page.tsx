import type { Metadata } from 'next';
import { Card } from '@alga-psa/ui/components/Card';
import { UpgradePrompt } from '@alga-psa/ui/components/UpgradePrompt';
import { isTeamsEnterpriseEdition } from '@alga-psa/integrations/lib/teamsAvailabilityCore';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { ReactNode } from 'react';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('teams.tab.title', { defaultValue: 'Teams' }),
  };
}

interface TeamsTabPageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

async function renderUnavailableCard() {
  const { t } = await getServerTranslation(undefined, 'common');
  return (
    <PublicPage width="document" align="top">
      <Card className="p-card text-sm text-gray-700">
        <div className="space-y-text">
          <h1 className="text-lg font-semibold text-gray-900">{t('pages.errors.teamsTabUnavailable')}</h1>
          <p>{t('pages.errors.teamsProOnly', { defaultValue: 'Microsoft Teams integration is only available in Pro.' })}</p>
          <p>{t('pages.errors.teamsTabEnableHint', { defaultValue: 'Ask a PSA administrator to enable the Teams integration for this tenant before reopening the tab.' })}</p>
        </div>
      </Card>
    </PublicPage>
  );
}

async function renderEditionUpgradePrompt() {
  const { t } = await getServerTranslation(undefined, 'common');

  return (
    <PublicPage width="document" align="top">
      <UpgradePrompt
        featureName={t('pages.errors.teamsFeatureName', { defaultValue: 'Microsoft Teams integration' })}
        pitch={t('pages.errors.teamsEnterprisePitch', {
          defaultValue: 'Bring ticket context and technician workflows into Microsoft Teams.',
        })}
        ctaId="upgrade-teams-integration-button"
      />
    </PublicPage>
  );
}

type EeTeamsTabPageModule = {
  default: (props: TeamsTabPageProps) => Promise<ReactNode>;
};

let eePagePromise: Promise<EeTeamsTabPageModule | null> | null = null;

export default async function TeamsTabPage({ searchParams }: TeamsTabPageProps) {
  if (!isTeamsEnterpriseEdition()) {
    return await renderEditionUpgradePrompt();
  }

  if (!eePagePromise) {
    eePagePromise = import('@enterprise/app/teams/tab/page')
      .then((module) => module as unknown as EeTeamsTabPageModule)
      .catch((error) => {
        console.error('[teams/tab] Failed to load EE page', error);
        return null;
      });
  }

  const eePage = await eePagePromise;
  if (!eePage?.default) {
    return await renderUnavailableCard();
  }

  return eePage.default({ searchParams });
}

export const dynamic = 'force-dynamic';
