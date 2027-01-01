import type { Metadata } from 'next';
import { Card } from '@alga-psa/ui/components/Card';
import { isTeamsEnterpriseEdition } from '@alga-psa/integrations/lib/teamsAvailabilityCore';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import type { ReactNode } from 'react';
import { PublicPage } from '@alga-psa/ui/components/PublicPage';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('teams.auth.popupComplete.title', { defaultValue: 'Teams authentication' }),
  };
}

async function renderUnavailableCard() {
  const { t } = await getServerTranslation(undefined, 'common');
  return (
    <PublicPage width="document" align="top">
      <Card className="p-card text-sm text-gray-700">
        <div className="space-y-text">
          <h1 className="text-lg font-semibold text-gray-900">{t('pages.errors.teamsSignInUnavailable')}</h1>
          <p>{t('pages.errors.teamsProOnly', { defaultValue: 'Microsoft Teams integration is only available in Pro.' })}</p>
        </div>
      </Card>
    </PublicPage>
  );
}

type EePopupCompleteModule = {
  default: () => ReactNode;
};

let eePagePromise: Promise<EePopupCompleteModule | null> | null = null;

export default async function TeamsTabPopupCompletePage() {
  if (!isTeamsEnterpriseEdition()) {
    return await renderUnavailableCard();
  }

  if (!eePagePromise) {
    eePagePromise = import('@enterprise/app/teams/auth/popup-complete/page')
      .then((module) => module as unknown as EePopupCompleteModule)
      .catch((error) => {
        console.error('[teams/auth/popup-complete] Failed to load EE page', error);
        return null;
      });
  }

  const eePage = await eePagePromise;
  if (!eePage?.default) {
    return await renderUnavailableCard();
  }

  return eePage.default();
}

export const dynamic = 'force-dynamic';
