import { log, patched, proxyActivities, workflowInfo } from '@temporalio/workflow';
import { activityFailureMessage } from './activity-failure-message';
import type {
  EntraInitialSyncWorkflowInput,
  EntraManagedDirectoryGroup,
  EntraManagedTenantRef,
  EntraSyncRunSummary,
  EntraSyncWorkflowResult,
  EntraTenantSyncResult,
  SyncManagedDirectoryActivityInput,
  SyncManagedDirectoryActivityOutput,
} from '../types/entra-sync';

const activities = proxyActivities<{
  upsertSyncRunActivity(input: {
    tenantId: string;
    workflowId: string;
    runType: 'initial';
    initiatedBy?: string;
  }): Promise<{ runId: string }>;
  loadMappedTenantsActivity(input: {
    tenantId: string;
    includeCreateNew?: boolean;
  }): Promise<{
    mappings: EntraManagedTenantRef[];
    directories?: EntraManagedDirectoryGroup[];
  }>;
  provisionEntraClientActivity(input: {
    tenantId: string;
    mapping: EntraManagedTenantRef;
    actorUserId?: string;
  }): Promise<EntraManagedTenantRef>;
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
  startToCloseTimeout: '1h',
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

function groupMappingsByDirectory(
  mappings: EntraManagedTenantRef[],
  directories?: EntraManagedDirectoryGroup[]
): EntraManagedDirectoryGroup[] {
  if (Array.isArray(directories) && directories.length > 0) {
    return directories;
  }
  const byDirectory = new Map<string, EntraManagedDirectoryGroup>();
  for (const mapping of mappings) {
    let group = byDirectory.get(mapping.managedTenantId);
    if (!group) {
      group = {
        managedTenantId: mapping.managedTenantId,
        entraTenantId: mapping.entraTenantId,
        mappings: [],
      };
      byDirectory.set(mapping.managedTenantId, group);
    }
    group.mappings.push(mapping);
  }
  return Array.from(byDirectory.values());
}

export async function entraInitialSyncWorkflow(
  input: EntraInitialSyncWorkflowInput
): Promise<EntraSyncWorkflowResult> {
  const workflowId = workflowInfo().workflowId;
  log.info('Starting Entra initial sync workflow', {
    tenantId: input.tenantId,
    workflowId,
    inputVersion: input.inputVersion ?? 1,
    actorUserId: input.actor?.userId,
    requestedAt: input.requestedAt || null,
  });

  const run = await activities.upsertSyncRunActivity({
    tenantId: input.tenantId,
    workflowId,
    runType: 'initial',
    initiatedBy: input.actor?.userId,
  });

  const mappedTenants = await activities.loadMappedTenantsActivity({
    tenantId: input.tenantId,
    includeCreateNew: true,
  });

  const tenantResults: EntraTenantSyncResult[] = [];
  const summary = createEmptySummary(mappedTenants.mappings.length);

  if (patched('entra-initial-directory-planned-sync-v1')) {
    const directoryGroups = groupMappingsByDirectory(
      mappedTenants.mappings,
      mappedTenants.directories
    );

    for (const group of directoryGroups) {
      const readyMappings: EntraManagedTenantRef[] = [];

      for (const mapping of group.mappings) {
        if (mapping.mappingState === 'create_new') {
          try {
            const provisioned = await activities.provisionEntraClientActivity({
              tenantId: input.tenantId,
              mapping,
              actorUserId: input.actor?.userId,
            });
            readyMappings.push(provisioned);
          } catch (error: unknown) {
            const failedResult: EntraTenantSyncResult = {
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
              errorMessage: activityFailureMessage(error, 'Tenant sync failed.'),
            };
            tenantResults.push(failedResult);
            await activities.recordSyncTenantResultActivity({
              tenantId: input.tenantId,
              runId: run.runId,
              result: failedResult,
            });
          }
        } else {
          readyMappings.push(mapping);
        }
      }

      if (readyMappings.length === 0) {
        continue;
      }

      try {
        const directoryOutput = await activities.syncManagedDirectoryActivity({
          tenantId: input.tenantId,
          runId: run.runId,
          managedTenantId: group.managedTenantId,
          entraTenantId: group.entraTenantId,
          mappings: readyMappings,
        });

        for (const tenantResult of directoryOutput.tenantResults) {
          tenantResults.push(tenantResult);
          await activities.recordSyncTenantResultActivity({
            tenantId: input.tenantId,
            runId: run.runId,
            result: tenantResult,
          });
        }
      } catch (error: unknown) {
        const message = activityFailureMessage(error, 'Tenant sync failed.');
        for (const mapping of readyMappings) {
          const failedResult: EntraTenantSyncResult = {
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
          };
          tenantResults.push(failedResult);
          await activities.recordSyncTenantResultActivity({
            tenantId: input.tenantId,
            runId: run.runId,
            result: failedResult,
          });
        }
      }
    }
  } else {
    // Legacy replay path for in-flight workflows started prior to S6 deployment.
    for (const mapping of mappedTenants.mappings) {
      let resolvedMapping = mapping;
      try {
        if (mapping.mappingState === 'create_new') {
          resolvedMapping = await activities.provisionEntraClientActivity({
            tenantId: input.tenantId,
            mapping,
            actorUserId: input.actor?.userId,
          });
        }
        const tenantResult = await activities.syncTenantUsersActivity({
          tenantId: input.tenantId,
          runId: run.runId,
          mapping: resolvedMapping,
        });

        tenantResults.push(tenantResult);
        await activities.recordSyncTenantResultActivity({
          tenantId: input.tenantId,
          runId: run.runId,
          result: tenantResult,
        });
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : 'Tenant sync failed.';
        const failedResult: EntraTenantSyncResult = {
          managedTenantId: mapping.managedTenantId,
          clientId: resolvedMapping.clientId || null,
          status: 'failed',
          created: 0,
          linked: 0,
          updated: 0,
          ambiguous: 0,
          inactivated: 0,
          skipped: 0,
          failed: 0,
          errorMessage,
        };
        tenantResults.push(failedResult);
        await activities.recordSyncTenantResultActivity({
          tenantId: input.tenantId,
          runId: run.runId,
          result: failedResult,
        });
      }
    }
  }

  for (const result of tenantResults) {
    summary.processedTenants += 1;
    if (result.status === 'completed') {
      summary.succeededTenants += 1;
    } else {
      summary.failedTenants += 1;
    }
    summary.created += result.created;
    summary.linked += result.linked;
    summary.updated += result.updated;
    summary.ambiguous += result.ambiguous;
    summary.conflict += result.conflict ?? 0;
    summary.dismissed += result.dismissed ?? 0;
    summary.inactivated += result.inactivated;
    summary.skipped += result.skipped;
    summary.failed += result.failed;
  }

  const runStatus =
    summary.failedTenants === 0
      ? 'completed'
      : summary.succeededTenants > 0
        ? 'partial'
        : 'failed';

  await activities.finalizeSyncRunActivity({
    tenantId: input.tenantId,
    runId: run.runId,
    status: runStatus,
    summary,
  });

  return {
    runId: run.runId,
    status: runStatus,
    summary,
    tenantResults,
  };
}
