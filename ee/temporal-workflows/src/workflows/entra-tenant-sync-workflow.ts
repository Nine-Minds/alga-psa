import { log, patched, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { activityFailureMessage } from './activity-failure-message';
import type {
  EntraManagedDirectoryGroup,
  EntraManagedTenantRef,
  EntraSyncRunSummary,
  EntraSyncWorkflowResult,
  EntraTenantSyncResult,
  EntraTenantSyncWorkflowInput,
  SyncManagedDirectoryActivityInput,
  SyncManagedDirectoryActivityOutput,
} from '../types/entra-sync';

const activities = proxyActivities<{
  upsertSyncRunActivity(input: {
    tenantId: string;
    workflowId: string;
    runType: 'single-tenant';
    initiatedBy?: string;
    scopeManagedTenantId?: string | null;
    scopeClientId?: string | null;
  }): Promise<{ runId: string }>;
  loadMappedTenantsActivity(input: {
    tenantId: string;
    managedTenantId?: string;
  }): Promise<{
    mappings: EntraManagedTenantRef[];
    directories?: EntraManagedDirectoryGroup[];
  }>;
  syncManagedDirectoryActivity(
    input: SyncManagedDirectoryActivityInput
  ): Promise<SyncManagedDirectoryActivityOutput>;
  syncTenantUsersActivity(input: {
    tenantId: string;
    runId: string;
    mapping: EntraManagedTenantRef;
  }): Promise<EntraTenantSyncResult>;
  recordSyncTenantResultActivity(input: {
    tenantId: string;
    runId: string;
    result: EntraTenantSyncResult;
  }): Promise<void>;
  finalizeSyncRunActivity(input: {
    tenantId: string;
    runId: string;
    status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
    summary: EntraSyncRunSummary;
  }): Promise<void>;
}>({
  startToCloseTimeout: '30m',
  retry: {
    maximumAttempts: 3,
    initialInterval: '5s',
    maximumInterval: '2m',
    backoffCoefficient: 2,
  },
});

function createEmptySummary(totalTenants: number): EntraSyncRunSummary {
  return {
    totalTenants,
    processedTenants: 0,
    succeededTenants: 0,
    failedTenants: 0,
    created: 0,
    linked: 0,
    updated: 0,
    ambiguous: 0,
    conflict: 0,
    dismissed: 0,
    inactivated: 0,
    skipped: 0,
    failed: 0,
  };
}

export async function entraTenantSyncWorkflow(
  input: EntraTenantSyncWorkflowInput
): Promise<EntraSyncWorkflowResult> {
  const workflowId = workflowInfo().workflowId;
  const run = await activities.upsertSyncRunActivity({
    tenantId: input.tenantId,
    workflowId,
    runType: 'single-tenant',
    initiatedBy: input.actor?.userId,
    // History names the client a run touched, not just its type.
    scopeManagedTenantId: input.managedTenantId,
    scopeClientId: input.clientId ?? null,
  });

  log.info('Starting Entra tenant sync workflow', {
    tenantId: input.tenantId,
    workflowId,
    runId: run.runId,
    inputVersion: input.inputVersion ?? 1,
    managedTenantId: input.managedTenantId,
    clientId: input.clientId,
    requestedAt: input.requestedAt || null,
  });

  const mappedTenants = await activities.loadMappedTenantsActivity({
    tenantId: input.tenantId,
    managedTenantId: input.managedTenantId,
  });

  const selectedMapping = mappedTenants.mappings.find((mapping) => {
    if (mapping.managedTenantId !== input.managedTenantId) {
      return false;
    }
    if (input.clientId && mapping.clientId && mapping.clientId !== input.clientId) {
      return false;
    }
    return true;
  });

  if (!selectedMapping) {
    const summary = createEmptySummary(0);
    await activities.finalizeSyncRunActivity({
      tenantId: input.tenantId,
      runId: run.runId,
      status: 'completed',
      summary,
    });

    return {
      runId: run.runId,
      status: 'completed',
      summary,
      tenantResults: [],
    };
  }

  let tenantResults: EntraTenantSyncResult[] = [];

  if (patched('entra-tenant-directory-planned-sync-v1')) {
    // Load and plan across ALL active sibling mappings of this managed directory,
    // then execute only the targeted clientId slice (when specified).
    const siblingMappings = mappedTenants.mappings.filter(
      (mapping) => mapping.managedTenantId === input.managedTenantId
    );
    const targetClientId = input.clientId ?? undefined;

    try {
      const directoryOutput = await activities.syncManagedDirectoryActivity({
        tenantId: input.tenantId,
        runId: run.runId,
        managedTenantId: selectedMapping.managedTenantId,
        entraTenantId: selectedMapping.entraTenantId,
        mappings: siblingMappings,
        ...(targetClientId ? { targetClientId } : {}),
      });
      tenantResults = directoryOutput.tenantResults;
    } catch (error: unknown) {
      const message = activityFailureMessage(error, 'Tenant sync failed.');
      const failedTargets = targetClientId ? [selectedMapping] : siblingMappings;
      tenantResults = failedTargets.map((mapping) => ({
        managedTenantId: mapping.managedTenantId,
        clientId: mapping.clientId || null,
        status: 'failed',
        created: 0,
        linked: 0,
        updated: 0,
        ambiguous: 0,
        inactivated: 0,
        skipped: 0,
        failed: 0,
        errorMessage: message,
      }));
    }

    for (const tenantResult of tenantResults) {
      await activities.recordSyncTenantResultActivity({
        tenantId: input.tenantId,
        runId: run.runId,
        result: tenantResult,
      });
    }
  } else {
    // Legacy replay path for in-flight workflows started prior to S6 deployment.
    let tenantResult: EntraTenantSyncResult;
    try {
      tenantResult = await activities.syncTenantUsersActivity({
        tenantId: input.tenantId,
        runId: run.runId,
        mapping: selectedMapping,
      });
    } catch (error: unknown) {
      tenantResult = {
        managedTenantId: selectedMapping.managedTenantId,
        clientId: selectedMapping.clientId || null,
        status: 'failed',
        created: 0,
        linked: 0,
        updated: 0,
        ambiguous: 0,
        inactivated: 0,
        skipped: 0,
        failed: 0,
        errorMessage: activityFailureMessage(error, 'Tenant sync failed.'),
      };
    }

    await activities.recordSyncTenantResultActivity({
      tenantId: input.tenantId,
      runId: run.runId,
      result: tenantResult,
    });
    tenantResults = [tenantResult];
  }

  const summary = createEmptySummary(tenantResults.length);
  for (const tenantResult of tenantResults) {
    summary.processedTenants += 1;
    if (tenantResult.status === 'completed') {
      summary.succeededTenants += 1;
    } else {
      summary.failedTenants += 1;
    }
    summary.created += tenantResult.created;
    summary.linked += tenantResult.linked;
    summary.updated += tenantResult.updated;
    summary.ambiguous += tenantResult.ambiguous;
    summary.conflict += tenantResult.conflict ?? 0;
    summary.dismissed += tenantResult.dismissed ?? 0;
    summary.inactivated += tenantResult.inactivated;
    summary.skipped += tenantResult.skipped;
    summary.failed += tenantResult.failed;
  }

  const status =
    summary.failedTenants === 0
      ? 'completed'
      : summary.succeededTenants > 0
        ? 'partial'
        : 'failed';

  await activities.finalizeSyncRunActivity({
    tenantId: input.tenantId,
    runId: run.runId,
    status,
    summary,
  });

  return {
    runId: run.runId,
    status,
    summary,
    tenantResults,
  };
}
