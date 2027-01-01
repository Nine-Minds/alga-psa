import type { BaseJobData } from '../interfaces';

export const SALESBUILDR_APPLY_JOB = 'salesbuildr-apply';

export interface SalesbuildrApplyJobData extends BaseJobData {
  integrationId: string;
}

/**
 * Orders and opportunities the Salesbuildr sync has read, written to AlgaPSA. The sync runs in the
 * Temporal worker; this part needs the billing import and the opportunity close gates, which only
 * load here. The worker forwards the job and waits for it.
 */
export async function salesbuildrApplyHandler({ tenantId, integrationId }: SalesbuildrApplyJobData): Promise<void> {
  const { applySalesbuildrInbound } = await import('@enterprise/lib/integrations/salesbuildr/applyInbound');
  await applySalesbuildrInbound({ tenantId, integrationId });
}
