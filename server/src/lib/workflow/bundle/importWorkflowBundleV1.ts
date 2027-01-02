import { v4 as uuidv4 } from 'uuid';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import type { WorkflowBundleV1 } from '@alga-psa/workflows/bundle';
import {
  WorkflowDefinitionModelV2,
  WorkflowDefinitionVersionModelV2,
  WORKFLOW_VERSION_TAG_REFERRER,
  writeWorkflowTagReferences,
  buildAutoPauseStatePatch,
} from '@alga-psa/workflows/persistence';
import { validateWorkflowBundleHeaderV1 } from './validateWorkflowBundleHeaderV1';
import { validateWorkflowBundleSchemaV1 } from './validateWorkflowBundleSchemaV1';
import { validateWorkflowBundleDependenciesV1 } from './validateWorkflowBundleDependenciesV1';
import { WorkflowBundleImportError } from './workflowBundleImportErrors';

export type WorkflowBundleImportOptionsV1 = {
  force?: boolean;
  actorUserId?: string | null;
};

export type WorkflowBundleImportSummaryV1 = {
  createdWorkflows: Array<{ key: string; workflowId: string }>;
  deletedWorkflows: Array<{ key: string; workflowId: string }>;
  createdPublishedVersions: Array<{ key: string; workflowId: string; versions: number[] }>;
};

const rewriteWorkflowDefinitionId = (definition: Record<string, unknown>, workflowId: string): Record<string, unknown> => {
  return { ...definition, id: workflowId };
};

export const importWorkflowBundleV1 = async (
  knex: Knex,
  tenantId: string,
  bundleJson: unknown,
  options: WorkflowBundleImportOptionsV1 = {}
): Promise<WorkflowBundleImportSummaryV1> => {
  validateWorkflowBundleHeaderV1(bundleJson);
  validateWorkflowBundleSchemaV1(bundleJson);

  const bundle = bundleJson as WorkflowBundleV1;
  validateWorkflowBundleDependenciesV1(bundle);

  const force = options.force === true;
  const actorUserId = options.actorUserId ?? null;

  return knex.transaction(async (trx) => {
    const summary: WorkflowBundleImportSummaryV1 = {
      createdWorkflows: [],
      deletedWorkflows: [],
      createdPublishedVersions: []
    };

    for (const wf of bundle.workflows) {
      const db = tenantDb(trx, tenantId);
      const existing = await db.table('workflow_definitions')
        .select('workflow_id', 'key', 'is_paused', 'auto_pause_on_failure')
        .where({ key: wf.key })
        .first() as {
          workflow_id: string;
          key: string;
          is_paused?: boolean | null;
          auto_pause_on_failure?: boolean | null;
        } | undefined;

      if (existing) {
        if (!force) {
          throw new WorkflowBundleImportError(
            'WORKFLOW_KEY_CONFLICT',
            `Workflow with key "${wf.key}" already exists. Re-run with force to overwrite.`,
            { status: 409, details: { workflowKey: wf.key, existingWorkflowId: existing.workflow_id } }
          );
        }
      }

      const workflowId = existing?.workflow_id ?? uuidv4();
      const draftDefinition = rewriteWorkflowDefinitionId(wf.draft.definition, workflowId);
      const publishedVersions = wf.publishedVersions
        .map((v) => ({
          version: v.version,
          definition: rewriteWorkflowDefinitionId(v.definition, workflowId),
          payloadSchemaJson: v.payloadSchemaJson
        }))
        .sort((a, b) => a.version - b.version);

      if (existing) {
        await WorkflowDefinitionModelV2.update(trx, tenantId, workflowId, {
          key: wf.key,
          name: wf.metadata.name,
          description: wf.metadata.description,
          payload_schema_ref: wf.metadata.payloadSchemaRef,
          payload_schema_mode: wf.metadata.payloadSchemaMode,
          pinned_payload_schema_ref: wf.metadata.pinnedPayloadSchemaRef,
          trigger: wf.metadata.trigger,
          draft_definition: draftDefinition,
          draft_version: wf.draft.draftVersion,
          status: publishedVersions.length ? 'published' : 'draft',
          is_visible: wf.metadata.isVisible,
          is_paused: wf.metadata.isPaused,
          concurrency_limit: wf.metadata.concurrencyLimit,
          auto_pause_on_failure: wf.metadata.autoPauseOnFailure,
          failure_rate_threshold: wf.metadata.failureRateThreshold,
          failure_rate_min_runs: wf.metadata.failureRateMinRuns,
          retention_policy_override: wf.metadata.retentionPolicyOverride,
          // An import can resume the workflow or switch auto-pause on; both reopen the
          // evaluation window, so the failures already on record cannot pause it again.
          ...buildAutoPauseStatePatch({
            wasPaused: existing.is_paused,
            nextPaused: wf.metadata.isPaused,
            wasEnabled: existing.auto_pause_on_failure,
            nextEnabled: wf.metadata.autoPauseOnFailure
          }),
          updated_by: actorUserId
        });
      } else {
        await WorkflowDefinitionModelV2.create(trx, tenantId, {
          workflow_id: workflowId,
          key: wf.key,
          name: wf.metadata.name,
          description: wf.metadata.description,
          payload_schema_ref: wf.metadata.payloadSchemaRef,
          payload_schema_mode: wf.metadata.payloadSchemaMode,
          pinned_payload_schema_ref: wf.metadata.pinnedPayloadSchemaRef,
          trigger: wf.metadata.trigger,
          draft_definition: draftDefinition,
          draft_version: wf.draft.draftVersion,
          status: publishedVersions.length ? 'published' : 'draft',
          is_visible: wf.metadata.isVisible,
          is_paused: wf.metadata.isPaused,
          concurrency_limit: wf.metadata.concurrencyLimit,
          auto_pause_on_failure: wf.metadata.autoPauseOnFailure,
          failure_rate_threshold: wf.metadata.failureRateThreshold,
          failure_rate_min_runs: wf.metadata.failureRateMinRuns,
          retention_policy_override: wf.metadata.retentionPolicyOverride,
          created_by: actorUserId,
          updated_by: actorUserId
        });
      }

      summary.createdWorkflows.push({ key: wf.key, workflowId });

      const displacedVersions = existing
        ? await db.table('workflow_definition_versions').where({ workflow_id: workflowId }).del().returning('version_id')
        : [];

      const versionsCreated: number[] = [];
      for (const v of publishedVersions) {
        await WorkflowDefinitionVersionModelV2.create(trx, {
          tenant: tenantId,
          workflow_id: workflowId,
          version: v.version,
          definition_json: v.definition,
          payload_schema_json: v.payloadSchemaJson ?? null,
          published_by: actorUserId,
          published_at: new Date().toISOString()
        });
        versionsCreated.push(v.version);
      }
      for (const { version_id } of displacedVersions) {
        await writeWorkflowTagReferences(trx, tenantId, WORKFLOW_VERSION_TAG_REFERRER, version_id, null);
      }
      if (versionsCreated.length) {
        summary.createdPublishedVersions.push({ key: wf.key, workflowId, versions: versionsCreated });
      }
    }

    return summary;
  });
};
