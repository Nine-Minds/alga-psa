import SystemMonitoringWrapper from '@alga-psa/ui/components/system-monitoring/SystemMonitoringWrapper';
import EmailLogsClient from './EmailLogsClient';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getEmailLogMetrics, getEmailLogs } from '@alga-psa/email/actions';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.emailLogs.title', { defaultValue: 'Email logs' }),
  };
}

export const dynamic = 'force-dynamic';

export default async function EmailLogsPage() {
  const { t } = await getServerTranslation(undefined, 'common');
  let initialLogs: Awaited<ReturnType<typeof getEmailLogs>> | undefined;
  let initialMetrics: Awaited<ReturnType<typeof getEmailLogMetrics>> | undefined;

  try {
    [initialLogs, initialMetrics] = await Promise.all([
      getEmailLogs({ page: 1, pageSize: 50, sortBy: 'sent_at', sortDirection: 'desc' }),
      getEmailLogMetrics(),
    ]);
  } catch (error) {
    console.error('Failed to preload email logs:', error);
  }

  return (
    <SystemMonitoringWrapper>
      <EmailLogsClient title={t('pages.titles.emailLogs')} initialLogs={initialLogs} initialMetrics={initialMetrics} />
    </SystemMonitoringWrapper>
  );
}
