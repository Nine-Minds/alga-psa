import SystemMonitoringWrapper from '@alga-psa/ui/components/system-monitoring/SystemMonitoringWrapper';
import EmailLogsClient from './EmailLogsClient';
import { EMAIL_LOG_PARAMS, EMAIL_LOG_START, toEmailLogFilters } from './emailLogList';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getEmailLogMetrics, getEmailLogs } from '@alga-psa/email/actions';
import { readListAddress, toListAddress } from '@alga-psa/ui/lib/listAddress';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.emailLogs.title', { defaultValue: 'Email logs' }),
  };
}

export const dynamic = 'force-dynamic';

export default async function EmailLogsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { t } = await getServerTranslation(undefined, 'common');
  const query = readListAddress(toListAddress(await searchParams), EMAIL_LOG_PARAMS, EMAIL_LOG_START);
  let initialLogs: Awaited<ReturnType<typeof getEmailLogs>> | undefined;
  let initialMetrics: Awaited<ReturnType<typeof getEmailLogMetrics>> | undefined;

  try {
    [initialLogs, initialMetrics] = await Promise.all([
      getEmailLogs(toEmailLogFilters(query)),
      getEmailLogMetrics(),
    ]);
  } catch (error) {
    console.error('Failed to preload email logs:', error);
  }

  return (
    <SystemMonitoringWrapper>
      <EmailLogsClient
        title={t('pages.titles.emailLogs')}
        initialLogs={initialLogs && { rows: initialLogs.data, total: initialLogs.total, query }}
        initialMetrics={initialMetrics}
      />
    </SystemMonitoringWrapper>
  );
}
