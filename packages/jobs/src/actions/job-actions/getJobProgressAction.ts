'use server';

import { tenantDb, withAdminTransaction } from '@alga-psa/db';
import type { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { actionError, type ActionMessageError } from '@alga-psa/ui/lib/errorHandling';

// Concrete module, not the '@alga-psa/jobs' barrel — this file is reached via the
// barrel's `export * from './actions'`, so importing the JobStatus runtime enum
// back through the barrel risks an undefined value under a load-order cycle.
import { JobStatus } from '../../types/job';
import type { JobHeader, JobDetail } from '@alga-psa/jobs';
import type { JobMetrics } from '../job-actions';

export interface JobProgressData {
  header: JobHeader;
  details: JobDetail[];
  metrics: JobMetrics;
}

export type JobProgressActionResult = JobProgressData | ActionMessageError;

type JobHeaderRow = {
  id: string;
  name: string;
  status: JobStatus | string;
  createdOn?: Date | string | null;
};

export const getJobProgressAction = withAuth(async (_user, { tenant }, jobId: string): Promise<JobProgressActionResult> => {
  const { header, details } = await withAdminTransaction(async (trx: Knex.Transaction) => {
    const [headerResult] = await tenantDb(trx, tenant).table('jobs as j')
      .select(
        'j.job_id as id',
        'j.type as name',
        'j.status',
        'j.created_at as createdOn'
      )
      .where('j.job_id', jobId) as unknown as JobHeaderRow[];

    const detailsResult = await tenantDb(trx, tenant).table('job_details as jd')
      .select(
        'jd.detail_id as id',
        'jd.step_name as stepName',
        'jd.status',
        'jd.processed_at as processedAt',
        'jd.retry_count as retryCount',
        'jd.result',
        'jd.metadata'
      )
      .where('jd.job_id', jobId)
      .orderBy('jd.processed_at', 'asc') as unknown as JobDetail[];

    return { header: headerResult, details: detailsResult };
  });

  if (!header) {
    return actionError('Job not found. It may have expired or been deleted.', 'msp/jobs:errors.job.notFound');
  }

  // Convert dates to proper format
  return {
    header: {
      id: header.id,
      type: header.name,
      status: header.status as JobStatus,
      createdAt: header.createdOn ? new Date(header.createdOn) : new Date()
    },
    details: details.map(({ metadata, ...detail }) => {
      const { deliveryDelayMessage, deliveryDelayReason, deliverySuppressionReason } = metadata ?? {};
      // Only pass the fields used by staff job monitoring.
      let deliveryMetadata: JobDetail['metadata'];
      if (detail.status === JobStatus.Completed && deliverySuppressionReason === 'bank-payment-pending') {
        deliveryMetadata = { deliverySuppressionReason };
      } else if (detail.status !== JobStatus.Completed && typeof deliveryDelayMessage === 'string'
          && typeof deliveryDelayReason === 'string') {
        deliveryMetadata = { deliveryDelayMessage, deliveryDelayReason };
      }

      return {
        ...detail,
        ...(deliveryMetadata ? { metadata: deliveryMetadata } : {}),
        processedAt: detail.processedAt ? new Date(detail.processedAt) : undefined
      };
    }),
    metrics: {
      total: details.length,
      completed: details.filter(d => d.status === JobStatus.Completed).length,
      failed: details.filter(d => d.status === JobStatus.Failed).length,
      pending: details.filter(d => d.status === JobStatus.Pending).length,
      active: details.filter(d => d.status === JobStatus.Pending).length,
      queued: details.filter(d => d.status === JobStatus.Pending).length,
      byRunner: {
        pgboss: 0,
        temporal: 0
      }
    }
  };
});
