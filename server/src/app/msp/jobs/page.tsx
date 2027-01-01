import { getQueueMetricsAction, getJobDetailsWithHistory } from '@alga-psa/jobs/actions';
import { JobMetricsDisplay, RecentJobsDataTable, ClearJobHistoryButton } from '@alga-psa/jobs/components';
import SystemMonitoringWrapper from '@alga-psa/ui/components/system-monitoring/SystemMonitoringWrapper';
import { Card } from '@alga-psa/ui/components/Card';
import { ListPage, ListPageHeading } from '@alga-psa/ui/components/ListToolbar';
import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import type { Metadata } from 'next';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.jobs.title', { defaultValue: 'Jobs' }),
  };
}

export const dynamic = 'force-dynamic';

export default async function JobMonitorPage() {
  const { t } = await getServerTranslation(undefined, 'msp/jobs');

  // Fetch job data
  const jobMetrics = await getQueueMetricsAction();
  const jobHistory = await getJobDetailsWithHistory({ limit: 50 });

  // Only MSP users with the job:delete permission may clear history.
  const currentUser = await getCurrentUser();
  const canClearHistory = currentUser
    ? await hasPermission(currentUser, 'job', 'delete')
    : false;

  return (
    <SystemMonitoringWrapper>
      <ListPage>
        <ListPageHeading
          title={t('page.heading', { defaultValue: 'Job monitoring' })}
          actions={
            <ClearJobHistoryButton canClear={canClearHistory} />
          }
        />

        {/* Metrics Cards */}
        <div className="mb-block">
          <JobMetricsDisplay metrics={jobMetrics} />
        </div>

        {/* Job History Table */}
        <Card className="p-card">
          <RecentJobsDataTable title={t('page.recentJobs', { defaultValue: 'Recent jobs' })} initialData={jobHistory} />
        </Card>
      </ListPage>
    </SystemMonitoringWrapper>
  );
}
