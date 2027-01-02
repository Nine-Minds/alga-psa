import { getTemporalClient } from '../temporal/client';
// Non-authored workflows (registered in ee/temporal-workflows non-authored-index)
// are served by the temporal-worker on these queues; tenant-workflows is the
// general-purpose one used by tenant-creation etc.
const TASK_QUEUE = process.env.APPLIANCE_LICENSE_TASK_QUEUE || 'tenant-workflows';

/**
 * Input for the appliance license issuance workflow.
 * Kept in sync with ApplianceLicenseIssuanceInput in
 * ee/temporal-workflows/src/workflows/appliance-license-issuance-workflow.ts
 * (duplicated here to avoid a cross-package type import that doesn't resolve
 * through the @alga-psa/workflows exports map).
 */
export interface ApplianceLicenseIssuanceInput {
  tenant: string;
  submissionId: string;
  clientId: string;
  customer: string;
  tier: 'pro';
  seats?: number;
  transport: string;
  stripeSubId: string;
}

/**
 * Start the appliance license issuance Temporal workflow.
 * Workflow id = license-issue:{paymentIntentId} → exactly-once.
 */
export async function startApplianceLicenseIssuance(
  paymentIntentId: string,
  input: ApplianceLicenseIssuanceInput
): Promise<{ workflowId: string }> {
  const client = await getTemporalClient();

  const workflowId = `license-issue:${paymentIntentId}`;
  try {
    const handle = await client.workflow.start('applianceLicenseIssuanceWorkflow', {
      taskQueue: TASK_QUEUE,
      workflowId,
      args: [input],
      workflowExecutionTimeout: '1h',
      // One run per payment, ever: the default would start another once this one closed.
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
    });
    return { workflowId: handle.workflowId };
  } catch (error: unknown) {
    // WorkflowExecutionAlreadyStartedError → idempotent, already running/completed
    if ((error as any)?.name === 'WorkflowExecutionAlreadyStartedError') {
      return { workflowId };
    }
    throw error;
  }
}

export type ApplianceLicenseIssuanceState = 'not_found' | 'running' | 'completed' | 'failed';

/**
 * How the issuance run for a payment stands. A start that reports "already
 * started" says nothing about whether that run succeeded, so ask the run itself.
 * Temporal forgets closed runs after its retention period ('not_found').
 */
export async function getApplianceLicenseIssuanceState(
  paymentIntentId: string
): Promise<ApplianceLicenseIssuanceState> {
  const client = await getTemporalClient();
  try {
    const { status } = await client.workflow.getHandle(`license-issue:${paymentIntentId}`).describe();
    if (status.name === 'RUNNING' || status.name === 'CONTINUED_AS_NEW') return 'running';
    return status.name === 'COMPLETED' ? 'completed' : 'failed';
  } catch (error: unknown) {
    if ((error as Error)?.name === 'WorkflowNotFoundError') return 'not_found';
    throw error;
  }
}
