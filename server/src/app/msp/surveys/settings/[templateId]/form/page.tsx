import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

import SurveyFormBuilderPage from '@/components/surveys/SurveyFormBuilderPage';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.surveys.formBuilder.title', { defaultValue: 'Survey response form' }),
  };
}

export default function SurveyFormBuilderRoute() {
  return <SurveyFormBuilderPage />;
}
